import { realpathSync, statSync } from "node:fs";
import path from "node:path";

export type MattermostEnvironment = Readonly<
  Record<string, string | undefined>
>;

export interface MattermostRepositoryAlias {
  readonly alias: string;
  readonly path: string;
}

export interface MattermostNaturalLanguageConfig {
  /** Direct OpenAI-compatible chat-completions endpoint. */
  readonly url: URL;
  readonly model: string;
  readonly apiKey?: string;
}

export interface MattermostBotConfig {
  readonly agentId: "coding";
  readonly token: string;
  readonly username: string;
  readonly actionUrl: URL;
  readonly actionSecret: string;
  readonly allowedUserIds: readonly string[];
  readonly allowedChannelIds: readonly string[];
  readonly repositories: readonly MattermostRepositoryAlias[];
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowStepId: string;
  readonly executorId: string;
  readonly executorProfileId: string;
  readonly runTimeoutMs: number;
  readonly maxConcurrentRuns: number;
  readonly initialBackfillDays: number;
  readonly initialBackfillMaxPosts: number;
  readonly participationLeaseMs: number;
  readonly naturalLanguage?: MattermostNaturalLanguageConfig;
}

const DEFAULT_MATTERMOST_BOT_USERNAME = "gamestudioflow-agent";
const DEFAULT_MATTERMOST_RUN_TIMEOUT_MS = 900_000;
const DEFAULT_MATTERMOST_MAX_CONCURRENT_RUNS = 1;
const DEFAULT_INITIAL_BACKFILL_DAYS = 30;
const DEFAULT_INITIAL_BACKFILL_MAX_POSTS = 10_000;
const DEFAULT_PARTICIPATION_LEASE_MS = 24 * 60 * 60 * 1_000;
const SAFE_ALIAS = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;
const SAFE_MATTERMOST_ID = /^[a-z0-9]{26}$/;

