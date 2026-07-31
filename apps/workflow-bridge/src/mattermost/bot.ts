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
} from "../application/mattermost-run-service.js";
import type { MattermostBotConfig } from "../config.js";
import {
  parseMattermostCommand,
  type MattermostCommandParseResult,
} from "./command-parser.js";
import {
  type MattermostBotClient,
  type MattermostPost,
  type MattermostPostedEvent,
} from "./client.js";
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
    `- 自然语言：\`@${botUsername} <问题或需求>\`（Codex 判断直接回答或产出代码）`,
    `允许的仓库别名：${aliases.map((alias) => `\`${alias}\``).join(", ")}`,
    "显式 `run` 始终按代码实现执行；自然 mention 由 Codex 在同一 Run 内判断结果类型。",
    "没有可信 CI Evidence 时，Promotion 会保持 HOLD。",
  ].join("\n");
}

export class MattermostKandevBot {
  readonly #config: MattermostBotConfig;
  readonly #client: MattermostBotClient;
  readonly #store: MattermostIntegrationStore;
  readonly #runs: MattermostRunApplication;
  readonly #runRouter: NaturalLanguageRunRouter;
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
  readonly #inbound = new Set<Promise<unknown>>();

  constructor(
    config: MattermostBotConfig,
    client: MattermostBotClient,
    store: MattermostIntegrationStore,
    runs: MattermostRunApplication,
    runRouter: NaturalLanguageRunRouter,
  ) {
    this.#config = config;
    this.#client = client;
    this.#store = store;
    this.#runs = runs;
    this.#runRouter = runRouter;
    this.#allowedUsers = new Set(config.allowedUserIds);
    this.#allowedChannels = new Set(config.allowedChannelIds);
    this.#aliases = config.repositories.map((repository) => repository.alias);
  }

  async start(): Promise<void> {
    const user = await this.#client.start((event) =>
      this.#trackInbound(async () => {
        await this.#onPosted(event);
      })
    );
    if (user.username.toLowerCase() !== this.#config.username.toLowerCase()) {
      this.#client.close();
      throw new Error(
        `MATTERMOST_BOT_USERNAME ${this.#config.username} does not match token user ${user.username}`,
      );
    }
    this.#botUserId = user.id;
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
  }

  close(): void {
    this.#closing = true;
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
      for (const item of this.#store.pendingOutbox()) {
        try {
          const posted = await this.#client.createPost({
            channelId: item.channelId,
            rootId: item.rootPostId,
            message: item.message,
            ...(item.props === undefined ? {} : { props: item.props }),
          });
          this.#store.markOutboxDelivered(item.id, posted.id);
        } catch (error) {
          this.#store.markOutboxFailed(
            item.id,
            error instanceof Error ? error.message : String(error),
          );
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
          if (changed || TERMINAL_BINDING_STATES.has(next)) {
            this.#enqueueStatusUpdate(updated, status);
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
          let complete = true;
          for (const post of sweep.posts) {
            if (!(await this.#onPosted({ event: "posted", post }))) {
              complete = false;
            }
          }
          if (complete && sweep.complete) {
            this.#store.advanceChannelCursor(channelId, sweepStartedAt);
          } else if (!sweep.complete) {
            console.warn(JSON.stringify({
              channel_id: channelId,
              event: "mattermost_backfill_incomplete",
              message:
                "Mattermost since response reached its fixed limit; cursor was not advanced",
            }));
          }
        } catch (error) {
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

  async #onPosted(event: MattermostPostedEvent): Promise<boolean> {
    const post = event.post;
    if (post.user_id === this.#botUserId) return true;
    const parsed = parseMattermostCommand(post.message, this.#config.username);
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

    try {
      if (!this.#isAuthorized(post.user_id, post.channel_id)) {
        this.#reply(post, `你没有使用 @${this.#config.username} 的权限。`, "denied");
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

  async #dispatch(
    post: MattermostPost,
    command: Exclude<MattermostCommandParseResult, { readonly kind: "ignored" }>,
  ): Promise<void> {
    switch (command.kind) {
      case "help":
        this.#reply(post, helpMessage(this.#config.username, this.#aliases), "help");
        return;
      case "invalid":
        this.#reply(
          post,
          `命令无效（\`${command.code}\`）：${command.message}\n\n${helpMessage(this.#config.username, this.#aliases)}`,
          "invalid",
        );
        return;
      case "run":
        await this.#startDirect(post, command.repoAlias, command.instruction);
        return;
      case "run_natural_language":
        await this.#startNaturalLanguage(post, command.instruction);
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
        const decision = await this.#runs.promote({
          runId: binding.runId,
          idempotencyKey: `mattermost:${post.id}:promote:${binding.runId}`,
        });
        this.#reply(post, promotionMessage(decision), "promote");
      }
    }
  }

  async #startDirect(
    post: MattermostPost,
    repositoryAlias: string,
    instruction: string,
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
    );
  }

  async #startNaturalLanguage(
    post: MattermostPost,
    instruction: string,
  ): Promise<void> {
    const route = await this.#runRouter.route(instruction, this.#aliases);
    await this.#startFromPost(
      post,
      route.repoAlias,
      route.title,
      route.instruction,
      "agent_request",
    );
  }

  async #startFromPost(
    post: MattermostPost,
    repositoryAlias: string,
    title: string,
    instruction: string,
    mode: MattermostRunMode,
  ): Promise<void> {
    const receipt = await this.#runs.start({
      postId: post.id,
      proposalId: `mm-${post.id}`,
      repoAlias: repositoryAlias,
      title,
      instruction,
      mode,
    });
    const binding = this.#bindReceipt(
      post,
      receipt,
      repositoryAlias,
      `mm-${post.id}`,
    );
    if (TERMINAL_BINDING_STATES.has(binding.state)) {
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
  ): MattermostRunBinding {
    const output = receipt.status.candidate ?? receipt.status.response;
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
  ): void {
    this.#store.enqueueOutbox({
      idempotencyKey: `reply:${post.id}:${kind}`,
      channelId: post.channel_id,
      rootPostId: rootPostId(post),
      message,
      ...(props === undefined ? {} : { props }),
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
