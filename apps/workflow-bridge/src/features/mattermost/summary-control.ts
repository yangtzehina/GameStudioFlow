import {
  SUMMARY_RUNTIME_DISABLED_STATUS,
} from "../../application/conversations/summary.js";
import {
  AgentRegistry,
  type RegisteredMattermostAgentDescriptor,
} from "./agent-registry.js";

const IDENTIFIER_MAX_LENGTH = 256;
const MATTERMOST_USERNAME_MAX_LENGTH = 64;
const SAFE_USERNAME = /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/;
const SUMMARY_AGENT_ID = "summary";
const SUMMARY_CONSUMER_ID = "mattermost:summary";
const DEFAULT_SUMMARY_USERNAME = "summary";

export const DEFAULT_SUMMARY_DAILY_SCHEDULE = Object.freeze({
  hour: 18,
  minute: 0,
  timezone: "Asia/Singapore",
});

export interface MattermostSummaryDailySchedule {
  readonly hour: number;
  readonly minute: number;
  readonly timezone: string;
}

export interface DisabledMattermostSummaryControlInput {
  readonly username?: string;
  readonly allowedChannelIds?: readonly string[];
  readonly schedule?: Partial<MattermostSummaryDailySchedule>;
}

export interface DisabledMattermostSummaryControlConfig {
  readonly descriptor: RegisteredMattermostAgentDescriptor;
  readonly runtimeStatus: typeof SUMMARY_RUNTIME_DISABLED_STATUS;
  readonly schedule: MattermostSummaryDailySchedule;
}

type UnsafeSummaryControlInput = DisabledMattermostSummaryControlInput &
  Readonly<Record<string, unknown>>;

function rejectCredentialFields(input: UnsafeSummaryControlInput): void {
  for (const field of [
    "token",
    "botToken",
    "accessToken",
    "access_token",
    "authorization",
  ]) {
    if (Object.hasOwn(input, field)) {
      throw new Error(
        "Disabled Summary control must not receive or retain Mattermost credentials",
      );
    }
  }
}

function requireIntegerInRange(
  value: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function requireTimezone(value: string): string {
  const timezone = value.trim();
  if (timezone === "" || timezone.length > IDENTIFIER_MAX_LENGTH) {
    throw new Error("Summary timezone is invalid");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date(0));
  } catch {
    throw new Error("Summary timezone must be a valid IANA timezone");
  }
  return timezone;
}

function normalizeSchedule(
  input: Partial<MattermostSummaryDailySchedule> = {},
): MattermostSummaryDailySchedule {
  return Object.freeze({
    hour: requireIntegerInRange(
      input.hour ?? DEFAULT_SUMMARY_DAILY_SCHEDULE.hour,
      "Summary schedule hour",
      0,
      23,
    ),
    minute: requireIntegerInRange(
      input.minute ?? DEFAULT_SUMMARY_DAILY_SCHEDULE.minute,
      "Summary schedule minute",
      0,
      59,
    ),
    timezone: requireTimezone(
      input.timezone ?? DEFAULT_SUMMARY_DAILY_SCHEDULE.timezone,
    ),
  });
}

/**
 * Builds the credential-free descriptor and schedule for the disabled Summary
 * capability. The descriptor is deliberately disabled and cannot authenticate
 * a Bot or open a transport.
 */
export function createDisabledMattermostSummaryControlConfig(
  input: DisabledMattermostSummaryControlInput = {},
): DisabledMattermostSummaryControlConfig {
  rejectCredentialFields(input as UnsafeSummaryControlInput);
  const descriptor = new AgentRegistry([{
    agentId: SUMMARY_AGENT_ID,
    username: input.username ?? DEFAULT_SUMMARY_USERNAME,
    allowedChannelIds: input.allowedChannelIds ?? [],
    consumerId: SUMMARY_CONSUMER_ID,
    enabled: false,
  }]).require(SUMMARY_AGENT_ID);
  return Object.freeze({
    descriptor,
    runtimeStatus: SUMMARY_RUNTIME_DISABLED_STATUS,
    schedule: normalizeSchedule(input.schedule),
  });
}

export type MattermostSummaryScope =
  | Readonly<{
      kind: "channel";
      channelId: string;
    }>
  | Readonly<{
      kind: "thread";
      channelId: string;
      threadId: string;
    }>;

