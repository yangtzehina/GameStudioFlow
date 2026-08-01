import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  PROTOCOL_VERSION,
  sha256Digest,
  type PromotionDecision,
} from "@gamestudioflow/protocol";

import type { MattermostBotConfig } from "../src/features/mattermost/config.ts";
import type {
  MattermostRunStatus,
  PromoteMattermostRunInput,
  StartMattermostRunInput,
  StartMattermostRunReceipt,
} from "../src/features/mattermost/run-service.ts";
import {
  MattermostAgentBot as MattermostKandevBot,
  type MattermostConversationApplication,
  type MattermostRunApplication,
} from "../src/features/mattermost/bot.ts";
import type {
  CreateMattermostPostInput,
  MattermostBotClient,
  MattermostConversationClient,
  MattermostPost,
  MattermostPostEvent,
  MattermostPostEventListener,
  MattermostPostListener,
} from "../src/features/mattermost/client.ts";
import type {
  MattermostConversationIngress,
  MattermostPendingConversationWake,
} from "../src/features/mattermost/conversation-control.ts";
import type { FrozenConversationContext } from "../src/application/agent-runs/contracts.ts";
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
  readonly superseded: Array<Readonly<{
    runId: string;
    conversation: FrozenConversationContext;
  }>> = [];
  readonly fenced: Array<Readonly<{ runId: string; cutoff: string }>> = [];
  readonly promotions: PromoteMattermostRunInput[] = [];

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

  async promote(input: PromoteMattermostRunInput): Promise<PromotionDecision> {
    this.promotions.push(input);
    const digest = sha256Digest("promotion-fixture");
    return {
      protocolVersion: PROTOCOL_VERSION,
      decisionId: `decision-${this.promotions.length}`,
      idempotencyKey: input.idempotencyKey ?? `promote:${input.runId}`,
      proposalId: "proposal-fixture",
      runId: input.runId,
      status: "hold" as const,
      basedOn: { revision: 1, digest },
      observedCurrentContext: { revision: 1, digest },
      expectedResultGeneration: 0,
      evidenceSetDigest: digest,
      reasons: ["evidence_missing"],
      decidedAt: "2026-07-31T00:00:00.000Z",
    };
  }

  supersedeConversation(
    runId: string,
    conversation: FrozenConversationContext,
  ): void {
    this.superseded.push({ runId, conversation });
  }

  supersedeConversationCutoff(runId: string, cutoff: string): void {
    this.fenced.push({ runId, cutoff });
  }
}

class FakeChannelAwareClient extends FakeMattermostClient
  implements MattermostConversationClient {
  eventListener: MattermostPostEventListener | undefined;
  readonly posts = new Map<string, MattermostPost>();
  loseNextCreateResponse = false;
  failNextCreateBeforeDelivery = false;
  findOwnPostCalls = 0;
  eventsHealth = { authenticated: true, continuous: true };

  async startEvents(listener: MattermostPostEventListener) {
    this.eventListener = listener;
    return { id: BOT_ID, username: "gamestudioflow-agent" };
  }

  async getChannel(channelId: string) {
    return { id: channelId, type: "P" as const };
  }

  async getChannelMember(channelId: string, userId: string) {
    return { channelId, userId };
  }

  async getPost(postId: string): Promise<MattermostPost> {
    const post = this.posts.get(postId);
    if (post === undefined) throw new Error(`Unknown post ${postId}`);
    return post;
  }

  async getThread(postId: string): Promise<readonly MattermostPost[]> {
    const root = this.posts.get(postId);
    if (root === undefined) throw new Error(`Unknown thread ${postId}`);
    return [...this.posts.values()].filter((post) =>
      post.id === postId || post.root_id === postId
    );
  }

  async channelPostsPage(
    channelId: string,
    options: { readonly page?: number; readonly perPage?: number } = {},
  ) {
    const page = options.page ?? 0;
    const perPage = options.perPage ?? 200;
    const posts = [...this.posts.values()]
      .filter((post) => post.channel_id === channelId)
      .sort((left, right) => right.create_at - left.create_at)
      .slice(page * perPage, (page + 1) * perPage);
    return { posts, page, perPage, hasNext: false };
  }

  async ownPostsInThread(): Promise<readonly MattermostPost[]> {
    return [];
  }

  async ownPostsInChannelPage(
    channelId: string,
    options: { readonly page?: number; readonly perPage?: number } = {},
  ) {
    return this.channelPostsPage(channelId, options);
  }

  async findOwnPostByIdempotencyKey(input: {
    readonly channelId: string;
    readonly threadId?: string;
    readonly idempotencyKey: string;
  }): Promise<MattermostPost | undefined> {
    this.findOwnPostCalls += 1;
    return [...this.posts.values()].find((post) =>
      post.user_id === BOT_ID &&
      post.channel_id === input.channelId &&
      post.props?.gamestudioflow_idempotency_key === input.idempotencyKey
    );
  }

  conversationEventsHealth() {
    return { ...this.eventsHealth };
  }

  override async createPost(
    input: CreateMattermostPostInput,
  ): Promise<MattermostPost> {
    if (this.failNextCreateBeforeDelivery) {
      this.failNextCreateBeforeDelivery = false;
      throw new Error("simulated Mattermost delivery failure");
    }
    const post = await super.createPost(input);
    this.posts.set(post.id, post);
    if (this.loseNextCreateResponse) {
      this.loseNextCreateResponse = false;
      throw new Error("simulated lost Mattermost response");
    }
    return post;
  }

  async emitEvent(event: MattermostPostEvent): Promise<void> {
    this.posts.set(event.post.id, event.post);
    assert.ok(this.eventListener);
    await this.eventListener(event);
  }
}

