import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  AGENT_RUNTIME_CONTRACT_VERSION,
  createPrepareExecutionInput,
  createStartExecutionInput,
  createStopExecutionInput,
  runtimeAttestationDigest,
} from "@gamestudioflow/agent-runtime";
import { sha256Digest } from "@gamestudioflow/protocol";

import {
  LocalAgentConflictError,
  LocalAgentIntegrityError,
  LocalAgentRuntime,
  LocalAgentToolError,
  ScriptedProvider,
  TrackedFileToolBroker,
  type ScriptedProviderStep,
} from "../src/index.ts";

interface Fixture {
  readonly directory: string;
  readonly worktree: string;
  readonly database: string;
  readonly baseCommit: string;
  cleanup(): void;
}

function fixture(
  files: Readonly<Record<string, string | Buffer>> = {
    "src/value.txt": "alpha\nbeta\n",
  },
): Fixture {
  const directory = mkdtempSync(path.join(os.tmpdir(), "gsf-local-runtime-"));
  const worktree = path.join(directory, "repository");
  mkdirSync(worktree, { recursive: true });
  execFileSync("git", ["init", "-q", worktree]);
  execFileSync("git", ["-C", worktree, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", worktree, "config", "user.email", "test@example.invalid"]);
  for (const [relativePath, content] of Object.entries(files)) {
    const filename = path.join(worktree, relativePath);
    mkdirSync(path.dirname(filename), { recursive: true });
    writeFileSync(filename, content);
  }
  execFileSync("git", ["-C", worktree, "add", "--all"]);
  execFileSync("git", ["-C", worktree, "commit", "-qm", "fixture"]);
  const baseCommit = execFileSync(
    "git",
    ["-C", worktree, "rev-parse", "HEAD"],
    { encoding: "utf8" },
  ).trim();
  return {
    directory,
    worktree,
    database: path.join(directory, "runtime.sqlite"),
    baseCommit,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function runtimeFor(
  target: Fixture,
  scenarios: Readonly<Record<string, readonly ScriptedProviderStep[]>>,
  options: Readonly<{
    afterMutationIntent?: () => void | Promise<void>;
  }> = {},
): LocalAgentRuntime {
  return new LocalAgentRuntime({
    databaseFile: target.database,
    provider: new ScriptedProvider(scenarios),
    ...(options.afterMutationIntent === undefined
      ? {}
      : { toolHooks: { afterMutationIntent: options.afterMutationIntent } }),
  });
}

async function prepare(
  runtime: LocalAgentRuntime,
  target: Fixture,
  scenarioId = "default",
  prompt = "Perform the deterministic fixture task.",
  deadlineAt = new Date(Date.now() + 60_000).toISOString(),
) {
  const attestation = await runtime.preflight({
    contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
    requiredCapabilities: [
      "authoritative_read",
      "change_snapshot",
      "conditional_mutations",
      "single_external_turn",
    ],
  });
  const input = createPrepareExecutionInput({
    contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
    operationId: `prepare-${scenarioId}`,
    expectedRevision: 0 as const,
    binding: {
      runId: `run-${scenarioId}`,
      proposalId: "proposal-1",
      contextRevision: 1,
      contextDigest: sha256Digest("context"),
    },
    worktree: {
      repositoryPath: target.worktree,
      path: target.worktree,
      baseCommit: target.baseCommit,
    },
    promptDigest: sha256Digest(prompt),
    runtimeAttestationDigest: runtimeAttestationDigest(attestation),
    deadlineAt,
    metadata: { scenarioId },
  });
  return {
    prompt,
    input,
    prepared: await runtime.prepare(input),
  };
}

async function start(runtime: LocalAgentRuntime, prepared: Awaited<ReturnType<typeof prepare>>) {
  return runtime.start(createStartExecutionInput({
    contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
    operationId: `start-${prepared.prepared.executionId}`,
    executionId: prepared.prepared.executionId,
    expectedRevision: prepared.prepared.revision,
    expectedTurnId: prepared.prepared.turnId,
    prompt: prepared.prompt,
    promptDigest: prepared.prepared.promptDigest,
  }));
}

async function waitForState(
  runtime: LocalAgentRuntime,
  executionId: string,
  expected: readonly string[],
  timeoutMs = 4_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = await runtime.read({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId,
    });
    if (expected.includes(snapshot.state)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Execution did not reach ${expected.join("/")}.`);
}

test("preflight attests the deterministic, brokered runtime", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, { default: [] });
  try {
    const attestation = await runtime.preflight({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      requiredCapabilities: ["process_termination", "single_external_turn"],
    });
    assert.equal(attestation.adapterId, "local-agent-sim");
    assert.equal(attestation.sandbox.enforced, true);
    assert.equal(attestation.sandbox.filesystem, "brokered");
    assert.equal(attestation.sandbox.network, "denied");
    assert.deepEqual(
      [...attestation.capabilities],
      [...attestation.capabilities].sort(),
    );
    assert.ok(attestation.tools.every((tool) => tool.inputSchemaDigest.startsWith("sha256:")));
    assert.equal(
      runtime.runtimeAttestationDigest(),
      runtimeAttestationDigest(attestation),
    );
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("one external prompt can drive multiple provider cycles to a text result", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, {
    default: [
      { kind: "delay", ms: 5 },
      {
        kind: "tool",
        name: "read_tracked_file",
        arguments: { path: "src/value.txt" },
      },
      { kind: "text", text: "first " },
      { kind: "text", text: "answer" },
    ],
  });
  try {
    const prepared = await prepare(runtime, target);
    const hints: number[] = [];
    const subscription = await runtime.subscribe(
      {
        contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
        executionId: prepared.prepared.executionId,
        afterSequence: 0,
      },
      (hint) => hints.push(hint.sequence),
    );
    const receipt = await start(runtime, prepared);
    assert.equal(receipt.kind, "start");
    const snapshot = await waitForState(
      runtime,
      prepared.prepared.executionId,
      ["IDLE"],
    );
    assert.equal(snapshot.acceptedPromptCount, 1);
    assert.equal(snapshot.turns.length, 1);
    assert.equal(snapshot.turns[0]?.state, "COMPLETED");
    assert.equal(
      snapshot.messages
        .filter((message) => message.kind === "agent_text")
        .map((message) => message.content)
        .join(""),
      "first answer",
    );
    assert.equal(snapshot.process.state, "TERMINATED");
    assert.equal(snapshot.resumable, false);
    assert.ok(snapshot.journal.complete);
    assert.ok(hints.length > 3);
    assert.deepEqual(hints, [...hints].sort((left, right) => left - right));
    await subscription.close();
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("replace_exact_text records intent then applied and produces a complete Git snapshot", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, {
    edit: [
      {
        kind: "tool",
        name: "replace_exact_text",
        callId: "edit-1",
        arguments: {
          path: "src/value.txt",
          oldText: "beta",
          newText: "gamma",
        },
      },
      { kind: "text", text: "edited" },
    ],
  });
  try {
    const prepared = await prepare(runtime, target, "edit");
    await start(runtime, prepared);
    await waitForState(runtime, prepared.prepared.executionId, ["IDLE"]);
    assert.equal(
      readFileSync(path.join(target.worktree, "src/value.txt"), "utf8"),
      "alpha\ngamma\n",
    );
    const changes = await runtime.readChanges({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.prepared.executionId,
    });
    assert.equal(changes.complete, true);
    assert.equal(changes.truncated, false);
    assert.equal(changes.files.length, 1);
    assert.deepEqual(
      changes.files.map(({ path: changedPath, status }) => ({ changedPath, status })),
      [{ changedPath: "src/value.txt", status: "modified" }],
    );
    assert.equal(changes.ledger.intentCount, 1);
    assert.equal(changes.ledger.appliedCount, 1);
    assert.equal(changes.ledger.pendingCount, 0);
    assert.equal(changes.ledger.entries[0]?.toolCallId, "edit-1");
    assert.equal(changes.ledger.entries[0]?.state, "APPLIED");
    assert.ok(changes.fingerprint.startsWith("sha256:"));
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("provider errors fail closed without inventing a second turn", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, {
    error: [{ kind: "error", message: "fixture provider failed" }],
  });
  try {
    const prepared = await prepare(runtime, target, "error");
    await start(runtime, prepared);
    const snapshot = await waitForState(
      runtime,
      prepared.prepared.executionId,
      ["FAILED"],
    );
    assert.equal(snapshot.turns.length, 1);
    assert.equal(snapshot.turns[0]?.state, "FAILED");
    assert.equal(snapshot.failure?.code, "RUNTIME_FAILURE");
    assert.match(snapshot.failure?.message ?? "", /fixture provider failed/);
    assert.equal(snapshot.process.state, "TERMINATED");
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("prepare and start receipts are idempotent and operation ids reject drift", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, { default: [{ kind: "text", text: "ok" }] });
  try {
    const prepared = await prepare(runtime, target);
    const repeated = await runtime.prepare(prepared.input);
    assert.deepEqual(repeated, prepared.prepared);
    const { requestDigest: _prepareDigest, ...prepareRequest } = prepared.input;
    await assert.rejects(
      runtime.prepare(
        createPrepareExecutionInput({
          ...prepareRequest,
          deadlineAt: new Date(Date.now() + 120_000).toISOString(),
        }),
      ),
      LocalAgentConflictError,
    );
    const startReceipt = await start(runtime, prepared);
    const repeatedStart = await runtime.start(createStartExecutionInput({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      operationId: startReceipt.operationId,
      executionId: prepared.prepared.executionId,
      expectedRevision: prepared.prepared.revision,
      expectedTurnId: prepared.prepared.turnId,
      prompt: prepared.prompt,
      promptDigest: prepared.prepared.promptDigest,
    }));
    assert.deepEqual(repeatedStart, startReceipt);
    assert.deepEqual(
      await runtime.findByOperationId({
        contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
        operationId: startReceipt.operationId,
      }),
      startReceipt,
    );
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("a different operation cannot submit a second prompt", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, {
    default: [{ kind: "delay", ms: 100 }, { kind: "text", text: "done" }],
  });
  try {
    const prepared = await prepare(runtime, target);
    await start(runtime, prepared);
    await assert.rejects(
      runtime.start(createStartExecutionInput({
        contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
        operationId: "second-start",
        executionId: prepared.prepared.executionId,
        expectedRevision: prepared.prepared.revision,
        expectedTurnId: prepared.prepared.turnId,
        prompt: prepared.prompt,
        promptDigest: prepared.prepared.promptDigest,
      })),
      LocalAgentConflictError,
    );
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("conditional stop terminates once, becomes irreversible, and is replay-safe", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, {
    default: [{ kind: "delay", ms: 2_000 }, { kind: "text", text: "late" }],
  });
  try {
    const prepared = await prepare(runtime, target);
    await start(runtime, prepared);
    const running = await waitForState(
      runtime,
      prepared.prepared.executionId,
      ["RUNNING"],
    );
    const stopInput = createStopExecutionInput({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      operationId: "stop-once",
      executionId: prepared.prepared.executionId,
      expectedRevision: running.revision,
      expectedTurnId: prepared.prepared.turnId,
      force: true as const,
      reason: "seal fixture",
    });
    const stopped = await runtime.stop(stopInput);
    assert.equal(stopped.state, "STOPPED");
    assert.equal(stopped.irreversible, true);
    assert.equal(stopped.workerTerminated, true);
    assert.equal(stopped.resumable, false);
    assert.deepEqual(await runtime.stop(stopInput), stopped);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const snapshot = await runtime.read({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.prepared.executionId,
    });
    assert.equal(snapshot.state, "STOPPED");
    assert.equal(
      snapshot.messages.some(
        (message) => message.kind === "agent_text" && message.content === "late",
      ),
      false,
    );
    const database = new DatabaseSync(target.database, { readOnly: true });
    try {
      const events = database
        .prepare(
          "SELECT sequence, digest FROM events WHERE session_id = ? ORDER BY sequence",
        )
        .all(prepared.prepared.sessionId) as unknown as readonly {
          readonly sequence: number;
          readonly digest: string;
        }[];
      assert.ok(events.length > snapshot.messages.length);
      assert.equal(snapshot.journal.firstSequence, events[0]?.sequence);
      assert.equal(snapshot.journal.lastSequence, events.at(-1)?.sequence);
      assert.equal(snapshot.journal.headDigest, events.at(-1)?.digest);
      assert.ok(
        snapshot.journal.lastSequence >
          Math.max(...snapshot.messages.map((message) => message.sequence)),
      );
    } finally {
      database.close();
    }
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("deadline expiry terminates a delayed provider without accepting late output", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, {
    deadline: [
      { kind: "delay", ms: 2_000 },
      { kind: "text", text: "too late" },
    ],
  });
  try {
    const prepared = await prepare(
      runtime,
      target,
      "deadline",
      "Deadline fixture.",
      new Date(Date.now() + 1_000).toISOString(),
    );
    await start(runtime, prepared);
    const snapshot = await waitForState(
      runtime,
      prepared.prepared.executionId,
      ["FAILED"],
    );
    assert.match(snapshot.failure?.message ?? "", /deadline exceeded/i);
    assert.equal(snapshot.process.state, "TERMINATED");
    assert.equal(
      snapshot.messages.some(
        (message) =>
          message.kind === "agent_text" && message.content === "too late",
      ),
      false,
    );
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("stale revision and wrong pinned turn are rejected before mutation", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, { default: [] });
  try {
    const prepared = await prepare(runtime, target);
    await assert.rejects(
      runtime.start(createStartExecutionInput({
        contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
        operationId: "stale-start",
        executionId: prepared.prepared.executionId,
        expectedRevision: 99,
        expectedTurnId: prepared.prepared.turnId,
        prompt: prepared.prompt,
        promptDigest: prepared.prepared.promptDigest,
      })),
      /revision conflict/,
    );
    await assert.rejects(
      runtime.start(createStartExecutionInput({
        contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
        operationId: "wrong-turn",
        executionId: prepared.prepared.executionId,
        expectedRevision: 1,
        expectedTurnId: "another-turn",
        prompt: prepared.prompt,
        promptDigest: prepared.prepared.promptDigest,
      })),
      /turn conflict/,
    );
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("an interrupted mutation intent enters UNCERTAIN_SIDE_EFFECT and survives reopen", async () => {
  const target = fixture();
  let runtime = runtimeFor(
    target,
    {
      uncertain: [
        {
          kind: "tool",
          name: "replace_exact_text",
          arguments: {
            path: "src/value.txt",
            oldText: "beta",
            newText: "gamma",
          },
        },
      ],
    },
    {
      afterMutationIntent: () => {
        throw new Error("simulated crash window");
      },
    },
  );
  try {
    const prepared = await prepare(runtime, target, "uncertain");
    await start(runtime, prepared);
    const uncertain = await waitForState(
      runtime,
      prepared.prepared.executionId,
      ["UNCERTAIN_SIDE_EFFECT"],
    );
    assert.equal(uncertain.pendingMutations.length, 1);
    const changes = await runtime.readChanges({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.prepared.executionId,
    });
    assert.equal(changes.complete, false);
    assert.equal(changes.ledger.pendingCount, 1);
    await runtime.close();
    runtime = runtimeFor(target, { uncertain: [] });
    const recovered = await runtime.read({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.prepared.executionId,
    });
    assert.equal(recovered.state, "UNCERTAIN_SIDE_EFFECT");
    assert.equal(recovered.resumable, false);
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("an external write after mutation intent is preserved and fails uncertain", async () => {
  const target = fixture();
  const externalBytes = "alpha\nzeta\n";
  const runtime = runtimeFor(
    target,
    {
      concurrent: [
        {
          kind: "tool",
          name: "replace_exact_text",
          arguments: {
            path: "src/value.txt",
            oldText: "beta",
            newText: "gamma",
          },
        },
      ],
    },
    {
      afterMutationIntent: () => {
        writeFileSync(
          path.join(target.worktree, "src/value.txt"),
          externalBytes,
        );
      },
    },
  );
  try {
    const prepared = await prepare(runtime, target, "concurrent");
    await start(runtime, prepared);
    const uncertain = await waitForState(
      runtime,
      prepared.prepared.executionId,
      ["UNCERTAIN_SIDE_EFFECT"],
    );
    assert.match(
      uncertain.failure?.message ?? "",
      /changed after the mutation intent was recorded/,
    );
    assert.equal(
      readFileSync(path.join(target.worktree, "src/value.txt"), "utf8"),
      externalBytes,
    );
    const changes = await runtime.readChanges({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.prepared.executionId,
    });
    assert.equal(changes.complete, false);
    assert.equal(changes.ledger.intentCount, 1);
    assert.equal(changes.ledger.appliedCount, 0);
    assert.equal(changes.ledger.pendingCount, 1);
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("runtime restart never resumes an active worker", async () => {
  const target = fixture();
  let runtime = runtimeFor(target, {
    default: [{ kind: "delay", ms: 5_000 }],
  });
  try {
    const prepared = await prepare(runtime, target);
    await start(runtime, prepared);
    await waitForState(runtime, prepared.prepared.executionId, ["RUNNING"]);
    await runtime.close();
    runtime = runtimeFor(target, { default: [] });
    const recovered = await runtime.read({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.prepared.executionId,
    });
    assert.equal(recovered.state, "FAILED");
    assert.equal(recovered.process.state, "UNKNOWN");
    assert.match(recovered.failure?.message ?? "", /resume is disabled/);
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("tracked-file broker supports bounded reads/search and rejects path escapes", async () => {
  const target = fixture();
  const intents: string[] = [];
  const broker = new TrackedFileToolBroker(target.worktree, target.baseCommit, {
    recordIntent: (intent) => intents.push(`intent:${intent.path}`),
    recordApplied: (intent) => intents.push(`applied:${intent.path}`),
  });
  try {
    assert.match(await broker.execute("list_tracked_files", {}), /src\/value\.txt/);
    assert.equal(
      await broker.execute("read_tracked_file", { path: "src/value.txt" }),
      "alpha\nbeta\n",
    );
    assert.match(
      await broker.execute("search_tracked_text", {
        path: "src/value.txt",
        query: "beta",
      }),
      /"line":2/,
    );
    for (const unsafe of [
      "/etc/passwd",
      "../outside",
      ".git/config",
      "src/../../outside",
      "src\\value.txt",
      "new-file.txt",
    ]) {
      await assert.rejects(
        broker.execute("read_tracked_file", { path: unsafe }),
        LocalAgentToolError,
      );
    }
    assert.deepEqual(intents, []);
  } finally {
    target.cleanup();
  }
});

test("tracked-file broker rejects binary, symlink, and ambiguous replacement", async () => {
  const target = fixture({
    "binary.dat": Buffer.from([0, 1, 2]),
    "repeated.txt": "same same",
    "target.txt": "target",
  });
  const link = path.join(target.worktree, "link.txt");
  symlinkSync("target.txt", link);
  execFileSync("git", ["-C", target.worktree, "add", "link.txt"]);
  execFileSync("git", ["-C", target.worktree, "commit", "-qm", "tracked link"]);
  const baseCommit = execFileSync(
    "git",
    ["-C", target.worktree, "rev-parse", "HEAD"],
    { encoding: "utf8" },
  ).trim();
  const broker = new TrackedFileToolBroker(target.worktree, baseCommit, {
    recordIntent: () => undefined,
    recordApplied: () => undefined,
  });
  try {
    await assert.rejects(
      broker.execute("read_tracked_file", { path: "binary.dat" }),
      /Binary files are forbidden/,
    );
    await assert.rejects(
      broker.execute("read_tracked_file", { path: "link.txt" }),
      /Symlinks are forbidden/,
    );
    await assert.rejects(
      broker.execute("replace_exact_text", {
        path: "repeated.txt",
        oldText: "same",
        newText: "other",
      }),
      /match exactly once/,
    );
  } finally {
    target.cleanup();
  }
});

test("a change outside the mutation ledger makes the runtime snapshot incomplete", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, { default: [{ kind: "text", text: "no edit" }] });
  try {
    const prepared = await prepare(runtime, target);
    await start(runtime, prepared);
    await waitForState(runtime, prepared.prepared.executionId, ["IDLE"]);
    writeFileSync(path.join(target.worktree, "src/value.txt"), "external\n");
    const changes = await runtime.readChanges({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.prepared.executionId,
    });
    assert.equal(changes.files.length, 1);
    assert.equal(changes.complete, false);
  } finally {
    await runtime.close();
    target.cleanup();
  }
});

test("prompt bytes and attestation are both bound fail-closed", async () => {
  const target = fixture();
  const runtime = runtimeFor(target, { default: [] });
  try {
    const prepared = await prepare(runtime, target);
    const { requestDigest: _requestDigest, ...preparedRequest } = prepared.input;
    await assert.rejects(
      runtime.start(createStartExecutionInput({
        contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
        operationId: "start-wrong-prompt",
        executionId: prepared.prepared.executionId,
        expectedRevision: 1,
        expectedTurnId: prepared.prepared.turnId,
        prompt: `${prepared.prompt} changed`,
        promptDigest: sha256Digest(`${prepared.prompt} changed`),
      })),
      LocalAgentIntegrityError,
    );
    await assert.rejects(
      runtime.prepare(
        createPrepareExecutionInput({
          ...preparedRequest,
          operationId: "bad-attestation",
          runtimeAttestationDigest: sha256Digest("another runtime"),
        }),
      ),
      /does not match preflight/,
    );
  } finally {
    await runtime.close();
    target.cleanup();
  }
});