export interface MattermostSummaryCommandInput {
  readonly message: string;
  readonly botUsername: string;
  readonly channelId: string;
  readonly postId: string;
  /** Mattermost uses an empty root ID for a top-level channel post. */
  readonly rootPostId: string;
}

export type MattermostSummaryCommandParseResult =
  | Readonly<{
      kind: "summarize";
      triggerPostId: string;
      scope: MattermostSummaryScope;
    }>
  | Readonly<{
      kind: "ignored";
      reason: "not_addressed_to_summary_bot";
    }>
  | Readonly<{
      kind: "invalid";
      code:
        | "invalid_bot_username"
        | "missing_command"
        | "unsupported_command"
        | "unexpected_arguments";
      message: string;
    }>;

function normalizedBotUsername(value: string): string | undefined {
  const trimmed = value.trim();
  const username = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (
    username.length === 0 ||
    username.length > MATTERMOST_USERNAME_MAX_LENGTH ||
    !SAFE_USERNAME.test(username)
  ) {
    return undefined;
  }
  return username.toLowerCase();
}

function requireOpaqueId(value: string, name: string): string {
  if (
    value === "" ||
    value !== value.trim() ||
    value.length > IDENTIFIER_MAX_LENGTH ||
    /[\s/\\]/.test(value)
  ) {
    throw new Error(`${name} must be a non-empty opaque identifier`);
  }
  return value;
}

function summaryScope(
  channelId: string,
  rootPostId: string,
): MattermostSummaryScope {
  const channel = requireOpaqueId(channelId, "Summary channelId");
  return rootPostId === ""
    ? Object.freeze({ kind: "channel", channelId: channel })
    : Object.freeze({
        kind: "thread",
        channelId: channel,
        threadId: requireOpaqueId(rootPostId, "Summary rootPostId"),
      });
}

/**
 * Parses only the explicit manual Summary command. A channel-level post selects
 * the channel cursor range; a reply selects only its Mattermost Thread. Natural
 * language, embedded mentions, aliases and additional arguments are rejected or
 * ignored instead of reaching a model.
 */
export function parseMattermostSummaryCommand(
  input: MattermostSummaryCommandInput,
): MattermostSummaryCommandParseResult {
  const username = normalizedBotUsername(input.botUsername);
  if (username === undefined) {
    return {
      kind: "invalid",
      code: "invalid_bot_username",
      message: "Summary Bot username is invalid",
    };
  }

  const leading = input.message.match(/^\s*@([A-Za-z0-9._-]+)/);
  if (leading === null || leading[1]?.toLowerCase() !== username) {
    return { kind: "ignored", reason: "not_addressed_to_summary_bot" };
  }
  const mention = leading[0];
  const afterMention = input.message.slice(mention.length);
  if (afterMention !== "" && !/^\s/.test(afterMention)) {
    return {
      kind: "invalid",
      code: "unsupported_command",
      message: "Summary command must be exactly '@summary summarize'",
    };
  }
  const tokens = afterMention.trim().split(/\s+/).filter((token) => token !== "");
  if (tokens.length === 0) {
    return {
      kind: "invalid",
      code: "missing_command",
      message: "Summary Bot requires the summarize command",
    };
  }
  if (tokens[0]?.toLowerCase() !== "summarize") {
    return {
      kind: "invalid",
      code: "unsupported_command",
      message: "Summary Bot only accepts the summarize command",
    };
  }
  if (tokens.length !== 1) {
    return {
      kind: "invalid",
      code: "unexpected_arguments",
      message: "summarize does not accept arguments",
    };
  }

  return Object.freeze({
    kind: "summarize",
    triggerPostId: requireOpaqueId(input.postId, "Summary postId"),
    scope: summaryScope(input.channelId, input.rootPostId),
  });
}

interface ZonedDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timezone);
  if (cached !== undefined) return cached;
  const created = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    calendar: "iso8601",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  formatterCache.set(timezone, created);
  return created;
}

