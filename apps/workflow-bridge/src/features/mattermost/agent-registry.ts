import type { MattermostUser } from "./client.js";

/**
 * Public identity and visibility policy for one independently authenticated
 * Mattermost Bot. Credentials intentionally are not part of this descriptor.
 */
export interface MattermostAgentDescriptor {
  readonly agentId: string;
  readonly username: string;
  readonly botUserId?: string;
  readonly allowedChannelIds?: readonly string[];
  readonly consumerId?: string;
  readonly enabled?: boolean;
}

export interface RegisteredMattermostAgentDescriptor
  extends MattermostAgentDescriptor {
  readonly allowedChannelIds: readonly string[];
  readonly consumerId: string;
  readonly enabled: boolean;
}

type UnsafeDescriptor = MattermostAgentDescriptor &
  Readonly<Record<string, unknown>>;

function requireIdentifier(value: string, name: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new Error(`${name} must not be empty`);
  if (normalized.length > 256) {
    throw new Error(`${name} exceeds 256 characters`);
  }
  return normalized;
}

function normalizeUsername(username: string): string {
  return requireIdentifier(username.replace(/^@/, ""), "Mattermost username")
    .toLowerCase();
}

function normalizeDescriptor(
  input: MattermostAgentDescriptor,
): RegisteredMattermostAgentDescriptor {
  const unsafe = input as UnsafeDescriptor;
  if (
    Object.hasOwn(unsafe, "token") ||
    Object.hasOwn(unsafe, "accessToken") ||
    Object.hasOwn(unsafe, "access_token")
  ) {
    throw new Error("Mattermost AgentRegistry must not receive or retain a token");
  }

  const agentId = requireIdentifier(input.agentId, "Mattermost agentId");
  const username = normalizeUsername(input.username);
  const botUserId = input.botUserId === undefined
    ? undefined
    : requireIdentifier(input.botUserId, "Mattermost botUserId");
  const consumerId = input.consumerId === undefined
    ? `mattermost:${agentId}`
    : requireIdentifier(input.consumerId, "Mattermost consumerId");
  const allowedChannelIds = [...new Set(
    (input.allowedChannelIds ?? []).map((channelId) =>
      requireIdentifier(channelId, "Mattermost allowed channel ID")
    ),
  )].sort();

  return Object.freeze({
    agentId,
    username,
    ...(botUserId === undefined ? {} : { botUserId }),
    allowedChannelIds: Object.freeze(allowedChannelIds),
    consumerId,
    enabled: input.enabled ?? true,
  });
}

/**
 * Credential-free registry for routing events to independently configured
 * Mattermost Bots. Token ownership stays in each MattermostClient instance.
 */
export class AgentRegistry {
  readonly #byAgentId = new Map<
    string,
    RegisteredMattermostAgentDescriptor
  >();

  constructor(descriptors: readonly MattermostAgentDescriptor[] = []) {
    for (const descriptor of descriptors) this.register(descriptor);
  }

  register(
    descriptor: MattermostAgentDescriptor,
  ): RegisteredMattermostAgentDescriptor {
    const normalized = normalizeDescriptor(descriptor);
    if (this.#byAgentId.has(normalized.agentId)) {
      throw new Error(
        `Mattermost agent ${normalized.agentId} is already registered`,
      );
    }
    this.#assertUniqueIdentity(normalized);
    this.#byAgentId.set(normalized.agentId, normalized);
    return normalized;
  }

  /** Bind the authenticated Bot ID after `/users/me` without retaining token. */
  bindBotUser(
    agentId: string,
    user: MattermostUser,
  ): RegisteredMattermostAgentDescriptor {
    const current = this.require(agentId);
    if (normalizeUsername(user.username) !== current.username) {
      throw new Error(
        `Mattermost token user ${user.username} does not match registered Bot ${current.username}`,
      );
    }
    const next = normalizeDescriptor({
      ...current,
      botUserId: user.id,
    });
    this.#assertUniqueIdentity(next, current.agentId);
    this.#byAgentId.set(current.agentId, next);
    return next;
  }

  descriptor(
    agentId: string,
  ): RegisteredMattermostAgentDescriptor | undefined {
    return this.#byAgentId.get(agentId);
  }

  require(agentId: string): RegisteredMattermostAgentDescriptor {
    const descriptor = this.descriptor(agentId);
    if (descriptor === undefined) {
      throw new Error(`Mattermost agent ${agentId} is not registered`);
    }
    return descriptor;
  }

  byUsername(
    username: string,
  ): RegisteredMattermostAgentDescriptor | undefined {
    const normalized = normalizeUsername(username);
    return this.list().find((descriptor) =>
      descriptor.username === normalized
    );
  }

  byBotUserId(
    botUserId: string,
  ): RegisteredMattermostAgentDescriptor | undefined {
    return this.list().find((descriptor) =>
      descriptor.botUserId === botUserId
    );
  }

  list(): readonly RegisteredMattermostAgentDescriptor[] {
    return [...this.#byAgentId.values()].sort((left, right) =>
      left.agentId.localeCompare(right.agentId)
    );
  }

  isAllowedChannel(agentId: string, channelId: string): boolean {
    const descriptor = this.require(agentId);
    return descriptor.enabled &&
      descriptor.allowedChannelIds.includes(channelId);
  }

  #assertUniqueIdentity(
    candidate: RegisteredMattermostAgentDescriptor,
    exceptAgentId?: string,
  ): void {
    for (const existing of this.#byAgentId.values()) {
      if (existing.agentId === exceptAgentId) continue;
      if (existing.username === candidate.username) {
        throw new Error(
          `Mattermost Bot username ${candidate.username} is already registered`,
        );
      }
      if (
        candidate.botUserId !== undefined &&
        existing.botUserId === candidate.botUserId
      ) {
        throw new Error(
          `Mattermost Bot user ${candidate.botUserId} is already registered`,
        );
      }
      if (existing.consumerId === candidate.consumerId) {
        throw new Error(
          `Mattermost consumer ${candidate.consumerId} is already registered`,
        );
      }
    }
  }
}