class FakeConversationControl implements MattermostConversationApplication {
  sequence = 0;
  committed = 0;
  readonly ingested: MattermostPostEvent[] = [];
  verified = 0;
  captured = 0;
  retentionRenewed = 0;
  verifyError: Error | undefined;
  readonly wakes = new Map<number, Extract<
    MattermostConversationIngress,
    { readonly action: "wake" }
  >>();
  readonly pendingConsumedFloors: number[] = [];

  async ingest(
    event: MattermostPostEvent,
    origin: "live" | "backfill",
  ): Promise<MattermostConversationIngress> {
    this.ingested.push(event);
    const sequence = ++this.sequence;
    const post = event.post;
    const root = post.root_id || post.id;
    const indexed = {
      schemaVersion: "gamestudioflow.conversation-event.v1" as const,
      sequence,
      eventId: `event-${sequence}`,
      kind: event.event === "posted" ? "message_created" as const :
        event.event === "post_edited" ? "message_updated" as const :
        "message_deleted" as const,
      provider: "mattermost",
      channelId: post.channel_id,
      threadId: root,
      messageId: post.id,
      authorSubjectId: post.user_id,
      sourceCursor: `${sequence}:${post.id}`,
      sourceCreatedAt: new Date(post.create_at).toISOString(),
      sourceUpdatedAt: new Date(post.update_at ?? post.create_at).toISOString(),
      observedAt: new Date(post.create_at).toISOString(),
      contentDigest: sha256Digest(post.message),
      attachmentCount: 0,
      eventDigest: sha256Digest(`event-${sequence}`),
      indexedAt: new Date(post.create_at).toISOString(),
    };
    const addressed = post.message.toLowerCase().includes("@gamestudioflow-agent");
    const wake = origin === "live" && event.event === "posted" &&
      (addressed || post.root_id !== "");
    if (!wake) {
      return {
        action: "indexed",
        attention: { action: "index_only", reason: "ambient_message" },
        receipt: { event: indexed, duplicate: false },
        threadId: root,
        consumerId: `consumer:${root}`,
        contextChanged: true,
      };
    }
    const ingress = {
      action: "wake" as const,
      reason: addressed ? "direct_mention" as const :
        "active_participation" as const,
      receipt: { event: indexed, duplicate: false },
      threadId: root,
      consumerId: `consumer:${root}`,
      post,
      contextChanged: true,
    };
    this.wakes.set(sequence, ingress);
    return ingress;
  }

  offer(): void {}

  async capture(
    ingress: Extract<MattermostConversationIngress, { readonly action: "wake" }>,
  ): Promise<FrozenConversationContext> {
    this.captured += 1;
    const digest = sha256Digest(`conversation-${ingress.receipt.event.sequence}`);
    return {
      artifact: {
        kind: "conversation/transcript+json",
        uri: `cas://sha256/${digest.slice("sha256:".length)}`,
        digest,
      },
      agentId: "coding",
      provider: "mattermost",
      channelId: ingress.post.channel_id,
      threadId: ingress.threadId,
      triggerPostId: ingress.post.id,
      requestPostIds: (ingress.requestPosts ?? [ingress.post]).map((post) =>
        post.id
      ),
      actorUserId: ingress.post.user_id,
      cutoff: ingress.receipt.event.sourceCursor,
      policyVersion: "test-policy-v1",
    };
  }

