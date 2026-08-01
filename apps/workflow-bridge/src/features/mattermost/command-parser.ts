const REPOSITORY_ALIAS_MAX_LENGTH = 64;
const RUN_ID_MAX_LENGTH = 128;

const SAFE_IDENTIFIER_CHARACTER = /^[A-Za-z0-9._-]+$/;

export type MattermostRunCommand = Readonly<{
  kind: "run";
  repoAlias: string;
  instruction: string;
}>;

export type MattermostRunIdCommand = Readonly<{
  kind: "status" | "cancel" | "candidate" | "approve" | "promote";
  runId: string;
}>;

export type MattermostHelpCommand = Readonly<{
  kind: "help";
}>;

export type MattermostStopThreadCommand = Readonly<{
  kind: "stop_thread";
}>;

/** Unrecognized addressed text is routed before it becomes a coding run. */
export type MattermostNaturalLanguageRun = Readonly<{
  kind: "run_natural_language";
  instruction: string;
}>;

export type MattermostCommandParseErrorCode =
  | "invalid_bot_username"
  | "missing_repo_alias"
  | "invalid_repo_alias"
  | "missing_instruction"
  | "missing_run_id"
  | "invalid_run_id"
  | "unexpected_arguments";

export type MattermostInvalidCommand = Readonly<{
  kind: "invalid";
  code: MattermostCommandParseErrorCode;
  message: string;
}>;

export type MattermostIgnoredMessage = Readonly<{
  kind: "ignored";
  reason: "not_addressed_to_bot";
}>;

export type MattermostCommandParseResult =
  | MattermostRunCommand
  | MattermostRunIdCommand
  | MattermostHelpCommand
  | MattermostStopThreadCommand
  | MattermostNaturalLanguageRun
  | MattermostInvalidCommand
  | MattermostIgnoredMessage;

type TokenAndRest = Readonly<{
  token: string;
  rest: string;
}>;

function invalid(
  code: MattermostCommandParseErrorCode,
  message: string,
): MattermostInvalidCommand {
  return { kind: "invalid", code, message };
}

function withoutLeadingWhitespace(value: string): string {
  return value.replace(/^\s+/, "");
}

function takeToken(value: string): TokenAndRest | undefined {
  const input = withoutLeadingWhitespace(value);
  if (input === "") {
    return undefined;
  }

  const tokenEnd = input.search(/\s/);
  if (tokenEnd === -1) {
    return { token: input, rest: "" };
  }

  return {
    token: input.slice(0, tokenEnd),
    rest: input.slice(tokenEnd),
  };
}

function isSafeIdentifier(
  value: string,
  maximumLength: number,
): boolean {
  return (
    value.length >= 1 &&
    value.length <= maximumLength &&
    SAFE_IDENTIFIER_CHARACTER.test(value) &&
    /^[A-Za-z0-9]/.test(value) &&
    /[A-Za-z0-9]$/.test(value) &&
    !value.includes("..")
  );
}

/** A repository alias is an opaque name, never a path. */
export function isSafeRepositoryAlias(value: string): boolean {
  return isSafeIdentifier(value, REPOSITORY_ALIAS_MAX_LENGTH);
}

/** A run ID is an opaque lookup key, never a path or command fragment. */
export function isSafeRunId(value: string): boolean {
  return isSafeIdentifier(value, RUN_ID_MAX_LENGTH);
}

function normalizedBotUsername(value: string): string | undefined {
  const trimmed = value.trim();
  const username = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (!isSafeIdentifier(username, REPOSITORY_ALIAS_MAX_LENGTH)) {
    return undefined;
  }
  return username;
}

function exactMentionRange(
  message: string,
  botUsername: string,
): Readonly<{ start: number; end: number }> | undefined {
  const lower = message.toLowerCase();
  const mention = `@${botUsername.toLowerCase()}`;
  let offset = 0;
  while (offset < message.length) {
    const start = lower.indexOf(mention, offset);
    if (start === -1) return undefined;
    const before = start === 0 ? undefined : message[start - 1];
    const after = message[start + mention.length];
    const safeBoundary = (value: string | undefined): boolean =>
      value === undefined || !/[A-Za-z0-9._-]/.test(value);
    if (safeBoundary(before) && safeBoundary(after)) {
      return { start, end: start + mention.length };
    }
    offset = start + mention.length;
  }
  return undefined;
}