function zonedParts(instant: Date, timezone: string): ZonedDateParts {
  const values = new Map(
    formatter(timezone).formatToParts(instant).map((part) => [part.type, part.value]),
  );
  const number = (name: keyof ZonedDateParts): number => {
    const value = Number(values.get(name));
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Summary schedule could not resolve ${name}`);
    }
    return value;
  };
  return {
    year: number("year"),
    month: number("month"),
    day: number("day"),
    hour: number("hour"),
    minute: number("minute"),
    second: number("second"),
  };
}

function sameLocalMinute(
  parts: ZonedDateParts,
  expected: Omit<ZonedDateParts, "second">,
): boolean {
  return parts.year === expected.year &&
    parts.month === expected.month &&
    parts.day === expected.day &&
    parts.hour === expected.hour &&
    parts.minute === expected.minute &&
    parts.second === 0;
}

/** Converts one local wall-clock minute to an instant without host-TZ state. */
function localMinuteToInstant(
  local: Omit<ZonedDateParts, "second">,
  timezone: string,
): Date {
  const wallClockMilliseconds = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute,
  );
  let candidate = wallClockMilliseconds;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const represented = zonedParts(new Date(candidate), timezone);
    const representedMilliseconds = Date.UTC(
      represented.year,
      represented.month - 1,
      represented.day,
      represented.hour,
      represented.minute,
      represented.second,
    );
    const next = candidate + wallClockMilliseconds - representedMilliseconds;
    if (next === candidate) break;
    candidate = next;
  }
  const result = new Date(candidate);
  if (!sameLocalMinute(zonedParts(result, timezone), local)) {
    throw new Error(
      "Summary daily schedule resolved to an unavailable or ambiguous local time",
    );
  }
  return result;
}

/** Returns the first scheduled instant strictly later than `after`. */
export function nextMattermostSummaryRunAt(
  after: Date,
  schedule: MattermostSummaryDailySchedule = DEFAULT_SUMMARY_DAILY_SCHEDULE,
): string {
  if (!Number.isFinite(after.getTime())) {
    throw new Error("Summary schedule reference instant is invalid");
  }
  const normalized = normalizeSchedule(schedule);
  const localAfter = zonedParts(after, normalized.timezone);
  let localDate = {
    year: localAfter.year,
    month: localAfter.month,
    day: localAfter.day,
  };
  let candidate = localMinuteToInstant({
    ...localDate,
    hour: normalized.hour,
    minute: normalized.minute,
  }, normalized.timezone);
  if (candidate.getTime() <= after.getTime()) {
    const tomorrow = new Date(Date.UTC(
      localDate.year,
      localDate.month - 1,
      localDate.day + 1,
    ));
    localDate = {
      year: tomorrow.getUTCFullYear(),
      month: tomorrow.getUTCMonth() + 1,
      day: tomorrow.getUTCDate(),
    };
    candidate = localMinuteToInstant({
      ...localDate,
      hour: normalized.hour,
      minute: normalized.minute,
    }, normalized.timezone);
  }
  return candidate.toISOString();
}

export interface DisabledMattermostSummarySchedulerState {
  readonly enabled: false;
  readonly runtimeStatus: typeof SUMMARY_RUNTIME_DISABLED_STATUS;
  readonly nextRunAt: string;
}

export class SummarySchedulerDisabledError extends Error {
  constructor() {
    super(
      "Summary scheduler is disabled until a hard read-only, MCP-free runtime is proven",
    );
    this.name = "SummarySchedulerDisabledError";
  }
}

/**
 * Inspection-only scheduler boundary. It owns no timer, Mattermost client,
 * WebSocket, token or TextAgentRuntimePort and therefore cannot cause I/O.
 */
export class DisabledMattermostSummaryScheduler {
  readonly enabled = false;
  readonly runtimeStatus = SUMMARY_RUNTIME_DISABLED_STATUS;
  readonly #schedule: MattermostSummaryDailySchedule;

  constructor(
    schedule: MattermostSummaryDailySchedule = DEFAULT_SUMMARY_DAILY_SCHEDULE,
  ) {
    this.#schedule = normalizeSchedule(schedule);
  }

  inspect(after: Date): DisabledMattermostSummarySchedulerState {
    return Object.freeze({
      enabled: false,
      runtimeStatus: this.runtimeStatus,
      nextRunAt: nextMattermostSummaryRunAt(after, this.#schedule),
    });
  }

  start(after: Date): DisabledMattermostSummarySchedulerState {
    return this.inspect(after);
  }

  requestRun(): never {
    throw new SummarySchedulerDisabledError();
  }
}
