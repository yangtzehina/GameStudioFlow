import {
  createHmac,
  timingSafeEqual,
} from "node:crypto";

import {
  sha256Digest,
  type ApprovalActor,
  type OutputEnvelope,
  type PromotionDecision,
} from "@gamestudioflow/protocol";

import type {
  ApproveMattermostRunInput,
  PromoteMattermostRunInput,
  StartMattermostRunInput,
  StartMattermostRunReceipt,
  MattermostApprovalReceipt,
  MattermostRunMode,
  MattermostRunStatus,
} from "./run-service.js";
import type { FrozenConversationContext } from "../../application/agent-runs/contracts.js";
import type { MattermostBotConfig } from "./config.js";
import {
  parseMattermostCommand,
  type MattermostCommandParseResult,
} from "./command-parser.js";
import {
  type MattermostBotClient,
  type MattermostConversationClient,
  type MattermostPost,
  type MattermostPostEvent,
  type MattermostPostedEvent,
} from "./client.js";
import {
  MattermostPendingRevisionConflictError,
  type MattermostConversationIngress,
  type MattermostPendingConversationWake,
} from "./conversation-control.js";
import type { NaturalLanguageRunRouter } from "./natural-language-parser.js";
import {
  MattermostIntegrationStore,
  MattermostPostDigestConflictError,
  type MattermostBindingState,
  type MattermostRunBinding,
  type MattermostRunDraft,
} from "./store.js";

export interface MattermostActionResult {
  readonly statusCode: number;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface MattermostRunApplication {
  start(input: StartMattermostRunInput): Promise<StartMattermostRunReceipt>;
  status(runId: string): Promise<MattermostRunStatus>;
  candidate(runId: string): Promise<OutputEnvelope | undefined>;
  cancel(runId: string, reason?: string): Promise<MattermostRunStatus>;
  approve(input: ApproveMattermostRunInput): Promise<MattermostApprovalReceipt>;
  promote(input: PromoteMattermostRunInput): Promise<PromotionDecision>;
  supersedeConversation?(
    runId: string,
    conversation: FrozenConversationContext,
  ): void;
  supersedeConversationCutoff?(runId: string, cutoff: string): void;
}

export interface MattermostConversationApplication {
  ingest(
    event: MattermostPostEvent,
    origin: "live" | "backfill",
  ): Promise<MattermostConversationIngress>;
  offer(
    ingress: Extract<MattermostConversationIngress, { readonly action: "wake" }>,
  ): void;
  capture(
    ingress: Extract<MattermostConversationIngress, { readonly action: "wake" }>,
  ): Promise<FrozenConversationContext>;
  verifyCurrent?(conversation: FrozenConversationContext): Promise<void>;
  renewRetention?(conversation: FrozenConversationContext): void;
  commitCursor(input: {
    readonly consumerId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly sequence: number;
  }): void;
  pending(
    channelId: string,
    rootId: string,
    afterConsumedSequence?: number,
  ): MattermostPendingConversationWake | undefined;
  resumePending(
    pending: MattermostPendingConversationWake,
    posts: readonly MattermostPost[],
  ): Extract<MattermostConversationIngress, { readonly action: "wake" }>;
  releaseThread(channelId: string, rootId: string): boolean;
}

interface MattermostActionRequest {
  readonly user_id: string;
  readonly channel_id: string;
  readonly post_id: string;
  readonly context: Readonly<Record<string, unknown>>;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Mattermost action is missing ${name}`);
  }
  return value;
}

function parseActionRequest(value: unknown): MattermostActionRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Mattermost action body must be an object");
  }
  const record = value as Readonly<Record<string, unknown>>;
  const context = record.context;
  if (
    context === null ||
    typeof context !== "object" ||
    Array.isArray(context)
  ) {
    throw new Error("Mattermost action is missing context");
  }
  return {
    user_id: text(record.user_id, "user_id"),
    channel_id: text(record.channel_id, "channel_id"),
    post_id: text(record.post_id, "post_id"),
    context: context as Readonly<Record<string, unknown>>,
  };
}

function safeMarkdownCode(value: string, maximumLength = 2_000): string {
  const truncated = value.length <= maximumLength
    ? value
    : `${value.slice(0, maximumLength - 3)}...`;
  return truncated.replaceAll("```", "` ` `");
}

function titleForInstruction(instruction: string): string {
  const firstLine = instruction.trim().split(/\r?\n/, 1)[0] ?? "Agent request";
  return firstLine.length <= 100 ? firstLine : `${firstLine.slice(0, 97)}...`;
}

function rootPostId(post: MattermostPost): string {
  return post.root_id === "" ? post.id : post.root_id;
}

/** Reconstruct the current revision kind returned by a REST history scan. */
function postEventFromCurrentState(post: MattermostPost): MattermostPostEvent {
  if ((post.delete_at ?? 0) > 0) return { event: "post_deleted", post };
  if ((post.edit_at ?? 0) > post.create_at) {
    return { event: "post_edited", post };
  }
  return { event: "posted", post };
}

function isConversationClient(
  client: MattermostBotClient,
): client is MattermostConversationClient {
  return "findOwnPostByIdempotencyKey" in client &&
    typeof client.findOwnPostByIdempotencyKey === "function" &&
    "getChannelMember" in client &&
    typeof client.getChannelMember === "function";
}

function phaseToBindingState(phase: MattermostRunStatus["phase"]): MattermostBindingState {
  switch (phase) {
    case "queued":
      return "queued";
    case "starting":
      return "launching";
    case "running":
    case "cancelling":
      return "running";
    case "candidate_ready":
      return "candidate_ready";
    case "answered":
      return "answered";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
  }
}

const TERMINAL_BINDING_STATES = new Set<MattermostBindingState>([
  "candidate_ready",
  "answered",
  "failed",
  "cancelled",
]);

const ACTIVE_BINDING_STATES: readonly MattermostBindingState[] = [
  "queued",
  "launching",
  "running",
];

function isRunRequest(
  command: Exclude<MattermostCommandParseResult, { readonly kind: "ignored" }>,
): command is Extract<
  MattermostCommandParseResult,
  { readonly kind: "run" | "run_natural_language" }
> {
  return command.kind === "run" || command.kind === "run_natural_language";
}

function safeAgentResponse(value: string, maximumLength = 14_000): string {
  const withoutMassMentions = value.replace(
    /@(all|channel|here)\b/giu,
    (_match, group: string) => `@\u200b${group}`,
  );
  if (withoutMassMentions.length <= maximumLength) {
    return withoutMassMentions;
  }
  return `${withoutMassMentions.slice(0, maximumLength - 3)}...`;
}

function statusMessage(status: MattermostRunStatus): string {
  if (status.phase === "answered" && status.response !== undefined) {
    return [
      safeAgentResponse(status.response.text),
      `Run \`${status.runId}\` · Repository \`${status.repoAlias}\``,
    ].join("\n\n");
  }
  const details = [
    `Run \`${status.runId}\`: **${status.phase}**`,
    `Repository: \`${status.repoAlias}\``,
    `Deadline: ${status.deadlineAt}`,
  ];
  if (status.candidate !== undefined) {
    details.push(
      `Candidate: \`${status.candidate.outputId}\``,
      `Digest: \`${status.candidate.resultDigest}\``,
    );
  }
  if (status.error !== undefined) {
    details.push(`Error: ${safeMarkdownCode(status.error, 500)}`);
  }
  return details.join("\n");
}