function requireEnvironmentValue(
  environment: MattermostEnvironment,
  name: string,
): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function parsePositiveInteger(
  value: string | undefined,
  name: string,
  fallback: number,
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function parseHttpUrl(
  environment: MattermostEnvironment,
  name: string,
): URL {
  const value = requireEnvironmentValue(environment, name);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute HTTP(S) URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${name} must use http or https`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(`${name} must not contain credentials`);
  }
  return url;
}

function parseCommaSeparatedIds(
  environment: MattermostEnvironment,
  name: string,
  required: boolean,
): readonly string[] {
  const raw = environment[name]?.trim() ?? "";
  if (raw === "") {
    if (required) {
      throw new Error(
        `${name} is required when Mattermost bot integration is enabled`,
      );
    }
    return [];
  }
  const values = raw.split(",").map((value) => value.trim());
  if (
    values.some((value) => !SAFE_MATTERMOST_ID.test(value)) ||
    new Set(values).size !== values.length
  ) {
    throw new Error(
      `${name} must contain unique comma-separated Mattermost IDs`,
    );
  }
  return values;
}

function parseRepositoryAliases(
  environment: MattermostEnvironment,
  agentWorkspaceRoot: string,
): readonly MattermostRepositoryAlias[] {
  const raw = requireEnvironmentValue(
    environment,
    "MATTERMOST_REPOSITORIES_JSON",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MATTERMOST_REPOSITORIES_JSON must be a JSON object");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("MATTERMOST_REPOSITORIES_JSON must be a JSON object");
  }

  const repositories = Object.entries(parsed).map(([alias, value]) => {
    if (!SAFE_ALIAS.test(alias) || alias.includes("..")) {
      throw new Error(
        `MATTERMOST_REPOSITORIES_JSON contains an unsafe alias: ${alias}`,
      );
    }
    if (typeof value !== "string" || !path.isAbsolute(value)) {
      throw new Error(
        `Mattermost repository alias ${alias} must map to an absolute path`,
      );
    }
    let canonical: string;
    try {
      canonical = realpathSync.native(value);
      if (!statSync(canonical).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new Error(
        `Mattermost repository alias ${alias} must reference an existing directory`,
      );
    }
    const relative = path.relative(agentWorkspaceRoot, canonical);
    if (
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(
        `Mattermost repository alias ${alias} must be below AGENT_WORKSPACE_ROOT`,
      );
    }
    return { alias, path: canonical };
  });
  if (repositories.length === 0) {
    throw new Error(
      "MATTERMOST_REPOSITORIES_JSON must contain at least one repository alias",
    );
  }
  return repositories;
}

function parseNaturalLanguageConfig(
  environment: MattermostEnvironment,
): MattermostNaturalLanguageConfig | undefined {
  const rawUrl = environment.MATTERMOST_NLU_URL?.trim();
  const model = environment.MATTERMOST_NLU_MODEL?.trim();
  const apiKey = environment.MATTERMOST_NLU_API_KEY?.trim();
  if (!rawUrl && !model && !apiKey) return undefined;
  if (!rawUrl || !model) {
    throw new Error(
      "MATTERMOST_NLU_URL and MATTERMOST_NLU_MODEL must be configured together",
    );
  }
  const url = parseHttpUrl(environment, "MATTERMOST_NLU_URL");
  return {
    url,
    model,
    ...(apiKey ? { apiKey } : {}),
  };
}

export function loadMattermostBotConfig(
  environment: MattermostEnvironment,
  agentWorkspaceRoot: string,
): MattermostBotConfig | undefined {
  const token = environment.MATTERMOST_BOT_TOKEN?.trim();
  if (!token) return undefined;
  const username = environment.MATTERMOST_BOT_USERNAME?.trim() ||
    DEFAULT_MATTERMOST_BOT_USERNAME;
  if (!SAFE_ALIAS.test(username) || username.includes("..")) {
    throw new Error(
      "MATTERMOST_BOT_USERNAME must be a safe Mattermost username",
    );
  }
  const naturalLanguage = parseNaturalLanguageConfig(environment);
  return {
    agentId: "coding",
    token,
    username,
    actionUrl: parseHttpUrl(environment, "MATTERMOST_ACTION_URL"),
    actionSecret: (() => {
      const value = requireEnvironmentValue(
        environment,
        "MATTERMOST_ACTION_SECRET",
      );
      if (value.length < 32) {
        throw new Error(
          "MATTERMOST_ACTION_SECRET must contain at least 32 characters",
        );
      }
      return value;
    })(),
    allowedUserIds: parseCommaSeparatedIds(
      environment,
      "MATTERMOST_ALLOWED_USER_IDS",
      true,
    ),
    allowedChannelIds: parseCommaSeparatedIds(
      environment,
      "MATTERMOST_ALLOWED_CHANNEL_IDS",
      true,
    ),
    repositories: parseRepositoryAliases(environment, agentWorkspaceRoot),
    workspaceId: requireEnvironmentValue(environment, "KANDEV_WORKSPACE_ID"),
    workflowId: requireEnvironmentValue(environment, "KANDEV_WORKFLOW_ID"),
    workflowStepId: requireEnvironmentValue(
      environment,
      "KANDEV_WORKFLOW_STEP_ID",
    ),
    executorId: requireEnvironmentValue(environment, "KANDEV_EXECUTOR_ID"),
    executorProfileId: requireEnvironmentValue(
      environment,
      "KANDEV_EXECUTOR_PROFILE_ID",
    ),
    runTimeoutMs: parsePositiveInteger(
      environment.MATTERMOST_RUN_TIMEOUT_MS,
      "MATTERMOST_RUN_TIMEOUT_MS",
      DEFAULT_MATTERMOST_RUN_TIMEOUT_MS,
    ),
    maxConcurrentRuns: parsePositiveInteger(
      environment.MATTERMOST_MAX_CONCURRENT_RUNS,
      "MATTERMOST_MAX_CONCURRENT_RUNS",
      DEFAULT_MATTERMOST_MAX_CONCURRENT_RUNS,
    ),
    initialBackfillDays: parsePositiveInteger(
      environment.MATTERMOST_INITIAL_BACKFILL_DAYS,
      "MATTERMOST_INITIAL_BACKFILL_DAYS",
      DEFAULT_INITIAL_BACKFILL_DAYS,
    ),
    initialBackfillMaxPosts: parsePositiveInteger(
      environment.MATTERMOST_INITIAL_BACKFILL_MAX_POSTS,
      "MATTERMOST_INITIAL_BACKFILL_MAX_POSTS",
      DEFAULT_INITIAL_BACKFILL_MAX_POSTS,
    ),
    participationLeaseMs: parsePositiveInteger(
      environment.MATTERMOST_PARTICIPATION_LEASE_MS,
      "MATTERMOST_PARTICIPATION_LEASE_MS",
      DEFAULT_PARTICIPATION_LEASE_MS,
    ),
    ...(naturalLanguage === undefined ? {} : { naturalLanguage }),
  };
}