  async verifyCurrent(): Promise<void> {
    this.verified += 1;
    if (this.verifyError !== undefined) throw this.verifyError;
  }

  renewRetention(): void {
    this.retentionRenewed += 1;
  }

  commitCursor(input: { readonly sequence: number }): void {
    this.committed = Math.max(this.committed, input.sequence);
  }

  pending(
    channelId: string,
    rootId: string,
    afterConsumedSequence = 0,
  ): MattermostPendingConversationWake | undefined {
    this.pendingConsumedFloors.push(afterConsumedSequence);
    const pending = [...this.wakes.values()]
      .filter((item) =>
        item.post.channel_id === channelId &&
        item.threadId === rootId &&
        item.receipt.event.sequence >
          Math.max(this.committed, afterConsumedSequence)
      );
    const ingress = pending.at(-1);
    return ingress === undefined
      ? undefined
      : {
          consumerId: ingress.consumerId,
          threadId: ingress.threadId,
          channelId,
          messageId: ingress.post.id,
          sequence: ingress.receipt.event.sequence,
          requests: pending.map((item) => ({
            messageId: item.post.id,
            sequence: item.receipt.event.sequence,
          })),
          cutoffMessageId: [...pending].sort((left, right) =>
            left.post.create_at - right.post.create_at ||
            left.post.id.localeCompare(right.post.id)
          ).at(-1)!.post.id,
        };
  }

  resumePending(
    pending: MattermostPendingConversationWake,
    posts: readonly MattermostPost[],
  ) {
    const ingress = this.wakes.get(pending.sequence);
    if (ingress === undefined) throw new Error("missing wake");
    const cutoffPost = posts.find((post) => post.id === pending.cutoffMessageId);
    if (cutoffPost === undefined) throw new Error("missing cutoff post");
    const cutoffIngress = [...this.wakes.values()].find((item) =>
      item.post.id === cutoffPost.id
    );
    if (cutoffIngress === undefined) throw new Error("missing cutoff wake");
    return {
      ...ingress,
      requestPosts: posts,
      cutoff: {
        post: cutoffPost,
        event: cutoffIngress.receipt.event,
      },
      commitThroughSequence: pending.sequence,
    };
  }

