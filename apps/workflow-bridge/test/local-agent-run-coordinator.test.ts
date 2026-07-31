import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AGENT_RUNTIME_CONTRACT_VERSION,
  runtimeAttestationDigest,
  runtimeChangeFingerprint,
  runtimeMutationLedgerDigest,
  type AuditedAgentRuntimePort,
  type CancelTurnInput,
  type ExecutionSnapshot,
  type FindOperationInput,
  type MutationReceipt,
  type PrepareExecutionInput,
  type PreparedExecution,
  type ReadExecutionChangesInput,
  type ReadExecutionInput,
  type RuntimeAttestation,
  type RuntimeChangeSnapshot,
  type RuntimeHintListener,
  type RuntimeOperationReceipt,
  type RuntimeSubscription,
  type StartExecutionInput,
  type StopExecutionInput,
  type StopReceipt,
  type SubscribeExecutionInput,
} from "@gamestudioflow/agent-runtime";
import { ContextKernel } from "@gamestudioflow/context-kernel";
import {
  canonicalJson,
  sha256Digest,
  type ContextManifest,
  type RunEnvelope,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

import { ContentAddressedArtifactStore } from "../src/application/agent-runs/artifact-store.ts";
import { HostAgentWorkspaceBoundary } from "../src/application/agent-runs/workspace-boundary.ts";
import {
  LOCAL_AGENT_ADAPTER_ID,
  LocalAgentRunCoordinator,
} from "../src/integrations/local-agent/run-coordinator.ts";

interface Fixture {
  readonly directory: string;
  readonly controlRoot: string;
  readonly workspaceRoot: string;
  readonly sourcePath: string;
  readonly worktreePath: string;
  readonly artifactDirectory: string;
  readonly baseCommit: string;
  close(): void;
}

function git(repository: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repository, ...args], {
    encoding: "utf8",
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      LANG: "C",
      LC_ALL: "C",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    },
  }).trim();
}

function fixture(): Fixture {
  const directory = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "gsf-local-coordinator-")),
  );
  const controlRoot = realpathSync.native(
    mkdtempSync(
      path.join(path.dirname(process.cwd()), ".gsf-local-control-"),
    ),
  );
  const workspaceRoot = path.join(directory, "workspace");
  const sourcePath = path.join(workspaceRoot, "source");
  const worktreePath = path.join(workspaceRoot, "worktrees", "candidate");
  const artifactDirectory = path.join(directory, "artifacts");
  execFileSync("git", ["init", "--quiet", sourcePath]);
  git(sourcePath, ["config", "user.name", "Local Runtime Test"]);
  git(sourcePath, ["config", "user.email", "local@example.invalid"]);
  writeFileSync(path.join(sourcePath, "tracked.txt"), "before\n");
  git(sourcePath, ["add", "tracked.txt"]);
  git(sourcePath, ["commit", "--quiet", "-m", "base"]);
  const baseCommit = git(sourcePath, ["rev-parse", "HEAD"]);
  execFileSync("git", [
    "-C",
    sourcePath,
    "worktree",
    "add",
    "--quiet",
    "--detach",
    worktreePath,
    baseCommit,
  ]);
  return {
    directory,
    controlRoot,
    workspaceRoot,
    sourcePath,
    worktreePath,
    artifactDirectory,
    baseCommit,
    close() {
      rmSync(directory, { force: true, recursive: true });
      rmSync(controlRoot, { force: true, recursive: true });
    },
  };
}

function contextManifest(
  proposalId: string,
  baseCommit: string,
): ContextManifest {
  return {
    proposalId,
    title: "Local runtime fixture",
    inputs: {
      planning: [{
        kind: "planning",
        uri: `inline://${proposalId}/instruction`,
        digest: sha256Digest("fixture instruction"),
      }],
      source: [{
        kind: "source/git-tree",
        logicalId: "fixture",
        revision: baseCommit,
        uri: `git://fixture@${baseCommit}`,
        digest: sha256Digest("fixture tree"),
      }],
    },
    promotionPolicy: {
      requiredEvidenceKinds: ["tests"],
      requireApproval: true,
    },
  };
}

interface FakeOptions {
  readonly kind: "edit" | "text";
  readonly extraReadTool?: boolean;
  readonly hangStop?: boolean;
  readonly invalidToolSchema?: boolean;
  readonly loseStopResponse?: boolean;
  readonly mismatchedLedger?: boolean;
  readonly lateWriteOnStop?: boolean;
  readonly unknownAttestationField?: boolean;
}