/** True only for a complete, case-insensitive Mattermost username mention. */
export function hasExactMattermostMention(
  message: string,
  botUsername: string,
): boolean {
  const username = normalizedBotUsername(botUsername);
  return username !== undefined && exactMentionRange(message, username) !== undefined;
}

function bodyAfterMention(
  message: string,
  botUsername: string,
): string | undefined {
  const range = exactMentionRange(message, botUsername);
  if (range === undefined) return undefined;

  const prefix = message.slice(0, range.start);
  let suffix = message.slice(range.end);
  if (suffix.startsWith(":") || suffix.startsWith(",")) {
    suffix = suffix.slice(1);
  }

  if (prefix.trim() === "") {
    return withoutLeadingWhitespace(suffix);
  }
  return `${prefix}${suffix}`.trimStart();
}

function parseRunCommand(rest: string): MattermostCommandParseResult {
  const alias = takeToken(rest);
  if (alias === undefined) {
    return invalid(
      "missing_repo_alias",
      "run requires a repository alias and an instruction",
    );
  }
  if (!isSafeRepositoryAlias(alias.token)) {
    return invalid(
      "invalid_repo_alias",
      "repository alias must be 1-64 safe identifier characters and not a path",
    );
  }

  const instruction = withoutLeadingWhitespace(alias.rest);
  if (instruction.trim() === "") {
    return invalid(
      "missing_instruction",
      "run requires a non-empty instruction",
    );
  }

  return {
    kind: "run",
    repoAlias: alias.token,
    // Preserve the complete remainder, including line breaks, repeated spaces,
    // punctuation, Unicode, and trailing whitespace.
    instruction,
  };
}

function parseRunIdCommand(
  kind: MattermostRunIdCommand["kind"],
  rest: string,
): MattermostCommandParseResult {
  const run = takeToken(rest);
  if (run === undefined) {
    return invalid("missing_run_id", `${kind} requires a run ID`);
  }
  if (!isSafeRunId(run.token)) {
    return invalid(
      "invalid_run_id",
      "run ID must be 1-128 safe identifier characters and not a path",
    );
  }
  if (run.rest.trim() !== "") {
    return invalid(
      "unexpected_arguments",
      `${kind} accepts exactly one run ID`,
    );
  }

  return { kind, runId: run.token };
}

/**
 * Parses a Mattermost post addressed to a bot.
 *
 * Exact commands immediately following a bot mention are parsed
 * deterministically. A mention may occur anywhere; surrounding prose becomes a
 * natural-language run request whose repository is selected by the caller's
 * allowlisted router.
 */
export function parseMattermostCommand(
  message: string,
  botUsername: string,
): MattermostCommandParseResult {
  const username = normalizedBotUsername(botUsername);
  if (username === undefined) {
    return invalid(
      "invalid_bot_username",
      "bot username must be a safe Mattermost username",
    );
  }

  const body = bodyAfterMention(message, username);
  if (body === undefined) {
    return { kind: "ignored", reason: "not_addressed_to_bot" };
  }
  if (body.trim() === "") {
    return { kind: "help" };
  }

  const head = takeToken(body);
  if (head === undefined) {
    return { kind: "help" };
  }

  const command = head.token.toLowerCase();
  switch (command) {
    case "help":
      if (head.rest.trim() !== "") {
        return invalid(
          "unexpected_arguments",
          "help does not accept arguments",
        );
      }
      return { kind: "help" };
    case "stop":
      if (head.rest.trim() !== "") {
        return invalid(
          "unexpected_arguments",
          "stop does not accept arguments",
        );
      }
      return { kind: "stop_thread" };
    case "run":
      return parseRunCommand(head.rest);
    case "status":
    case "cancel":
    case "candidate":
    case "approve":
    case "promote":
      return parseRunIdCommand(command, head.rest);
    default:
      return {
        kind: "run_natural_language",
        instruction: body,
      };
  }
}
