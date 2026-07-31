import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AGENT_RUNTIME_CONTRACT_VERSION,
  createPrepareExecutionInput,
  createStartExecutionInput,
  createStopExecutionInput,
  runtimeAttestationDigest,
  type ExecutionSnapshot,
} from "@gamestudioflow/agent-runtime";
import {
  LocalAgentRuntime,
  ScriptedProvider,
  type ScriptedProviderStep,
} from "@gamestudioflow/local-agent-runtime";
import { sha256Digest } from "@gamestudioflow/protocol";

const iterations = Number(process.argv[2] ?? "1");
const workload = process.argv[3] ?? "text";

if (!Number.isSafeInteger(iterations) || iterations < 1) {
  throw new Error("iterations must be a positive integer");
}
if (workload !== "text" && workload !== "edit" && workload !== "fault") {
  throw new Error("workload must be text, edit, or fault");
}

const SCENARIOS = {
  text: [{ kind: "text", text: "deterministic response" }],
  edit: [
    {
      kind: "tool",
      name: "replace_exact_text",
      callId: "replace-1",
      arguments: {
        path: "fixture.txt",
        oldText: "alpha",
        newText: "beta",
      },
    },
    { kind: "text", text: "deterministic response" },
  ],
  fault: [{ kind: "error", message: "deterministic provider failure" }],
} as const satisfies Readonly<Record<string, readonly ScriptedProviderStep[]>>;

interface Fixture {
  readonly directory: string;
  readonly repository: string;
  readonly baseCommit: string;
}

