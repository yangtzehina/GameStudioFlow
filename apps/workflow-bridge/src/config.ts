import {
  loadMattermostBotConfig,
  type MattermostBotConfig,
} from "./features/mattermost/config.js";
import {
  loadKandevSliceConfig,
  type Environment,
  type KandevSliceConfig,
} from "./integrations/kandev/config.js";

export type {
  MattermostBotConfig,
  MattermostNaturalLanguageConfig,
  MattermostRepositoryAlias,
} from "./features/mattermost/config.js";
export type {
  Environment,
  KandevSliceConfig,
} from "./integrations/kandev/config.js";
export { loadKandevSliceConfig } from "./integrations/kandev/config.js";

export interface WorkflowBridgeConfig extends KandevSliceConfig {
  readonly host: string;
  readonly port: number;
  readonly mattermostUrl: URL;
  readonly mattermostBot?: MattermostBotConfig;
  readonly mattermostSummary: MattermostSummaryConfig;
}

export interface MattermostSummaryConfig {
  readonly enabled: false;
  readonly status: "disabled_pending_hard_read_only";
  readonly scheduleHour: number;
  readonly timezone: string;
}

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 8787;
const DEFAULT_SUMMARY_SCHEDULE_HOUR = 18;
const DEFAULT_SUMMARY_TIMEZONE = "Asia/Singapore";

function loadMattermostSummaryConfig(
  environment: Environment,
): MattermostSummaryConfig {
  const enabled = environment.MATTERMOST_SUMMARY_ENABLED?.trim().toLowerCase();
  if (enabled !== undefined && enabled !== "" && enabled !== "false" && enabled !== "0") {
    throw new Error(
      "MATTERMOST_SUMMARY_ENABLED cannot be enabled until Kandev provides an attested hard read-only, MCP-free text runtime",
    );
  }
  const rawHour = environment.MATTERMOST_SUMMARY_SCHEDULE_HOUR?.trim();
  const scheduleHour = rawHour === undefined || rawHour === ""
    ? DEFAULT_SUMMARY_SCHEDULE_HOUR
    : Number(rawHour);
  if (!Number.isSafeInteger(scheduleHour) || scheduleHour < 0 || scheduleHour > 23) {
    throw new Error("MATTERMOST_SUMMARY_SCHEDULE_HOUR must be an integer from 0 to 23");
  }
  const timezone = environment.MATTERMOST_SUMMARY_TIMEZONE?.trim() ||
    DEFAULT_SUMMARY_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format(new Date(0));
  } catch {
    throw new Error("MATTERMOST_SUMMARY_TIMEZONE must be a valid IANA timezone");
  }
  return {
    enabled: false,
    status: "disabled_pending_hard_read_only",
    scheduleHour,
    timezone,
  };
}

function parseHttpUrl(environment: Environment, name: string): URL {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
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

function parsePort(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return port;
}

export function loadConfig(
  environment: Environment = process.env,
): WorkflowBridgeConfig {
  const kandev = loadKandevSliceConfig(environment);
  const mattermostBot = loadMattermostBotConfig(
    environment,
    kandev.agentWorkspaceRoot,
  );
  return {
    ...kandev,
    host: environment.HOST?.trim() || DEFAULT_HOST,
    port: parsePort(environment.PORT),
    mattermostUrl: parseHttpUrl(environment, "MATTERMOST_URL"),
    mattermostSummary: loadMattermostSummaryConfig(environment),
    ...(mattermostBot === undefined ? {} : { mattermostBot }),
  };
}