function candidateMessage(output: OutputEnvelope | undefined): string {
  if (output === undefined) return "Candidate 尚未生成。";
  return [
    `Candidate \`${output.outputId}\` 已封存。`,
    `Result digest: \`${output.resultDigest}\``,
    `Context: revision ${output.basedOn.revision}, \`${output.basedOn.digest}\``,
    ...(output.summary === undefined
      ? []
      : [`Summary: ${safeMarkdownCode(output.summary, 800)}`]),
  ].join("\n");
}

function promotionMessage(decision: PromotionDecision): string {
  return [
    `Promotion: **${decision.status.toUpperCase()}**`,
    `Run: \`${decision.runId}\``,
    `Reasons: ${decision.reasons.map((reason) => `\`${reason}\``).join(", ")}`,
    "此操作只更新/评估 Context Kernel 状态，不会 commit、push 或创建 PR。",
  ].join("\n");
}

function helpMessage(botUsername: string, aliases: readonly string[]): string {
  return [
    "GameStudioFlow Kandev Agent 命令：",
    `- \`@${botUsername} run <repo> <instruction>\``,
    `- \`@${botUsername} status|cancel|candidate|approve|promote <run_id>\``,
    `- \`@${botUsername} stop\`（结束当前 Thread 的 24 小时参与租约）`,
    `- 自然语言：\`@${botUsername} <问题或需求>\`（Codex 判断直接回答或产出代码）`,
    `允许的仓库别名：${aliases.map((alias) => `\`${alias}\``).join(", ")}`,
    "显式 `run` 始终按代码实现执行；自然 mention 由 Codex 在同一 Run 内判断结果类型。",
    "没有可信 CI Evidence 时，Promotion 会保持 HOLD。",
  ].join("\n");
}

export class MattermostAgentBot {
  readonly #config: MattermostBotConfig;
  readonly #client: MattermostBotClient;
  readonly #store: MattermostIntegrationStore;
  readonly #runs: MattermostRunApplication;
  readonly #runRouter: NaturalLanguageRunRouter;
  readonly #conversation: MattermostConversationApplication | undefined;
  readonly #allowedUsers: ReadonlySet<string>;
  readonly #allowedChannels: ReadonlySet<string>;
  readonly #aliases: readonly string[];
  #botUserId: string | undefined;
  #outboxTimer: ReturnType<typeof setInterval> | undefined;
  #reconcileTimer: ReturnType<typeof setInterval> | undefined;
  #backfillTimer: ReturnType<typeof setInterval> | undefined;
  #flushing = false;
  #reconciling = false;
  #backfilling = false;
  #closing = false;
  #started = false;
  readonly #incompleteSweepChannels = new Set<string>();
  readonly #inbound = new Set<Promise<unknown>>();
  #conversationTail: Promise<void> = Promise.resolve();

  constructor(
    config: MattermostBotConfig,
    client: MattermostBotClient,
    store: MattermostIntegrationStore,
    runs: MattermostRunApplication,
    runRouter: NaturalLanguageRunRouter,
    conversation?: MattermostConversationApplication,
  ) {
    this.#config = config;
    this.#client = client;
    this.#store = store;
    this.#runs = runs;
    this.#runRouter = runRouter;
    this.#conversation = conversation;
    this.#allowedUsers = new Set(config.allowedUserIds);
    this.#allowedChannels = new Set(config.allowedChannelIds);
    this.#aliases = config.repositories.map((repository) => repository.alias);
  }

  async start(): Promise<void> {
    this.#started = false;
    this.#closing = false;
    if (this.#conversation !== undefined && !isConversationClient(this.#client)) {
      throw new Error("Channel-aware Mattermost requires the conversation client");
    }
    const user = this.#conversation === undefined
      ? await this.#client.start((event) =>
          this.#trackInbound(async () => {
            await this.#onPosted(event);
          })
        )
      : await (this.#client as MattermostConversationClient).startEvents((event) =>
          this.#trackInbound(async () => {
            await this.#serializeConversation(() =>
              this.#onConversationEvent(event, "live")
            );
          })
        );
    if (user.username.toLowerCase() !== this.#config.username.toLowerCase()) {
      this.#client.close();
      throw new Error(
        `MATTERMOST_BOT_USERNAME ${this.#config.username} does not match token user ${user.username}`,
      );
    }
    this.#botUserId = user.id;
    if (this.#conversation !== undefined) {
      try {
        await this.#initialConversationBackfill();
      } catch (error) {
        // Historical discovery never wakes the Agent. A failed bounded pass is
        // logged and can be retried lazily without claiming missing history is
        // present in a Snapshot.
        console.warn(JSON.stringify({
          event: "mattermost_initial_conversation_backfill_failed",
          message: error instanceof Error ? error.message : String(error),
        }));
      }
    }
    for (const channelId of this.#allowedChannels) {
      if (this.#store.channelCursor(channelId) === undefined) {
        this.#store.advanceChannelCursor(channelId, Date.now());
      }
    }
    this.#outboxTimer = setInterval(() => void this.flushOutbox(), 1_000);
    this.#reconcileTimer = setInterval(
      () => void this.reconcileRuns(),
      3_000,
    );
    this.#backfillTimer = setInterval(
      () => void this.backfillPosts(),
      5_000,
    );
    await this.flushOutbox();
    await this.reconcileRuns();
    await this.backfillPosts();
    this.#started = true;
  }

  /** Fail-closed health for channel-aware delivery and recovery. */
  conversationReady(): boolean {
    if (!this.#started || this.#closing) return false;
    if (this.#conversation === undefined) return true;
    if (this.#incompleteSweepChannels.size > 0) return false;
    if (!isConversationClient(this.#client)) return false;
    const events = this.#client.conversationEventsHealth?.();
    return events === undefined ||
      (events.authenticated && events.continuous);
  }

  close(): void {
    this.#closing = true;
    this.#started = false;
    if (this.#outboxTimer !== undefined) clearInterval(this.#outboxTimer);
    if (this.#reconcileTimer !== undefined) clearInterval(this.#reconcileTimer);
    if (this.#backfillTimer !== undefined) clearInterval(this.#backfillTimer);
    this.#outboxTimer = undefined;
    this.#reconcileTimer = undefined;
    this.#backfillTimer = undefined;
    this.#client.close();
  }

  async drain(): Promise<void> {
    for (;;) {
      const inbound = [...this.#inbound];
      if (
        inbound.length === 0 &&
        !this.#flushing &&
        !this.#reconciling &&
        !this.#backfilling
      ) {
        return;
      }
      if (inbound.length > 0) {
        await Promise.allSettled(inbound);
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  handleAction(value: unknown): Promise<MattermostActionResult> {
    if (this.#closing) {
      return Promise.resolve({
        statusCode: 503,
        body: { error: "workflow_bridge_stopping" },
      });
    }
    return this.#trackInbound(() => this.#handleAction(value));
  }

  async #handleAction(value: unknown): Promise<MattermostActionResult> {
    let request: MattermostActionRequest;
    try {
      request = parseActionRequest(value);
    } catch (error) {
      return {
        statusCode: 400,
        body: { error: error instanceof Error ? error.message : String(error) },
      };
    }
    if (!this.#isAuthorized(request.user_id, request.channel_id)) {
      return { statusCode: 403, body: { error: "not_authorized" } };
    }
    const action = request.context.action;
    const draftId = request.context.draft_id;
    const signature = request.context.signature;
    if (
      (action !== "confirm" && action !== "reject") ||
      typeof draftId !== "string" ||
      typeof signature !== "string" ||
      !this.#validActionSignature(
        draftId,
        request.user_id,
        request.channel_id,
        action,
        signature,
      )
    ) {
      return { statusCode: 403, body: { error: "invalid_action_signature" } };
    }

    try {
      const draft = this.#store.decideDraft(
        draftId,
        action === "confirm" ? "confirmed" : "rejected",
        request.user_id,
        request.channel_id,
      );
      if (action === "reject") {
        return {
          statusCode: 200,
          body: {
            update: {
              message: `Draft \`${draft.draftId}\` 已取消。`,
              props: {},
            },
          },
        };
      }
      const receipt = await this.#startDraft(draft);
      return {
        statusCode: 200,
        body: {
          update: {
            message: [
              `已确认并排队 Run \`${receipt.runId}\`。`,
              `Repository: \`${draft.repositoryAlias}\``,
              `使用 \`@${this.#config.username} status ${receipt.runId}\` 查询。`,
            ].join("\n"),
            props: {},
          },
        },
      };
    } catch (error) {
      return {
        statusCode: 409,
        body: { error: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  async flushOutbox(): Promise<void> {
    if (this.#closing || this.#flushing) return;
    this.#flushing = true;
    try {
      for (;;) {
        const claim = this.#store.claimNextOutbox();
        if (claim === undefined) break;
        const item = claim.item;
        try {
          // Fresh claims take the fast path. Only a retry or an expired claim
          // can represent an unknown POST result and therefore pays for the
          // canonical Thread reconciliation scan.
          const reconciled = claim.reconcileFirst &&
              isConversationClient(this.#client)
            ? await this.#client.findOwnPostByIdempotencyKey({
                channelId: item.channelId,
                threadId: item.rootPostId,
                idempotencyKey: item.idempotencyKey,
              })
            : undefined;
          const posted = reconciled ?? await this.#client.createPost({
              channelId: item.channelId,
              rootId: item.rootPostId,
              message: item.message,
              ...(item.props === undefined ? {} : { props: item.props }),
              idempotencyKey: item.idempotencyKey,
            });
          if (item.cursorCommit !== undefined) {
            if (this.#conversation === undefined) {
              throw new Error("Conversation cursor commit has no control plane");
            }
            this.#conversation.commitCursor(item.cursorCommit);
          }
          this.#store.completeOutboxClaim(claim.claimId, posted.id);
        } catch (error) {
          if (isConversationClient(this.#client)) {
            try {
              const existing = await this.#client.findOwnPostByIdempotencyKey({
                channelId: item.channelId,
                threadId: item.rootPostId,
                idempotencyKey: item.idempotencyKey,
              });
              if (existing !== undefined) {
                if (item.cursorCommit !== undefined) {
                  if (this.#conversation === undefined) {
                    throw new Error("Conversation cursor commit has no control plane");
                  }
                  this.#conversation.commitCursor(item.cursorCommit);
                }
                this.#store.completeOutboxClaim(claim.claimId, existing.id);
                continue;
              }
            } catch (reconcileError) {
              console.warn(JSON.stringify({
                event: "mattermost_outbox_reconcile_failed",
                message: reconcileError instanceof Error
                  ? reconcileError.message
                  : String(reconcileError),
                outbox_id: item.id,
              }));
            }
          }
          this.#store.failOutboxClaim(
            claim.claimId,
            error instanceof Error ? error.message : String(error),
          );
          // Keep the durable outbox totally ordered. A later cursor-bearing
          // reply must not commit across this unconfirmed predecessor.
          break;
        }
      }
    } finally {
      this.#flushing = false;
    }
  }

  async reconcileRuns(): Promise<void> {
    if (this.#closing || this.#reconciling) return;
    this.#reconciling = true;
    try {
      for (const binding of this.#store.listBindings()) {
        try {
          const status = await this.#runs.status(binding.runId);
          const next = phaseToBindingState(status.phase);
          const output = status.candidate ?? status.response;
          const response = status.response?.text;
          const changed = next !== binding.state ||
            output?.outputId !== binding.outputId ||
            output?.resultDigest !== binding.outputDigest ||
            response !== binding.response ||
            status.error !== binding.error;
          if (
            TERMINAL_BINDING_STATES.has(next) &&
            !TERMINAL_BINDING_STATES.has(binding.state) &&
            binding.conversationDigest !== undefined
          ) {
            const frozen = this.#conversationFromBinding(binding);
            if (
              frozen === undefined ||
              this.#conversation?.renewRetention === undefined
            ) {
              throw new Error("Conversation retention renewal is unavailable");
            }
            this.#conversation.renewRetention(frozen);
          }
          const updated = changed
            ? this.#store.updateBinding(binding.runId, next, {
              ...(output === undefined
                ? {}
                : {
                  outputId: output.outputId,
                  outputDigest: output.resultDigest,
                }),
              ...(response === undefined ? {} : { response }),
              ...(status.error === undefined ? {} : { error: status.error }),
            })
            : binding;
          if (
            next === "candidate_ready" &&
            binding.state !== "candidate_ready" &&
            updated.conversationDigest !== undefined
          ) {
            await this.#verifyConversationOrFence(updated);
          }
          if (changed || TERMINAL_BINDING_STATES.has(next)) {
            this.#enqueueStatusUpdate(updated, status);
          }
          if (TERMINAL_BINDING_STATES.has(next)) {
            await this.#serializeConversation(() =>
              this.#drainPendingThread(updated)
            );
          }
        } catch (error) {
          console.warn(JSON.stringify({
            event: "mattermost_run_reconcile_failed",
            message: error instanceof Error ? error.message : String(error),
            run_id: binding.runId,
          }));
        }
      }
      await this.flushOutbox();
    } finally {
      this.#reconciling = false;
    }
  }

  async #drainPendingThread(binding: MattermostRunBinding): Promise<void> {
    const client = this.#client;
    if (
      this.#conversation === undefined ||
      !isConversationClient(client)
    ) return;
    const threadBindings = this.#store.listBindingsForThread({
      agentId: binding.agentId,
      channelId: binding.channelId,
      rootPostId: binding.rootPostId,
    });
    if (threadBindings.some((item) => ACTIVE_BINDING_STATES.includes(item.state))) {
      return;
    }
    const consumedThroughSequence = threadBindings.reduce(
      (maximum, item) => Math.max(
        maximum,
        item.conversationConsumedThroughSequence ?? 0,
      ),
      0,
    );
    const pending = this.#conversation.pending(
      binding.channelId,
      binding.rootPostId,
      consumedThroughSequence,
    );
    if (pending === undefined) return;
    if (pending.invalidatedBy !== undefined) {
      this.#deadLetterPending(pending);
      return;
    }
    const posts = await Promise.all(
      pending.requests.map((request) => client.getPost(request.messageId)),
    );
    if (posts.some((post) => !this.#isAuthorized(post.user_id, post.channel_id))) {
      throw new Error("Pending Mattermost wake is no longer authorized");
    }
    let ingress: Extract<
      MattermostConversationIngress,
      { readonly action: "wake" }
    >;
    try {
      ingress = this.#conversation.resumePending(pending, posts);
    } catch (error) {
      if (error instanceof MattermostPendingRevisionConflictError) {
        this.#deadLetterPending(pending);
        return;
      }
      throw error;
    }
    const post = ingress.post;
    const parsed = parseMattermostCommand(post.message, this.#config.username);
    const effective = parsed.kind === "ignored"
      ? {
          kind: "run_natural_language" as const,
          instruction: post.message,
        }
      : parsed;
    if (!isRunRequest(effective)) {
      throw new Error("Pending Mattermost wake no longer contains a run request");
    }
    const frozen = await this.#conversation.capture(ingress);
    await this.#dispatch(post, effective, frozen, ingress);
  }

  #deadLetterPending(pending: MattermostPendingConversationWake): void {
    this.#store.enqueueOutbox({
      idempotencyKey:
        `pending-invalidated:${pending.messageId}:${pending.sequence}`,
      channelId: pending.channelId,
      rootPostId: pending.threadId,
      message: pending.invalidatedBy === "attachment"
        ? "待处理消息含附件；当前编码 Agent 不读取附件正文，本次未执行。请改为纯文本后重新 mention。"
        : "待处理消息在进入 Agent 前已被编辑或删除，本次未执行；请重新 mention 提交当前版本。",
      cursorCommit: {
        consumerId: pending.consumerId,
        provider: "mattermost",
        channelId: pending.channelId,
        sequence: pending.sequence,
      },
    });
  }

  async backfillPosts(): Promise<void> {
    if (
      this.#closing ||
      this.#backfilling ||
      this.#allowedChannels.size === 0
    ) return;
    this.#backfilling = true;
    try {
      for (const channelId of this.#allowedChannels) {
        const since = this.#store.channelCursor(channelId);
        if (since === undefined) continue;
        const sweepStartedAt = Date.now();
        try {
          const sweep = await this.#client.postsSince(
            channelId,
            Math.max(0, since - 1),
          );
          if (!sweep.complete) {
            // The since endpoint has a fixed 1000-row ceiling and no cursor
            // for the remainder. Quarantine what it returned as historical
            // metadata so an incomplete page can never wake an Agent.
            this.#incompleteSweepChannels.add(channelId);
          }
          let complete = true;
          for (const post of sweep.posts) {
            const handled = this.#conversation === undefined
              ? await this.#onPosted({ event: "posted", post })
              : await this.#serializeConversation(
                  () => this.#onConversationEvent(
                    postEventFromCurrentState(post),
                    sweep.complete ? "live" : "backfill",
                  ),
                );
            if (!handled) {
              complete = false;
            }
          }
          if (complete && sweep.complete) {
            this.#store.advanceChannelCursor(channelId, sweepStartedAt);
            this.#incompleteSweepChannels.delete(channelId);
          } else if (!sweep.complete) {
            console.warn(JSON.stringify({
              channel_id: channelId,
              event: "mattermost_backfill_incomplete",
              message:
                "Mattermost since response reached its fixed limit; cursor was not advanced",
            }));
          }
        } catch (error) {
          this.#incompleteSweepChannels.add(channelId);
          console.warn(JSON.stringify({
            channel_id: channelId,
            event: "mattermost_backfill_failed",
            message: error instanceof Error ? error.message : String(error),
          }));
        }
      }
    } finally {
      this.#backfilling = false;
    }
  }

  async #initialConversationBackfill(): Promise<void> {
    if (
      this.#conversation === undefined ||
      !isConversationClient(this.#client)
    ) return;
    const cutoff = Date.now() - this.#config.initialBackfillDays * 86_400_000;
    channelBackfill: for (const channelId of this.#allowedChannels) {
      const seen = new Set<string>();
      let indexed = 0;
      for (let page = 0; indexed < this.#config.initialBackfillMaxPosts; page += 1) {
        const result = await this.#client.channelPostsPage(channelId, {
          page,
          perPage: Math.min(
            200,
            this.#config.initialBackfillMaxPosts - indexed,
          ),
        });
        const fresh = result.posts.filter((post) => !seen.has(post.id));
        if (result.hasNext && fresh.length === 0) {
          throw new Error("Mattermost initial backfill pagination did not advance");
        }
        for (const post of fresh) {
          seen.add(post.id);
          if (post.create_at < cutoff) continue channelBackfill;
          await this.#serializeConversation(() =>
            this.#conversation?.ingest(
              postEventFromCurrentState(post),
              "backfill",
            ) ?? Promise.resolve({ action: "outside_allowlist" as const })
          );
          indexed += 1;
          if (indexed >= this.#config.initialBackfillMaxPosts) break;
        }
        if (!result.hasNext) break;
      }
    }
  }

  async #onConversationEvent(
    event: MattermostPostEvent,
    origin: "live" | "backfill",
  ): Promise<boolean> {
    const conversation = this.#conversation;
    if (conversation === undefined) {
      return event.event === "posted" ? this.#onPosted(event) : true;
    }
    const transport = isConversationClient(this.#client)
      ? this.#client.conversationEventsHealth?.()
      : undefined;
    const safeOrigin = origin === "live" && transport !== undefined &&
        !transport.continuous
      ? "backfill"
      : origin;
    const ingress = await conversation.ingest(event, safeOrigin);
    if (ingress.action === "outside_allowlist") return true;

    // Historical discovery is visibility-only. It must never wake an Agent or
    // invalidate a Candidate that was captured from a later live cutoff.
    if (safeOrigin === "backfill") return true;

    const parsed = event.event === "posted"
      ? parseMattermostCommand(event.post.message, this.#config.username)
      : undefined;
    const affectsAgentContext = event.event !== "posted" ||
      parsed?.kind === "ignored" ||
      parsed?.kind === "run" ||
      parsed?.kind === "run_natural_language";
    // Transport replies from this Bot are visible to later snapshots, but they
    // cannot invalidate the very Run whose acknowledgement/result they carry.
    // Likewise, control commands (status/approve/promote/etc.) operate on a
    // frozen Run and are not new model input for that Run.
    if (
      ingress.contextChanged &&
      event.post.user_id !== this.#botUserId &&
      affectsAgentContext
    ) {
      this.#fenceConversationFreshness(
        event.post.channel_id,
        ingress.threadId,
        ingress.receipt.event.sourceCursor,
      );
    }
    if (event.event !== "posted") return true;

    if (ingress.action !== "wake") {
      // An unauthorized mention still receives a deterministic denial, while
      // ordinary ambient messages remain index-only and silent.
      const indexedCommand = parsed ?? parseMattermostCommand(
        event.post.message,
        this.#config.username,
      );
      return indexedCommand.kind === "ignored"
        ? true
        : this.#onPosted(event, indexedCommand);
    }
    const wakeCommand = parsed ?? parseMattermostCommand(
      event.post.message,
      this.#config.username,
    );
    const effective = wakeCommand.kind === "ignored"
      ? {
          kind: "run_natural_language" as const,
          instruction: event.post.message,
        }
      : wakeCommand;
    return this.#onPosted(event, effective, ingress);
  }

  #fenceConversationFreshness(
    channelId: string,
    rootId: string,
    cutoff: string,
  ): void {
    if (this.#runs.supersedeConversationCutoff === undefined) {
      throw new Error("Conversation freshness backend is unavailable");
    }
    for (const binding of this.#store.listBindingsForThread({
      agentId: this.#config.agentId,
      channelId,
      rootPostId: rootId,
    })) {
      if (
        binding.conversationCutoff !== undefined &&
        binding.conversationCutoff !== cutoff
      ) {
        this.#runs.supersedeConversationCutoff(binding.runId, cutoff);
      }
    }
  }

  async #onPosted(
    event: MattermostPostedEvent,
    parsedOverride?: Exclude<
      MattermostCommandParseResult,
      { readonly kind: "ignored" }
    >,
    conversationIngress?: Extract<
      MattermostConversationIngress,
      { readonly action: "wake" }
    >,
  ): Promise<boolean> {
    const post = event.post;
    if (post.user_id === this.#botUserId) return true;
    const parsed = parsedOverride ??
      parseMattermostCommand(post.message, this.#config.username);
    if (parsed.kind === "ignored") return true;
    const digest = sha256Digest({
      channel_id: post.channel_id,
      message: post.message,
      root_id: post.root_id,
      user_id: post.user_id,
    });
    try {
      if (!this.#store.claimPost(post.id, digest)) {
        const state = this.#store.postState(post.id);
        return state === "completed" || state === "failed";
      }
    } catch (error) {
      if (error instanceof MattermostPostDigestConflictError) {
        // Mattermost edits retain the post ID. The original immutable inbox
        // event owns any side effect; do not re-execute edited content or pin
        // the recovery cursor forever.
        console.warn(JSON.stringify({
          event: "mattermost_post_digest_conflict",
          post_id: post.id,
        }));
        return true;
      }
      throw error;
    }

    let offeredIngress: typeof conversationIngress;
    let pendingBehindActiveRun = false;
    try {
      if (!this.#isAuthorized(post.user_id, post.channel_id)) {
        this.#reply(post, `你没有使用 @${this.#config.username} 的权限。`, "denied");
      } else if (
        conversationIngress !== undefined &&
        this.#conversation !== undefined &&
        isRunRequest(parsed)
      ) {
        this.#conversation.offer(conversationIngress);
        offeredIngress = conversationIngress;
        const active = this.#store.listBindingsForThread({
          agentId: this.#config.agentId,
          channelId: post.channel_id,
          rootPostId: conversationIngress.threadId,
          states: ACTIVE_BINDING_STATES,
        });
        if (active.length > 0) {
          pendingBehindActiveRun = true;
          this.#reply(
            post,
            "已记录到当前 Thread；正在运行的 Agent 结束后会合并为下一次独立 Run。",
            "pending",
          );
        } else {
          const frozen = await this.#conversation.capture(conversationIngress);
          await this.#dispatch(post, parsed, frozen, conversationIngress);
        }
      } else {
        await this.#dispatch(post, parsed);
      }
      this.#store.completePost(post.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#store.failPost(post.id, message);
      this.#reply(
        post,
        `请求失败：${safeMarkdownCode(message, 800)}`,
        "failed",
        undefined,
        pendingBehindActiveRun ? undefined : offeredIngress,
      );
    }
    await this.flushOutbox();
    // Both completed and failed receipts are terminal. A handled failure is a
    // dead letter with a durable reply; retrying the same chat event could
    // repeat an external side effect. Crashes remain in `processing` and are
    // reclaimed only after the lease expires.
    return true;
  }

  async #trackInbound<T>(operation: () => Promise<T>): Promise<T> {
    const pending = operation();
    this.#inbound.add(pending);
    try {
      return await pending;
    } finally {
      this.#inbound.delete(pending);
    }
  }

  /**
   * One durable Bot identity consumes conversation events in a single order.
   * This closes the check-then-start race for the per-Thread single-Run rule
   * while leaving unrelated HTTP action handling independent.
   */
  #serializeConversation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#conversationTail.then(operation);
    this.#conversationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #dispatch(
    post: MattermostPost,
    command: Exclude<MattermostCommandParseResult, { readonly kind: "ignored" }>,
    conversation?: FrozenConversationContext,
    conversationIngress?: Extract<
      MattermostConversationIngress,
      { readonly action: "wake" }
    >,
  ): Promise<void> {
    switch (command.kind) {
      case "help":
        this.#reply(post, helpMessage(this.#config.username, this.#aliases), "help");
        return;
      case "stop_thread": {
        const rootId = rootPostId(post);
        const released = this.#conversation?.releaseThread(
          post.channel_id,
          rootId,
        ) ?? false;
        this.#reply(
          post,
          released
            ? "当前 Thread 的 Agent 参与租约已结束；下次需要重新 mention。"
            : "当前 Thread 没有活动的 Agent 参与租约。",
          "stop",
        );
        return;
      }
      case "invalid":
        this.#reply(
          post,
          `命令无效（\`${command.code}\`）：${command.message}\n\n${helpMessage(this.#config.username, this.#aliases)}`,
          "invalid",
        );
        return;
      case "run":
        await this.#startDirect(
          post,
          command.repoAlias,
          command.instruction,
          conversation,
          conversationIngress,
        );
        return;
      case "run_natural_language":
        await this.#startNaturalLanguage(
          post,
          command.instruction,
          conversation,
          conversationIngress,
        );
        return;
      case "status": {
        const binding = this.#visibleBinding(command.runId, post.channel_id);
        this.#reply(post, statusMessage(await this.#runs.status(binding.runId)), "status");
        return;
      }
      case "cancel": {
        const binding = this.#visibleBinding(command.runId, post.channel_id);
        const status = await this.#runs.cancel(
          binding.runId,
          `Mattermost user ${post.user_id} requested cancellation`,
        );
        const state = phaseToBindingState(status.phase);
        if (state !== binding.state) this.#store.updateBinding(binding.runId, state);
        this.#reply(post, statusMessage(status), "cancel");
        return;
      }
      case "candidate": {
        const binding = this.#visibleBinding(command.runId, post.channel_id);
        const status = await this.#runs.status(binding.runId);
        if (status.phase === "answered") {
          this.#reply(
            post,
            `Run \`${binding.runId}\` 是文本回答，没有 Candidate。`,
            "candidate",
          );
          return;
        }
        this.#reply(
          post,
          candidateMessage(await this.#runs.candidate(binding.runId)),
          "candidate",
        );
        return;
      }
      case "approve": {
        const binding = this.#visibleBinding(command.runId, post.channel_id);
        const user = await this.#client.userById(post.user_id);
        const actor: ApprovalActor = {
          provider: "mattermost",
          subjectId: user.id,
          displayName: user.username,
        };
        const approval = await this.#runs.approve({
          runId: binding.runId,
          actor,
          approved: true,
          comment: `Approved from Mattermost post ${post.id}`,
        });
        this.#reply(
          post,
          `Approval 已记录：\`${approval.record.approvalId}\`，actor \`@${user.username}\`。`,
          "approve",
        );
        return;
      }
      case "promote": {
        const binding = this.#visibleBinding(command.runId, post.channel_id);
        await this.#verifyConversationOrFence(binding);
        const decision = await this.#runs.promote({
          runId: binding.runId,
          idempotencyKey: `mattermost:${post.id}:promote:${binding.runId}`,
        });
        this.#reply(post, promotionMessage(decision), "promote");
      }
    }
  }

  async #verifyConversationOrFence(
    binding: MattermostRunBinding,
  ): Promise<boolean> {
    if (binding.conversationDigest === undefined) return true;
    const fence = (): void => {
      if (this.#runs.supersedeConversationCutoff === undefined) {
        throw new Error("Conversation freshness backend is unavailable");
      }
      this.#runs.supersedeConversationCutoff(
        binding.runId,
        `unverified:${binding.conversationDigest}`,
      );
    };
    if (
      this.#conversation === undefined ||
      this.#conversation.verifyCurrent === undefined ||
      binding.conversationCutoff === undefined ||
      binding.conversationPolicyVersion === undefined ||
      !this.conversationReady()
    ) {
      fence();
      return false;
    }
    const conversation = this.#conversationFromBinding(binding);
    if (conversation === undefined) {
      fence();
      return false;
    }
    try {
      await this.#conversation.verifyCurrent(conversation);
      return true;
    } catch (error) {
      fence();
      console.warn(JSON.stringify({
        event: "mattermost_conversation_freshness_unverified",
        message: error instanceof Error ? error.message : String(error),
        run_id: binding.runId,
      }));
      return false;
    }
  }

  #conversationFromBinding(
    binding: MattermostRunBinding,
  ): FrozenConversationContext | undefined {
    if (
      binding.conversationDigest === undefined ||
      binding.conversationCutoff === undefined ||
      binding.conversationPolicyVersion === undefined
    ) return undefined;
    return {
      artifact: {
        kind: "conversation/transcript+json",
        uri: `cas://sha256/${binding.conversationDigest.slice("sha256:".length)}`,
        digest: binding.conversationDigest as FrozenConversationContext["artifact"]["digest"],
      },
      agentId: binding.agentId,
      provider: "mattermost",
      channelId: binding.channelId,
      threadId: binding.rootPostId,
      triggerPostId: binding.sourcePostId,
      actorUserId: binding.requesterUserId,
      cutoff: binding.conversationCutoff,
      policyVersion: binding.conversationPolicyVersion,
    };
  }

  async #startDirect(
    post: MattermostPost,
    repositoryAlias: string,
    instruction: string,
    conversation?: FrozenConversationContext,
    conversationIngress?: Extract<
      MattermostConversationIngress,
      { readonly action: "wake" }
    >,
  ): Promise<void> {
    if (instruction.length > 16_000) {
      throw new Error("Instruction exceeds 16000 characters");
    }
    await this.#startFromPost(
      post,
      repositoryAlias,
      titleForInstruction(instruction),
      instruction,
      "implementation",
      conversation,
      conversationIngress,
    );
  }

  async #startNaturalLanguage(
    post: MattermostPost,
    instruction: string,
    conversation?: FrozenConversationContext,
    conversationIngress?: Extract<
      MattermostConversationIngress,
      { readonly action: "wake" }
    >,
  ): Promise<void> {
    const route = await this.#runRouter.route(instruction, this.#aliases);
    await this.#startFromPost(
      post,
      route.repoAlias,
      route.title,
      route.instruction,
      "agent_request",
      conversation,
      conversationIngress,
    );
  }

  async #startFromPost(
    post: MattermostPost,
    repositoryAlias: string,
    title: string,
    instruction: string,
    mode: MattermostRunMode,
    conversation?: FrozenConversationContext,
    conversationIngress?: Extract<
      MattermostConversationIngress,
      { readonly action: "wake" }
    >,
  ): Promise<void> {
    if ((conversation === undefined) !== (conversationIngress === undefined)) {
      throw new Error(
        "Frozen Conversation Context and its exact durable offer must be bound together",
      );
    }
    const receipt = await this.#runs.start({
      postId: post.id,
      proposalId: `mm-${post.id}`,
      repoAlias: repositoryAlias,
      title,
      instruction,
      mode,
      ...(conversation === undefined ? {} : { conversation }),
    });
    const binding = this.#bindReceipt(
      post,
      receipt,
      repositoryAlias,
      `mm-${post.id}`,
      conversation,
      conversationIngress,
    );
    if (TERMINAL_BINDING_STATES.has(binding.state)) {
      if (conversation !== undefined) {
        if (this.#conversation?.renewRetention === undefined) {
          throw new Error("Conversation retention renewal is unavailable");
        }
        this.#conversation.renewRetention(conversation);
        if (binding.state === "candidate_ready") {
          await this.#verifyConversationOrFence(binding);
        }
      }
      this.#enqueueStatusUpdate(binding, receipt.status);
    }
    this.#reply(
      post,
      [
        `${receipt.duplicate ? "已找到" : "已排队"} Run \`${receipt.runId}\`。`,
        `Repository: \`${repositoryAlias}\``,
        `使用 \`@${this.#config.username} status ${receipt.runId}\` 查询。`,
      ].join("\n"),
      "run",
      undefined,
      conversationIngress,
    );
  }

  /** Compatibility path for signed Draft cards created by older deployments. */
  async #startDraft(draft: MattermostRunDraft) {
    const receipt = await this.#runs.start({
      postId: draft.draftId,
      proposalId: `mm-${draft.sourcePostId}`,
      repoAlias: draft.repositoryAlias,
      title: draft.title,
      instruction: draft.instruction,
      mode: "implementation",
    });
    this.#store.attachDraftRun(draft.draftId, receipt.runId);
    const output = receipt.status.candidate ?? receipt.status.response;
    this.#store.bindRun({
      runId: receipt.runId,
      idempotencyKey: `draft:${draft.draftId}`,
      sourcePostId: draft.sourcePostId,
      requesterUserId: draft.requesterUserId,
      channelId: draft.channelId,
      rootPostId: draft.rootPostId,
      repositoryAlias: draft.repositoryAlias,
      proposalId: `mm-${draft.sourcePostId}`,
      mode: receipt.status.mode,
      state: phaseToBindingState(receipt.status.phase),
      ...(output === undefined
        ? {}
        : {
            outputId: output.outputId,
            outputDigest: output.resultDigest,
          }),
      ...(receipt.status.response === undefined
        ? {}
        : { response: receipt.status.response.text }),
      ...(receipt.status.error === undefined
        ? {}
        : { error: receipt.status.error }),
    });
    return receipt;
  }

  #bindReceipt(
    post: MattermostPost,
    receipt: StartMattermostRunReceipt,
    repositoryAlias: string,
    proposalId: string,
    conversation?: FrozenConversationContext,
    conversationIngress?: Extract<
      MattermostConversationIngress,
      { readonly action: "wake" }
    >,
  ): MattermostRunBinding {
    const output = receipt.status.candidate ?? receipt.status.response;
    const conversationConsumedThroughSequence =
      conversationIngress?.commitThroughSequence ??
      conversationIngress?.receipt.event.sequence;
    if (
      conversation !== undefined &&
      conversationConsumedThroughSequence === undefined
    ) {
      throw new Error("Frozen Conversation Context is missing its durable offer");
    }
    return this.#store.bindRun({
      runId: receipt.runId,
      idempotencyKey: `post:${post.id}`,
      sourcePostId: post.id,
      requesterUserId: post.user_id,
      channelId: post.channel_id,
      rootPostId: rootPostId(post),
      repositoryAlias,
      proposalId,
      mode: receipt.status.mode,
      ...(conversation === undefined
        ? {}
        : {
            agentId: conversation.agentId,
            conversationDigest: conversation.artifact.digest,
            conversationCutoff: conversation.cutoff,
            conversationPolicyVersion: conversation.policyVersion,
            conversationConsumedThroughSequence:
              conversationConsumedThroughSequence!,
          }),
      state: phaseToBindingState(receipt.status.phase),
      ...(output === undefined
        ? {}
        : {
            outputId: output.outputId,
            outputDigest: output.resultDigest,
          }),
      ...(receipt.status.response === undefined
        ? {}
        : { response: receipt.status.response.text }),
      ...(receipt.status.error === undefined
        ? {}
        : { error: receipt.status.error }),
    });
  }

  #visibleBinding(runId: string, channelId: string): MattermostRunBinding {
    const binding = this.#store.binding(runId);
    if (binding.channelId !== channelId) {
      throw new Error("Run is not bound to this Mattermost channel");
    }
    return binding;
  }

  #reply(
    post: MattermostPost,
    message: string,
    kind: string,
    props?: Readonly<Record<string, unknown>>,
    cursorIngress?: Extract<
      MattermostConversationIngress,
      { readonly action: "wake" }
    >,
  ): void {
    this.#store.enqueueOutbox({
      idempotencyKey: `reply:${post.id}:${kind}`,
      channelId: post.channel_id,
      rootPostId: rootPostId(post),
      message,
      ...(props === undefined ? {} : { props }),
      ...(cursorIngress === undefined
        ? {}
        : {
            cursorCommit: {
              consumerId: cursorIngress.consumerId,
              provider: cursorIngress.receipt.event.provider,
              channelId: cursorIngress.post.channel_id,
              sequence: cursorIngress.commitThroughSequence ??
                cursorIngress.receipt.event.sequence,
            },
          }),
    });
  }

  #enqueueStatusUpdate(
    binding: MattermostRunBinding,
    status: MattermostRunStatus,
  ): void {
    this.#store.enqueueOutbox({
      idempotencyKey: `run-status:${binding.runId}:${binding.state}`,
      channelId: binding.channelId,
      rootPostId: binding.rootPostId,
      message: statusMessage(status),
    });
  }

  #isAuthorized(userId: string, channelId: string): boolean {
    return this.#allowedUsers.has(userId) &&
      (this.#allowedChannels.size === 0 || this.#allowedChannels.has(channelId));
  }

  #actionSignature(
    draftId: string,
    userId: string,
    channelId: string,
    action: "confirm" | "reject",
  ): string {
    return createHmac("sha256", this.#config.actionSecret)
      .update(`${draftId}\0${userId}\0${channelId}\0${action}`)
      .digest("hex");
  }

  #validActionSignature(
    draftId: string,
    userId: string,
    channelId: string,
    action: "confirm" | "reject",
    signature: string,
  ): boolean {
    if (!/^[a-f0-9]{64}$/.test(signature)) return false;
    const expected = Buffer.from(
      this.#actionSignature(draftId, userId, channelId, action),
      "hex",
    );
    return timingSafeEqual(expected, Buffer.from(signature, "hex"));
  }
}