function git(args: readonly string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function createFixture(root: string, index: number): Fixture {
  const directory = path.join(root, `fixture-${index}`);
  const repository = path.join(directory, "repository");
  mkdirSync(repository, { recursive: true });
  git(["init", "-q", repository]);
  git(["-C", repository, "config", "user.name", "GameStudioFlow Benchmark"]);
  git([
    "-C",
    repository,
    "config",
    "user.email",
    "benchmark@example.invalid",
  ]);
  writeFileSync(path.join(repository, "fixture.txt"), "alpha\nomega\n");
  git(["-C", repository, "add", "--", "fixture.txt"]);
  git(["-C", repository, "commit", "-qm", "deterministic fixture"]);
  return {
    directory,
    repository,
    baseCommit: git(["-C", repository, "rev-parse", "HEAD"]),
  };
}

async function waitForTerminal(
  runtime: LocalAgentRuntime,
  executionId: string,
  observeRss: () => void,
): Promise<ExecutionSnapshot> {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    const snapshot = await runtime.read({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId,
    });
    observeRss();
    if (snapshot.state === "IDLE" || snapshot.state === "FAILED") {
      return snapshot;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`local runtime ${executionId} did not reach a terminal turn state`);
}

const root = mkdtempSync(path.join(os.tmpdir(), "gsf-agent-runtime-bench-"));
const databaseFile = path.join(root, "runtime.sqlite");
const runtime = new LocalAgentRuntime({
  databaseFile,
  provider: new ScriptedProvider(SCENARIOS),
});
const samples: Array<Record<string, number | string | boolean>> = [];
let peakRssBytes = process.memoryUsage().rss;
const observeRss = () => {
  peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
};

async function runOnce(index: number): Promise<Record<string, number | string | boolean>> {
  // Fixture provisioning is deliberately outside the timed lifecycle. The
  // benchmark measures the audited runtime, not `git init` or repository copy.
  const fixture = createFixture(root, index);
  const runToken = `${process.pid}-${index}-${randomUUID()}`;
  const prompt = "run deterministic workload";
  const totalStarted = performance.now();
  try {
    const prepareStarted = performance.now();
    const attestation = await runtime.preflight({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      requiredCapabilities: [
        "authoritative_read",
        "change_snapshot",
        "conditional_mutations",
        "irreversible_stop",
        "process_termination",
        "single_external_turn",
      ],
    });
    const prepared = await runtime.prepare(createPrepareExecutionInput({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      operationId: `prepare-${runToken}`,
      expectedRevision: 0,
      binding: {
        runId: `run-${runToken}`,
        proposalId: "benchmark-proposal",
        contextRevision: 1,
        contextDigest: sha256Digest("benchmark-context"),
      },
      worktree: {
        repositoryPath: fixture.repository,
        path: fixture.repository,
        baseCommit: fixture.baseCommit,
      },
      promptDigest: sha256Digest(prompt),
      runtimeAttestationDigest: runtimeAttestationDigest(attestation),
      deadlineAt: new Date(Date.now() + 30_000).toISOString(),
      metadata: { scenarioId: workload },
    }));
    const prepareMs = performance.now() - prepareStarted;
    observeRss();

    const turnStarted = performance.now();
    await runtime.start(createStartExecutionInput({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      operationId: `start-${runToken}`,
      executionId: prepared.executionId,
      expectedRevision: prepared.revision,
      expectedTurnId: prepared.turnId,
      prompt,
      promptDigest: prepared.promptDigest,
    }));
    const terminal = await waitForTerminal(runtime, prepared.executionId, observeRss);
    const changes = await runtime.readChanges({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.executionId,
    });
    const turnMs = performance.now() - turnStarted;

    if (terminal.turns.length !== 1 || terminal.acceptedPromptCount !== 1) {
      throw new Error("local runtime violated the single external turn fixture");
    }
    if (workload === "text") {
      const text = terminal.messages
        .filter((message) => message.kind === "agent_text")
        .map((message) => message.content)
        .join("");
      if (terminal.state !== "IDLE" || text !== "deterministic response") {
        throw new Error(`local text fixture returned ${terminal.state}: ${JSON.stringify(text)}`);
      }
      if (changes.files.length !== 0 || changes.ledger.intentCount !== 0) {
        throw new Error("local text fixture unexpectedly mutated the worktree");
      }
    } else if (workload === "edit") {
      if (terminal.state !== "IDLE") {
        throw new Error(`local edit fixture ended in ${terminal.state}`);
      }
      if (readFileSync(path.join(fixture.repository, "fixture.txt"), "utf8") !== "beta\nomega\n") {
        throw new Error("local edit fixture did not perform the exact replacement");
      }
      if (
        !changes.complete ||
        changes.truncated ||
        changes.files.length !== 1 ||
        changes.ledger.intentCount !== 1 ||
        changes.ledger.appliedCount !== 1 ||
        changes.ledger.pendingCount !== 0
      ) {
        throw new Error("local edit fixture produced an incomplete mutation ledger");
      }
    } else {
      if (
        terminal.state !== "FAILED" ||
        terminal.failure?.message !== "deterministic provider failure"
      ) {
        throw new Error("local fault fixture did not fail closed");
      }
      if (changes.files.length !== 0 || changes.ledger.pendingCount !== 0) {
        throw new Error("local fault fixture left a mutation behind");
      }
    }

    const stopStarted = performance.now();
    const stopped = await runtime.stop(createStopExecutionInput({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      operationId: `stop-${runToken}`,
      executionId: prepared.executionId,
      expectedRevision: terminal.revision,
      expectedTurnId: prepared.turnId,
      force: true,
      reason: "deterministic benchmark complete",
    }));
    const final = await runtime.read({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.executionId,
    });
    const stopMs = performance.now() - stopStarted;
    observeRss();
    if (
      stopped.state !== "STOPPED" ||
      !stopped.workerTerminated ||
      stopped.resumable ||
      final.state !== "STOPPED" ||
      final.process.state !== "TERMINATED" ||
      final.resumable ||
      final.activeProviderCall !== undefined ||
      final.activeToolCall !== undefined ||
      final.pendingMutations.length !== 0
    ) {
      throw new Error("local runtime did not reach an irreversible stopped state");
    }
    return {
      prepareMs,
      turnMs,
      stopMs,
      closeMs: stopMs,
      totalMs: performance.now() - totalStarted,
      journalEvents: final.journal.lastSequence,
      changedFiles: changes.files.length,
      mutationCount: changes.ledger.appliedCount,
      failed: workload === "fault",
    };
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
}

try {
  for (let index = 0; index < iterations; index += 1) {
    samples.push(await runOnce(index));
  }
} finally {
  await runtime.close();
}

const databaseBytes = [databaseFile, `${databaseFile}-wal`, `${databaseFile}-shm`]
  .filter(existsSync)
  .reduce((total, filename) => total + statSync(filename).size, 0);

process.stdout.write(`${JSON.stringify({
  adapter: "gamestudioflow-local-agent-runtime",
  upstreamRevision: "workspace",
  workload,
  iterations,
  peakRssBytes,
  processCount: 1,
  databaseBytes,
  samples,
})}\n`);

rmSync(root, { recursive: true, force: true });