class FakeRuntime implements AuditedAgentRuntimePort {
  readonly #worktreePath: string;
  readonly #baseCommit: string;
  readonly #options: FakeOptions;
  readonly #operations = new Map<string, RuntimeOperationReceipt>();
  #prepared?: PreparedExecution;
  #prompt = "";
  #revision = 1;
  #state: ExecutionSnapshot["state"] = "PREPARED";
  #secondTurn = false;
  startProbe?: () => void;
  stopCalls = 0;

  constructor(worktreePath: string, baseCommit: string, options: FakeOptions) {
    this.#worktreePath = worktreePath;
    this.#baseCommit = baseCommit;
    this.#options = options;
  }

  attestation(): RuntimeAttestation {
    const artifactDigest = sha256Digest(
      "@gamestudioflow/local-agent-runtime@0.1.0",
    );
    const tool = (name: string, effect: "read" | "write") => ({
      name,
      effect,
      inputSchemaDigest: sha256Digest({ name, additionalProperties: false }),
    });
    const tools = [
      tool("list_tracked_files", "read"),
      tool("read_tracked_file", "read"),
      tool("replace_exact_text", "write"),
      tool("search_tracked_text", "read"),
    ];
    if (this.#options.extraReadTool) {
      tools.push(tool("zz_read_any_file", "read"));
    }
    if (this.#options.invalidToolSchema) {
      tools[0] = {
        ...tools[0]!,
        inputSchemaDigest: sha256Digest("forged schema"),
      };
    }
    const attestation: RuntimeAttestation = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      adapterId: LOCAL_AGENT_ADAPTER_ID,
      runtimeId: "gamestudioflow-local-agent-runtime",
      runtimeVersion: "0.1.0",
      runtimeArtifactDigest: artifactDigest,
      protocol: {
        name: "gamestudioflow-local-in-process",
        version: "1",
        transport: "in_process",
        artifactDigest,
      },
      provider: {
        providerId: "scripted",
        profileId: "deterministic-fixture",
        modelId: "scripted-v1",
      },
      sandbox: {
        kind: "tracked-file-tool-broker",
        enforced: true,
        filesystem: "brokered",
        network: "denied",
        process: "none",
        credentials: "none",
        attestationDigest: sha256Digest({
          filesystem: "tracked-files-only",
          network: "no-provider-network",
          process: "no-process-tool",
          credentials: "none",
        }),
      },
      capabilities: [
        "authoritative_read",
        "change_snapshot",
        "conditional_mutations",
        "hint_subscription",
        "irreversible_stop",
        "operation_lookup",
        "process_termination",
        "single_external_turn",
      ],
      tools,
      issuedAt: "2026-07-31T00:00:00.000Z",
    };
    return this.#options.unknownAttestationField
      ? { ...attestation, unexpected: true } as RuntimeAttestation
      : attestation;
  }

  async preflight(): Promise<RuntimeAttestation> {
    return this.attestation();
  }

  async findByOperationId(
    input: FindOperationInput,
  ): Promise<RuntimeOperationReceipt | undefined> {
    return this.#operations.get(input.operationId);
  }

  async prepare(input: PrepareExecutionInput): Promise<PreparedExecution> {
    const prepared: PreparedExecution = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      adapterId: LOCAL_AGENT_ADAPTER_ID,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      runtimeAttestationDigest: input.runtimeAttestationDigest,
      jobId: `job:${input.binding.runId}`,
      sessionId: `session:${input.binding.runId}`,
      executionId: `execution:${input.binding.runId}`,
      turnId: `turn:${input.binding.runId}`,
      binding: input.binding,
      worktree: input.worktree,
      promptDigest: input.promptDigest,
      revision: 1,
      state: "PREPARED",
      createdAt: "2026-07-31T00:00:01.000Z",
    };
    this.#prepared = prepared;
    return prepared;
  }

  async start(input: StartExecutionInput): Promise<MutationReceipt> {
    const prepared = this.#requiredPrepared();
    this.startProbe?.();
    assert.equal(input.executionId, prepared.executionId);
    assert.equal(input.expectedRevision, 1);
    assert.equal(input.expectedTurnId, prepared.turnId);
    assert.equal(sha256Digest(input.prompt), input.promptDigest);
    this.#prompt = input.prompt;
    if (this.#options.kind === "edit") {
      writeFileSync(path.join(this.#worktreePath, "tracked.txt"), "after\n");
    }
    this.#revision = 2;
    this.#state = "IDLE";
    const receipt: MutationReceipt = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      kind: "start",
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      executionId: prepared.executionId,
      sessionId: prepared.sessionId,
      turnId: prepared.turnId,
      revision: this.#revision,
      state: "IDLE",
      recordedAt: "2026-07-31T00:00:02.000Z",
    };
    this.#operations.set(input.operationId, receipt);
    return receipt;
  }

  injectSecondTurn(): void {
    this.#secondTurn = true;
  }

  async read(_input: ReadExecutionInput): Promise<ExecutionSnapshot> {
    const prepared = this.#requiredPrepared();
    const promptId = `prompt:${prepared.turnId}`;
    const answerId = `answer:${prepared.turnId}`;
    const primaryMessages: ExecutionSnapshot["messages"] = this.#state === "PREPARED"
      ? []
      : [
          {
            kind: "prompt",
            role: "user",
            messageId: promptId,
            turnId: prepared.turnId,
            sequence: 1,
            createdAt: "2026-07-31T00:00:02.000Z",
            content: this.#prompt,
            contentDigest: sha256Digest(this.#prompt),
          },
          {
            kind: "agent_text",
            role: "assistant",
            messageId: answerId,
            turnId: prepared.turnId,
            sequence: 2,
            createdAt: "2026-07-31T00:00:03.000Z",
            content: this.#options.kind === "text" ? "Fixture answer" : "Applied edit",
            contentDigest: sha256Digest(
              this.#options.kind === "text" ? "Fixture answer" : "Applied edit",
            ),
            final: true,
          },
        ];
    const unexpectedTurnId = `${prepared.turnId}:unexpected`;
    const unexpectedPrompt = "unexpected second prompt";
    const messages: ExecutionSnapshot["messages"] =
      this.#secondTurn && this.#state !== "PREPARED"
        ? [
            ...primaryMessages,
            {
              kind: "prompt",
              role: "user",
              messageId: `prompt:${unexpectedTurnId}`,
              turnId: unexpectedTurnId,
              sequence: 3,
              createdAt: "2026-07-31T00:00:03.000Z",
              content: unexpectedPrompt,
              contentDigest: sha256Digest(unexpectedPrompt),
            },
          ]
        : primaryMessages;
    const mainTurn = {
      turnId: prepared.turnId,
      promptDigest: prepared.promptDigest,
      state: this.#state === "PREPARED" ? "PREPARED" as const : "COMPLETED" as const,
      firstSequence: messages.length === 0 ? 0 : 1,
      lastSequence: messages.length,
      messageIds: primaryMessages.map((message) => message.messageId),
      ...(messages.length === 0
        ? {}
        : {
            startedAt: "2026-07-31T00:00:02.000Z",
            completedAt: "2026-07-31T00:00:03.000Z",
          }),
    };
    const turns = this.#secondTurn
      ? [
          mainTurn,
          {
            turnId: unexpectedTurnId,
            promptDigest: sha256Digest(unexpectedPrompt),
            state: "RUNNING" as const,
            firstSequence: 3,
            lastSequence: 3,
            messageIds: [`prompt:${unexpectedTurnId}`],
            startedAt: "2026-07-31T00:00:03.000Z",
          },
        ]
      : [mainTurn];
    return {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      adapterId: LOCAL_AGENT_ADAPTER_ID,
      runtimeAttestationDigest: prepared.runtimeAttestationDigest,
      jobId: prepared.jobId,
      sessionId: prepared.sessionId,
      executionId: prepared.executionId,
      pinnedTurnId: prepared.turnId,
      revision: this.#revision,
      state: this.#state,
      acceptedPromptCount: this.#state === "PREPARED" ? 0 : this.#secondTurn ? 2 : 1,
      turns,
      messages,
      pendingMutations: [],
      process: {
        state: this.#state === "STOPPED" ? "TERMINATED" : "RUNNING",
        workerId: "fake-worker",
        ...(this.#state === "STOPPED"
          ? { terminatedAt: "2026-07-31T00:00:04.000Z" }
          : { startedAt: "2026-07-31T00:00:02.000Z" }),
      },
      journal: {
        firstSequence: 1,
        lastSequence:
          this.#state === "PREPARED"
            ? 1
            : this.#state === "STOPPED"
              ? 4
              : this.#secondTurn
                ? 4
                : 3,
        headDigest: sha256Digest({ messages, stopped: this.#state === "STOPPED" }),
        complete: true,
      },
      resumable: false,
      observedAt:
        this.#state === "STOPPED"
          ? "2026-07-31T00:00:04.000Z"
          : "2026-07-31T00:00:03.000Z",
    };
  }

  async readChanges(
    _input: ReadExecutionChangesInput,
  ): Promise<RuntimeChangeSnapshot> {
    const prepared = this.#requiredPrepared();
    const changed = this.#options.kind === "edit";
    const afterText = changed
      ? readFileSync(path.join(this.#worktreePath, "tracked.txt"), "utf8")
      : "before\n";
    const entries = changed
      ? [{
          mutationId: "mutation-1",
          sequence: 1,
          toolCallId: "tool-call-1",
          toolName: "replace_exact_text",
          path: this.#options.mismatchedLedger ? "other.txt" : "tracked.txt",
          state: "APPLIED" as const,
          intentDigest: sha256Digest("mutation intent"),
          beforeDigest: sha256Digest("before\n"),
          afterDigest: sha256Digest("after\n"),
        }]
      : [];
    const ledger = {
      intentCount: entries.length,
      appliedCount: entries.length,
      pendingCount: 0,
      entries,
      headDigest: runtimeMutationLedgerDigest(entries),
      complete: true,
    };
    const base = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.executionId,
      sessionId: prepared.sessionId,
      turnId: prepared.turnId,
      revision: this.#revision,
      baseCommit: this.#baseCommit,
      headCommit: this.#baseCommit,
      files: changed
        ? [{
            path: "tracked.txt",
            status: "modified" as const,
            baseDigest: sha256Digest("before\n"),
            currentDigest: sha256Digest(afterText),
          }]
        : [],
      ledger,
      complete: true,
      truncated: false,
    };
    return {
      ...base,
      fingerprint: runtimeChangeFingerprint(base),
      observedAt:
        this.#state === "STOPPED"
          ? "2026-07-31T00:00:04.000Z"
          : "2026-07-31T00:00:03.000Z",
    };
  }

  async subscribe(
    _input: SubscribeExecutionInput,
    _listener: RuntimeHintListener,
  ): Promise<RuntimeSubscription> {
    return { close: async () => undefined };
  }

  async cancelTurn(_input: CancelTurnInput): Promise<MutationReceipt> {
    throw new Error("cancelTurn is not expected in coordinator tests");
  }

  async stop(input: StopExecutionInput): Promise<StopReceipt> {
    const prepared = this.#requiredPrepared();
    this.stopCalls += 1;
    assert.equal(input.expectedTurnId, prepared.turnId);
    if (this.#options.hangStop) {
      return await new Promise<StopReceipt>(() => undefined);
    }
    this.#revision += 1;
    this.#state = "STOPPED";
    if (this.#options.lateWriteOnStop) {
      writeFileSync(path.join(this.#worktreePath, "tracked.txt"), "late\n");
    }
    const receipt: StopReceipt = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      kind: "stop",
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      executionId: prepared.executionId,
      sessionId: prepared.sessionId,
      turnId: prepared.turnId,
      revision: this.#revision,
      state: "STOPPED",
      irreversible: true,
      resumable: false,
      workerTerminated: true,
      stoppedAt: "2026-07-31T00:00:04.000Z",
    };
    this.#operations.set(input.operationId, receipt);
    if (this.#options.loseStopResponse) {
      throw new Error("simulated lost stop response");
    }
    return receipt;
  }

  async close(): Promise<void> {}

  #requiredPrepared(): PreparedExecution {
    if (this.#prepared === undefined) throw new Error("runtime not prepared");
    return this.#prepared;
  }
}

interface Harness {
  readonly fixture: Fixture;
  readonly kernel: ContextKernel;
  readonly runtime: FakeRuntime;
  readonly coordinator: LocalAgentRunCoordinator;
  readonly artifacts: ContentAddressedArtifactStore;
  readonly run: RunEnvelope;
  close(): void;
}

function harness(options: FakeOptions): Harness {
  const current = fixture();
  const kernel = new ContextKernel();
  const proposalId = `PROP-${Math.random().toString(16).slice(2)}`;
  kernel.publishContext(
    proposalId,
    contextManifest(proposalId, current.baseCommit),
  );
  const run = kernel.startRun(
    proposalId,
    {
      adapterId: LOCAL_AGENT_ADAPTER_ID,
      tool: "scripted-provider",
      profile: "deterministic-fixture",
      model: "deterministic-fixture",
    },
    options.kind === "text" ? "agent_request" : "implementation",
  );
  const runtime = new FakeRuntime(
    current.worktreePath,
    current.baseCommit,
    options,
  );
  const artifacts = new ContentAddressedArtifactStore(
    current.artifactDirectory,
  );
  const coordinator = new LocalAgentRunCoordinator(
    kernel,
    runtime,
    artifacts,
    {
      workspaceBoundary: new HostAgentWorkspaceBoundary(
        current.workspaceRoot,
        current.controlRoot,
      ),
      sleep: async () => undefined,
    },
  );
  runtime.startProbe = () => {
    const binding = kernel.execution(run.runId);
    assert.equal(binding.externalSessionId, `session:${run.runId}`);
    assert.equal(binding.externalTurnId, `turn:${run.runId}`);
  };
  return {
    fixture: current,
    kernel,
    runtime,
    coordinator,
    artifacts,
    run,
    close() {
      kernel.close();
      current.close();
    },
  };
}

async function launch(current: Harness): Promise<void> {
  await current.coordinator.launch({
    run: current.run,
    instruction: "Execute the deterministic fixture scenario.",
    repositoryPath: current.fixture.sourcePath,
    worktreePath: current.fixture.worktreePath,
    deadlineAt: new Date(Date.now() + 30_000).toISOString(),
    scenario: "fixture",
  });
}

test("two-stage local execution seals a byte-verified neutral Candidate", async () => {
  const current = harness({ kind: "edit" });
  try {
    await launch(current);
    const outcome = await current.coordinator.waitForOutcome(current.run, {
      timeoutMs: 5_000,
      pollIntervalMs: 1,
    });
    assert.equal(outcome.kind, "candidate");
    assert.equal(current.runtime.stopCalls, 1);
    const manifest = JSON.parse(
      Buffer.from(current.artifacts.read(outcome.output.resultDigest)).toString("utf8"),
    ) as Record<string, unknown>;
    assert.equal(manifest.kind, "gamestudioflow/agent-candidate@2");
    assert.equal(manifest.version, 2);
    assert.equal(manifest.experimental, true);
    const runtime = manifest.runtime as Record<string, unknown>;
    const seal = manifest.seal as Record<string, unknown>;
    const diff = manifest.diff as Record<string, unknown>;
    const readArtifact = (value: unknown): unknown => {
      assert.equal(typeof value, "object");
      assert.notEqual(value, null);
      const digest = (value as Record<string, unknown>).digest;
      assert.equal(typeof digest, "string");
      return JSON.parse(
        Buffer.from(
          current.artifacts.read(digest as Sha256Digest),
        ).toString("utf8"),
      ) as unknown;
    };
    const attestation = readArtifact(runtime.attestation) as RuntimeAttestation;
    assert.equal(
      runtimeAttestationDigest(attestation),
      runtime.attestation_digest,
    );
    const preimage = readArtifact(seal.outcome_preimage) as Record<string, unknown>;
    assert.equal(sha256Digest(preimage), seal.outcome_fingerprint);
    assert.equal(
      canonicalJson(readArtifact(seal.runtime_snapshot_preimage)),
      canonicalJson(preimage.runtime_snapshot),
    );
    assert.equal(
      canonicalJson(readArtifact(seal.runtime_changes_preimage)),
      canonicalJson(preimage.runtime_changes),
    );
    assert.equal(
      canonicalJson(readArtifact(seal.host_worktree_preimage)),
      canonicalJson(preimage.host_worktree),
    );
    const redactedSnapshot = canonicalJson(preimage.runtime_snapshot);
    assert.doesNotMatch(
      redactedSnapshot,
      /Execute the deterministic fixture scenario|Applied edit/,
    );
    assert.ok(diff.runtime_changes);
    const journal = readArtifact(seal.journal) as Record<string, unknown>;
    assert.equal(journal.first_sequence, 1);
    assert.equal(journal.last_sequence, 4);
    assert.equal(journal.complete, true);
    assert.equal(outcome.output.metadata?.outcome_kind, "candidate");
    assert.notEqual(outcome.output.metadata?.diff_digest, sha256Digest(""));
  } finally {
    current.close();
  }
});

test("clean text turn records a response without manufacturing a Candidate", async () => {
  const current = harness({ kind: "text" });
  try {
    await launch(current);
    const outcome = await current.coordinator.waitForOutcome(current.run, {
      timeoutMs: 5_000,
      pollIntervalMs: 1,
    });
    assert.equal(outcome.kind, "agent_response");
    if (outcome.kind !== "agent_response") return;
    assert.equal(outcome.text, "Fixture answer");
    assert.equal(outcome.output.resultDigest, sha256Digest("Fixture answer"));
    assert.equal(current.runtime.stopCalls, 1);
  } finally {
    current.close();
  }
});

test("lost stop response converges by authoritative read without a second stop", async () => {
  const current = harness({ kind: "edit", loseStopResponse: true });
  try {
    await launch(current);
    const outcome = await current.coordinator.waitForOutcome(current.run, {
      timeoutMs: 5_000,
      pollIntervalMs: 1,
    });
    assert.equal(outcome.kind, "candidate");
    assert.equal(current.runtime.stopCalls, 1);
  } finally {
    current.close();
  }
});

test("a real second external turn fails closed with no Output", async () => {
  const current = harness({ kind: "text" });
  try {
    await launch(current);
    current.runtime.injectSecondTurn();
    await assert.rejects(
      current.coordinator.waitForOutcome(current.run, {
        timeoutMs: 5_000,
        pollIntervalMs: 1,
      }),
      /exactly one accepted external turn|acceptedPromptCount/,
    );
    assert.equal(current.kernel.outputForRun(current.run.runId), undefined);
  } finally {
    current.close();
  }
});

test("mutation-ledger and Host Git disagreement cannot produce a Candidate", async () => {
  const current = harness({ kind: "edit", mismatchedLedger: true });
  try {
    await launch(current);
    await assert.rejects(
      current.coordinator.waitForOutcome(current.run, {
        timeoutMs: 5_000,
        pollIntervalMs: 1,
      }),
      /mutation ledger, and Host Git disagree/,
    );
    assert.equal(current.kernel.outputForRun(current.run.runId), undefined);
  } finally {
    current.close();
  }
});

test("a late write during stop invalidates the Candidate seal", async () => {
  const current = harness({ kind: "edit", lateWriteOnStop: true });
  try {
    await launch(current);
    await assert.rejects(
      current.coordinator.waitForOutcome(current.run, {
        timeoutMs: 5_000,
        pollIntervalMs: 1,
      }),
      /digest chain|changed during stop\/seal/,
    );
    assert.equal(current.runtime.stopCalls, 1);
    assert.equal(current.kernel.outputForRun(current.run.runId), undefined);
  } finally {
    current.close();
  }
});

test("only the exact approved runtime attestation can reach prepare", async () => {
  const cases: readonly FakeOptions[] = [
    { kind: "text", extraReadTool: true },
    { kind: "text", invalidToolSchema: true },
    { kind: "text", unknownAttestationField: true },
  ];
  for (const options of cases) {
    const current = harness(options);
    try {
      await assert.rejects(
        launch(current),
        /attestation|unapproved|unexpected|unknown/i,
      );
      assert.equal(current.kernel.outputForRun(current.run.runId), undefined);
      assert.equal(current.runtime.stopCalls, 0);
    } finally {
      current.close();
    }
  }
});

test("a hanging stop is deadline-bounded and is never sent twice", async () => {
  const current = harness({ kind: "text", hangStop: true });
  try {
    await launch(current);
    const startedAt = Date.now();
    await assert.rejects(
      current.coordinator.waitForOutcome(current.run, {
        timeoutMs: 500,
        pollIntervalMs: 1,
      }),
      /irreversibly quiescent|deadline/i,
    );
    assert.ok(Date.now() - startedAt < 1_200);
    assert.equal(current.runtime.stopCalls, 1);
    assert.equal(current.kernel.outputForRun(current.run.runId), undefined);
  } finally {
    current.close();
  }
});
