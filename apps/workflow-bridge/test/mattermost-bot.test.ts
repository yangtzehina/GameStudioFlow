import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { sha256Digest } from "@gamestudioflow/protocol";

import type { MattermostBotConfig } from "../src/features/mattermost/config.ts";
import type {
  MattermostRunStatus,
  StartMattermostRunInput,
  StartMattermostRunReceipt,
} from "../src/features/mattermost/run-service.ts";
import {
  MattermostAgentBot as MattermostKandevBot,
  type MattermostRunApplication,
} from "../src/features/mattermost/bot.ts";
import type {
  CreateMattermostPostInput,
  MattermostBotClient,
  MattermostPost,
  MattermostPostListener,
} from "../src/features/mattermost/client.ts";
import { SingleRepositoryRunRouter } from "../src/features/mattermost/natural-language-parser.ts";
import { MattermostIntegrationStore } from "../src/features/mattermost/store.ts";

const USER_ID = "u".repeat(26);
const BOT_ID = "b".repeat(26);
const CHANNEL_ID = "c".repeat(26);

function status(
  runId: string,
  phase: MattermostRunStatus["phase"] = "queued",
): MattermostRunStatus {
  return {
    postId: "source",
    runId,
    proposalId: "proposal",
    repoAlias: "combat",
    mode: "implementation",
    phase,
    createdAt: "2026-07-30T00:00:00.000Z",
    updatedAt: "2026-07-30T00:00:00.000Z",
    deadlineAt: "2026-07-30T00:15:00.000Z",
  } as const;
}

class FakeMattermostClient implements MattermostBotClient {
  listener: MattermostPostListener | undefined;
  readonly created: CreateMattermostPostInput[] = [];
  readonly backfillPosts: MattermostPost[] = [];
  backfillComplete = true;

  async start(listener: MattermostPostListener) {
    this.listener = listener;
    return { id: BOT_ID, username: "gamestudioflow-agent" };
  }

  close(): void {}

  async userById(userId: string) {
    return { id: userId, username: "reviewer" };
  }

  async createPost(input: CreateMattermostPostInput): Promise<MattermostPost> {
    this.created.push(input);
    return {
      id: `reply-${this.created.length}`,
      user_id: BOT_ID,
      channel_id: input.channelId,
      root_id: input.rootId ?? "",
      message: input.message,
      create_at: Date.now(),
      ...(input.props === undefined ? {} : { props: input.props }),
    };
  }

  async postsSince(
    channelId: string,
    since: number,
  ) {
    return {
      posts: this.backfillPosts.filter(
        (post) => post.channel_id === channelId && post.create_at >= since,
      ),
      complete: this.backfillComplete,
    };
  }

  async emit(post: MattermostPost): Promise<void> {
    assert.ok(this.listener);
    await this.listener({ event: "posted", post });
  }
}

class FakeRuns implements MattermostRunApplication {
  readonly starts: StartMattermostRunInput[] = [];
  nextRun = 1;
  startStatus: ((runId: string) => MattermostRunStatus) | undefined;
  currentStatus: ((runId: string) => MattermostRunStatus) | undefined;
  startBarrier?: Promise<void>;

  async start(input: StartMattermostRunInput): Promise<StartMattermostRunReceipt> {
    this.starts.push(input);
    await this.startBarrier;
    const runId = `run-${this.nextRun++}`;
    const runStatus = this.startStatus?.(runId) ?? status(runId);
    return {
      runId,
      duplicate: false,
      status: {
        ...runStatus,
        mode: input.mode ?? runStatus.mode,
      },
    };
  }

  async status(runId: string) {
    return this.currentStatus?.(runId) ?? status(runId);
  }

  async candidate() {
    return undefined;
  }

  async cancel(runId: string) {
    return { ...status(runId), phase: "cancelled" as const };
  }

  async approve(): Promise<never> {
    throw new Error("not used");
  }

  async promote(): Promise<never> {
    throw new Error("not used");
  }
}

function deferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function config(): MattermostBotConfig {
  return {
    token: "secret",
    username: "gamestudioflow-agent",
    actionUrl: new URL("http://workflow-bridge:8787/mattermost/actions"),
    actionSecret: "s".repeat(32),
    allowedUserIds: [USER_ID],
    allowedChannelIds: [CHANNEL_ID],
    repositories: [{ alias: "combat", path: "/repo/combat" }],
    workspaceId: "workspace",
    workflowId: "workflow",
    workflowStepId: "step",
    executorId: "exec-worktree",
    executorProfileId: "profile",
    runTimeoutMs: 900_000,
    maxConcurrentRuns: 1,
  };
}

function sourcePost(
  id: string,
  message: string,
  overrides: Partial<MattermostPost> = {},
): MattermostPost {
  return {
    id,
    user_id: USER_ID,
    channel_id: CHANNEL_ID,
    root_id: "",
    message,
    create_at: Date.now(),
    ...overrides,
  };
}

test("deterministic mention command starts once and replies with a run ID", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-bot-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeMattermostClient();
  const runs = new FakeRuns();
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
  );
  try {
    await bot.start();
    const post = sourcePost(
      "post-deterministic",
      "@gamestudioflow-agent run combat Implement perfect parry",
    );
    await client.emit(post);
    await client.emit(post);
    assert.equal(runs.starts.length, 1);
    assert.deepEqual(runs.starts[0], {
      postId: "post-deterministic",
      proposalId: "mm-post-deterministic",
      repoAlias: "combat",
      title: "Implement perfect parry",
      instruction: "Implement perfect parry",
      mode: "implementation",
    });
    assert.equal(client.created.length, 1);
    assert.match(client.created[0]?.message ?? "", /run-1/);
  } finally {
    bot.close();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("direct runs persist the actual start receipt instead of assuming queued", async () => {
  const candidateDigest = sha256Digest("candidate");
  const cases: readonly {
    readonly name: string;
    readonly makeStatus: (runId: string) => MattermostRunStatus;
    readonly expected: {
      readonly state: "candidate_ready" | "failed";
      readonly outputId?: string;
      readonly outputDigest?: string;
      readonly error?: string;
    };
  }[] = [
    {
      name: "candidate",
      makeStatus: (runId) => ({
        ...status(runId, "candidate_ready"),
        candidate: {
          outputId: "output-ready",
          resultDigest: candidateDigest,
          producedAt: "2026-07-30T00:00:01.000Z",
        },
      }),
      expected: {
        state: "candidate_ready",
        outputId: "output-ready",
        outputDigest: candidateDigest,
      },
    },
    {
      name: "failure",
      makeStatus: (runId) => ({
        ...status(runId, "failed"),
        error: "launch failed",
      }),
      expected: {
        state: "failed",
        error: "launch failed",
      },
    },
  ];

  for (const fixture of cases) {
    const directory = mkdtempSync(
      path.join(tmpdir(), `gsf-bot-receipt-${fixture.name}-`),
    );
    const store = new MattermostIntegrationStore(
      path.join(directory, "bridge.sqlite"),
    );
    const client = new FakeMattermostClient();
    const runs = new FakeRuns();
    runs.startStatus = fixture.makeStatus;
    const bot = new MattermostKandevBot(
      config(),
      client,
      store,
      runs,
      new SingleRepositoryRunRouter(),
    );
    try {
      await bot.start();
      await client.emit(sourcePost(
        `post-${fixture.name}`,
        "@gamestudioflow-agent run combat Implement perfect parry",
      ));

      const binding = store.binding("run-1");
      assert.equal(binding.state, fixture.expected.state);
      assert.equal(binding.outputId, fixture.expected.outputId);
      assert.equal(binding.outputDigest, fixture.expected.outputDigest);
      assert.equal(binding.error, fixture.expected.error);
    } finally {
      bot.close();
      store.close();
      rmSync(directory, { force: true, recursive: true });
    }
  }
});

test("natural language starts once from the source post without creating actions", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-bot-natural-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeMattermostClient();
  const runs = new FakeRuns();
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
  );
  try {
    await bot.start();
    const post = sourcePost(
      "post-natural",
      "@gamestudioflow-agent 请实现完美格挡并运行测试",
    );
    await client.emit(post);
    await client.emit(post);

    assert.equal(runs.starts.length, 1);
    assert.deepEqual(runs.starts[0], {
      postId: "post-natural",
      proposalId: "mm-post-natural",
      repoAlias: "combat",
      title: "请实现完美格挡并运行测试",
      instruction: "请实现完美格挡并运行测试",
      mode: "agent_request",
    });
    assert.equal(store.binding("run-1").idempotencyKey, "post:post-natural");
    assert.equal(client.created.length, 1);
    assert.equal(client.created[0]?.props, undefined);
    assert.match(client.created[0]?.message ?? "", /run-1/);
  } finally {
    bot.close();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("answered runs post one sanitized reply, recover idempotently, and expose no Candidate", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-bot-answer-test-"));
  const filename = path.join(directory, "bridge.sqlite");
  const answer = "结论如下：@all 不需要改代码；也不要通知 @channel 或 @here。";
  const answerDigest = sha256Digest(answer);
  const answeredStatus = (runId: string): MattermostRunStatus => ({
    ...status(runId, "answered"),
    mode: "agent_request",
    response: {
      outputId: "output-answer",
      resultDigest: answerDigest,
      producedAt: "2026-07-30T00:00:01.000Z",
      text: answer,
    },
  });

  const store = new MattermostIntegrationStore(filename);
  store.bindRun({
    runId: "run-answer",
    idempotencyKey: "post:source-answer",
    sourcePostId: "source-answer",
    requesterUserId: USER_ID,
    channelId: CHANNEL_ID,
    rootPostId: "source-answer",
    repositoryAlias: "combat",
    proposalId: "proposal-answer",
    mode: "agent_request",
    state: "running",
  });
  const client = new FakeMattermostClient();
  const runs = new FakeRuns();
  runs.currentStatus = answeredStatus;
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
  );
  try {
    await bot.start();
    assert.equal(store.binding("run-answer").state, "answered");
    assert.equal(client.created.length, 1);
    assert.match(client.created[0]?.message ?? "", /结论如下/);
    assert.doesNotMatch(
      client.created[0]?.message ?? "",
      /@(all|channel|here)\b/iu,
    );

    await client.emit(sourcePost(
      "post-answer-candidate",
      "@gamestudioflow-agent candidate run-answer",
    ));
    assert.match(client.created[1]?.message ?? "", /文本回答，没有 Candidate/);
  } finally {
    bot.close();
    store.close();
  }

  const recoveredStore = new MattermostIntegrationStore(filename);
  const recoveredClient = new FakeMattermostClient();
  const recoveredRuns = new FakeRuns();
  recoveredRuns.currentStatus = answeredStatus;
  const recoveredBot = new MattermostKandevBot(
    config(),
    recoveredClient,
    recoveredStore,
    recoveredRuns,
    new SingleRepositoryRunRouter(),
  );
  try {
    await recoveredBot.start();
    assert.equal(
      recoveredClient.created.length,
      0,
      "restart reconciliation must not duplicate a delivered terminal answer",
    );
  } finally {
    recoveredBot.close();
    recoveredStore.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("legacy signed draft actions remain valid for cards created before the change", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-bot-legacy-draft-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeMattermostClient();
  const runs = new FakeRuns();
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
  );
  try {
    await bot.start();
    const draft = store.createDraft({
      sourcePostId: "legacy-source",
      requesterUserId: USER_ID,
      channelId: CHANNEL_ID,
      rootPostId: "legacy-source",
      repositoryAlias: "combat",
      instruction: "Implement perfect parry",
      title: "Perfect parry",
    });
    const signature = createHmac("sha256", "s".repeat(32))
      .update(`${draft.draftId}\0${USER_ID}\0${CHANNEL_ID}\0confirm`)
      .digest("hex");
    const context = {
      action: "confirm",
      draft_id: draft.draftId,
      signature,
    };
    const actionSwap = await bot.handleAction({
      user_id: USER_ID,
      channel_id: CHANNEL_ID,
      post_id: "draft-reply",
      context: { ...context, action: "reject" },
    });
    assert.equal(actionSwap.statusCode, 403);
    assert.equal(runs.starts.length, 0);
    const result = await bot.handleAction({
      user_id: USER_ID,
      channel_id: CHANNEL_ID,
      post_id: "draft-reply",
      context,
    });
    assert.equal(result.statusCode, 200);
    assert.equal(runs.starts.length, 1);
    assert.equal(runs.starts[0]?.postId, draft.draftId);
    assert.equal(runs.starts[0]?.repoAlias, "combat");
    assert.equal(runs.starts[0]?.instruction, "Implement perfect parry");
    assert.equal(runs.starts[0]?.mode, "implementation");

    const forged = await bot.handleAction({
      user_id: USER_ID,
      channel_id: CHANNEL_ID,
      post_id: "draft-reply",
      context: { ...context, signature: "0".repeat(64) },
    });
    assert.equal(forged.statusCode, 403);
    assert.equal(runs.starts.length, 1);
  } finally {
    bot.close();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("REST backfill recovers an allowlisted command missed by WebSocket", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-bot-backfill-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeMattermostClient();
  const runs = new FakeRuns();
  store.advanceChannelCursor(CHANNEL_ID, 100);
  client.backfillPosts.push(sourcePost(
    "post-backfill",
    "@gamestudioflow-agent run combat Recover missed command",
    { create_at: 200 },
  ));
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
  );
  try {
    await bot.start();
    assert.equal(runs.starts.length, 1);
    assert.equal(runs.starts[0]?.postId, "post-backfill");
    assert.ok((store.channelCursor(CHANNEL_ID) ?? 0) > 100);
  } finally {
    bot.close();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("REST backfill never advances a cursor when Mattermost hits its fixed limit", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-bot-backfill-cap-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeMattermostClient();
  const runs = new FakeRuns();
  store.advanceChannelCursor(CHANNEL_ID, 100);
  client.backfillComplete = false;
  client.backfillPosts.push(sourcePost(
    "post-capped-backfill",
    "@gamestudioflow-agent help",
    { create_at: 200 },
  ));
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
  );
  try {
    await bot.start();
    assert.equal(store.channelCursor(CHANNEL_ID), 100);
  } finally {
    bot.close();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a handled command failure is a terminal dead letter and does not pin backfill", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-bot-dead-letter-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeMattermostClient();
  const runs = new FakeRuns();
  runs.startBarrier = Promise.reject(new Error("Kandev unavailable"));
  store.advanceChannelCursor(CHANNEL_ID, 100);
  client.backfillPosts.push(sourcePost(
    "post-dead-letter",
    "@gamestudioflow-agent run combat Recover missed command",
    { create_at: 200 },
  ));
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
  );
  try {
    await bot.start();
    assert.equal(runs.starts.length, 1);
    assert.equal(store.postState("post-dead-letter"), "failed");
    assert.ok((store.channelCursor(CHANNEL_ID) ?? 0) > 100);
    await bot.backfillPosts();
    assert.equal(runs.starts.length, 1);
  } finally {
    bot.close();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("an edited post digest conflict is audited without replay or cursor pinning", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-bot-edit-conflict-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeMattermostClient();
  const runs = new FakeRuns();
  store.advanceChannelCursor(CHANNEL_ID, 100);
  const original = sourcePost(
    "post-edited",
    "@gamestudioflow-agent run combat Original command",
    { create_at: 200 },
  );
  const originalDigest = sha256Digest({
    channel_id: original.channel_id,
    message: original.message,
    root_id: original.root_id,
    user_id: original.user_id,
  });
  assert.equal(store.claimPost(original.id, originalDigest), true);
  store.completePost(original.id);
  client.backfillPosts.push({
    ...original,
    message: "@gamestudioflow-agent run combat Edited command",
  });
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
  );
  try {
    await bot.start();
    assert.equal(runs.starts.length, 0);
    assert.ok((store.channelCursor(CHANNEL_ID) ?? 0) > 100);
  } finally {
    bot.close();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("close rejects new actions and drain waits for an accepted post handler", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-bot-drain-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeMattermostClient();
  const runs = new FakeRuns();
  const gate = deferred();
  runs.startBarrier = gate.promise;
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
  );
  try {
    await bot.start();
    const accepted = client.emit(sourcePost(
      "post-during-shutdown",
      "@gamestudioflow-agent run combat Accepted before shutdown",
    ));
    await new Promise<void>((resolve) => setImmediate(resolve));
    bot.close();

    let drained = false;
    const draining = bot.drain().then(() => {
      drained = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(drained, false);
    assert.equal((await bot.handleAction({})).statusCode, 503);

    gate.resolve();
    await Promise.all([accepted, draining]);
    assert.equal(drained, true);
  } finally {
    bot.close();
    await bot.drain();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