  releaseThread(): boolean {
    return true;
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
    agentId: "coding",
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
    initialBackfillDays: 30,
    initialBackfillMaxPosts: 10_000,
    participationLeaseMs: 86_400_000,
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
    assert.equal(
      client.created[0]?.idempotencyKey,
      "reply:post-natural:run",
    );
    assert.deepEqual(client.created[0]?.props, {
      gamestudioflow_agent_id: "coding",
      gamestudioflow_idempotency_key: "reply:post-natural:run",
    });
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

test("channel-aware ingress indexes ambient messages without starting a Run", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-channel-aware-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeChannelAwareClient();
  const runs = new FakeRuns();
  const conversation = new FakeConversationControl();
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
    conversation,
  );
  try {
    await bot.start();
    await client.emitEvent({
      event: "posted",
      post: sourcePost("ambient", "这是一条普通频道消息"),
    });

    assert.equal(conversation.ingested.length, 1);
    assert.equal(runs.starts.length, 0);
    assert.equal(client.created.length, 0);
  } finally {
    bot.close();
    await bot.drain();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("mid-message mention freezes context and a leased reply waits then starts a new Run", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-thread-lease-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeChannelAwareClient();
  const runs = new FakeRuns();
  const conversation = new FakeConversationControl();
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
    conversation,
  );
  try {
    await bot.start();
    const root = sourcePost(
      "thread-root",
      "请 @gamestudioflow-agent 实现完美格挡并运行测试",
    );
    await client.emitEvent({ event: "posted", post: root });
    assert.equal(runs.starts.length, 1);
    assert.equal(runs.starts[0]?.conversation?.triggerPostId, root.id);
    assert.equal(conversation.committed, 1);

    const followup = sourcePost(
      "thread-followup",
      "再补一个 101ms 的回退测试",
      { root_id: root.id, create_at: root.create_at + 1 },
    );
    await client.emitEvent({ event: "posted", post: followup });
    assert.equal(runs.starts.length, 1);
    assert.equal(runs.fenced.length, 1);
    assert.equal(conversation.committed, 1);
    assert.equal(conversation.captured, 1);

    const secondFollowup = sourcePost(
      "thread-followup-2",
      "并确认 stamina 上限不会超过 100",
      { root_id: root.id, create_at: root.create_at + 2 },
    );
    await client.emitEvent({ event: "posted", post: secondFollowup });
    assert.equal(runs.starts.length, 1);
    assert.equal(conversation.captured, 1);

    runs.currentStatus = (runId) => runId === "run-1"
      ? status(runId, "candidate_ready")
      : status(runId);
    await bot.reconcileRuns();

    assert.equal(runs.starts.length, 2);
    assert.equal(conversation.captured, 2);
    assert.equal(runs.starts[1]?.postId, secondFollowup.id);
    assert.equal(
      runs.starts[1]?.conversation?.triggerPostId,
      secondFollowup.id,
    );
    assert.deepEqual(runs.starts[1]?.conversation?.requestPostIds, [
      followup.id,
      secondFollowup.id,
    ]);
    assert.equal(conversation.committed, 3);
    assert.equal(
      store.listBindingsForThread({
        agentId: "coding",
        channelId: CHANNEL_ID,
        rootPostId: root.id,
      }).length,
      2,
    );
  } finally {
    bot.close();
    await bot.drain();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("lost Mattermost create response reconciles by idempotency props before committing cursor", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-outbox-reconcile-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeChannelAwareClient();
  const runs = new FakeRuns();
  const conversation = new FakeConversationControl();
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
    conversation,
  );
  try {
    await bot.start();
    client.loseNextCreateResponse = true;
    await client.emitEvent({
      event: "posted",
      post: sourcePost(
        "lost-response",
        "@gamestudioflow-agent 请回答并检查仓库",
      ),
    });

    assert.equal(runs.starts.length, 1);
    assert.equal(client.created.length, 1);
    assert.equal(conversation.committed, 1);
    assert.equal(store.pendingOutbox().length, 0);
  } finally {
    bot.close();
    await bot.drain();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a Run-bound offer is not executed twice while its acceptance reply is unconfirmed", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-consumed-offer-test-"));
  const fixedNow = new Date("2026-07-31T00:00:00.000Z");
  const store = new MattermostIntegrationStore(
    path.join(directory, "bridge.sqlite"),
    { now: () => fixedNow },
  );
  const client = new FakeChannelAwareClient();
  const runs = new FakeRuns();
  const conversation = new FakeConversationControl();
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
    conversation,
  );
  try {
    await bot.start();
    client.failNextCreateBeforeDelivery = true;
    const root = sourcePost(
      "unconfirmed-root",
      "@gamestudioflow-agent implement request A",
    );
    await client.emitEvent({ event: "posted", post: root });

    assert.equal(runs.starts.length, 1);
    assert.equal(conversation.committed, 0);
    assert.equal(
      store.binding("run-1").conversationConsumedThroughSequence,
      1,
    );
    assert.equal(client.created.length, 0);
    assert.equal(client.findOwnPostCalls, 1);

    const followup = sourcePost(
      "unconfirmed-followup",
      "implement request B",
      { root_id: root.id, create_at: root.create_at + 1 },
    );
    await client.emitEvent({ event: "posted", post: followup });
    assert.equal(runs.starts.length, 1);

    runs.currentStatus = (runId) => runId === "run-1"
      ? status(runId, "candidate_ready")
      : status(runId);
    await bot.reconcileRuns();

    assert.equal(runs.starts.length, 2);
    assert.equal(runs.starts[1]?.postId, followup.id);
    assert.deepEqual(runs.starts[1]?.conversation?.requestPostIds, [
      followup.id,
    ]);
    assert.deepEqual(conversation.pendingConsumedFloors, [1]);
    assert.equal(
      store.binding("run-2").conversationConsumedThroughSequence,
      2,
    );
    assert.equal(conversation.committed, 0);
  } finally {
    bot.close();
    await bot.drain();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("channel-aware incomplete sweeps quarantine mentions and fail readiness", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-conversation-cap-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeChannelAwareClient();
  const runs = new FakeRuns();
  const conversation = new FakeConversationControl();
  store.advanceChannelCursor(CHANNEL_ID, 100);
  client.backfillComplete = false;
  client.backfillPosts.push(sourcePost(
    "capped-mention",
    "@gamestudioflow-agent run combat must not execute",
    { create_at: 200 },
  ));
  const bot = new MattermostKandevBot(
    config(),
    client,
    store,
    runs,
    new SingleRepositoryRunRouter(),
    conversation,
  );
  try {
    await bot.start();
    assert.equal(runs.starts.length, 0);
    assert.equal(bot.conversationReady(), false);
    assert.equal(store.channelCursor(CHANNEL_ID), 100);
  } finally {
    bot.close();
    await bot.drain();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a WebSocket continuity gap indexes but cannot wake a new Run", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-conversation-gap-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeChannelAwareClient();
  const runs = new FakeRuns();
  const conversation = new FakeConversationControl();
  const bot = new MattermostKandevBot(
    config(), client, store, runs, new SingleRepositoryRunRouter(), conversation,
  );
  try {
    await bot.start();
    client.eventsHealth = { authenticated: true, continuous: false };
    await client.emitEvent({
      event: "posted",
      post: sourcePost("gap-mention", "please @gamestudioflow-agent check this"),
    });
    assert.equal(conversation.ingested.length, 1);
    assert.equal(runs.starts.length, 0);
    assert.equal(bot.conversationReady(), false);
  } finally {
    bot.close();
    await bot.drain();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("concurrent replies in one Thread cannot pass the single-Run gate", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-thread-race-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeChannelAwareClient();
  const runs = new FakeRuns();
  const conversation = new FakeConversationControl();
  const bot = new MattermostKandevBot(
    config(), client, store, runs, new SingleRepositoryRunRouter(), conversation,
  );
  try {
    await bot.start();
    const gate = deferred();
    runs.startBarrier = gate.promise;
    const root = sourcePost(
      "race-root",
      "@gamestudioflow-agent implement the first request",
    );
    const first = client.emitEvent({ event: "posted", post: root });
    while (runs.starts.length === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const second = client.emitEvent({
      event: "posted",
      post: sourcePost("race-reply", "also add this", {
        root_id: root.id,
        create_at: root.create_at + 1,
      }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(runs.starts.length, 1);
    gate.resolve();
    await Promise.all([first, second]);
    assert.equal(runs.starts.length, 1);
    assert.equal(runs.fenced.length, 1);
  } finally {
    bot.close();
    await bot.drain();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Candidate and Promotion revalidate the frozen Mattermost snapshot", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-promotion-freshness-test-"));
  const store = new MattermostIntegrationStore(path.join(directory, "bridge.sqlite"));
  const client = new FakeChannelAwareClient();
  const runs = new FakeRuns();
  const conversation = new FakeConversationControl();
  const bot = new MattermostKandevBot(
    config(), client, store, runs, new SingleRepositoryRunRouter(), conversation,
  );
  try {
    await bot.start();
    const root = sourcePost(
      "fresh-root",
      "@gamestudioflow-agent implement and test this",
    );
    await client.emitEvent({ event: "posted", post: root });
    runs.currentStatus = (runId) => status(runId, "candidate_ready");
    await bot.reconcileRuns();
    assert.equal(conversation.verified, 1);
    assert.equal(conversation.retentionRenewed, 1);
    assert.equal(runs.fenced.length, 0);

    await client.emitEvent({
      event: "posted",
      post: sourcePost(
        "promote-fresh",
        "@gamestudioflow-agent promote run-1",
        { root_id: root.id, create_at: root.create_at + 1 },
      ),
    });
    assert.equal(conversation.verified, 2);
    assert.equal(runs.fenced.length, 0);
    assert.equal(runs.promotions.length, 1);

    conversation.verifyError = new Error("trigger revision changed");
    await client.emitEvent({
      event: "posted",
      post: sourcePost(
        "promote-stale",
        "@gamestudioflow-agent promote run-1",
        { root_id: root.id, create_at: root.create_at + 2 },
      ),
    });
    assert.equal(runs.fenced.length, 1);
    assert.match(runs.fenced[0]?.cutoff ?? "", /^unverified:sha256:/);
    assert.equal(runs.promotions.length, 2);
  } finally {
    bot.close();
    await bot.drain();
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
