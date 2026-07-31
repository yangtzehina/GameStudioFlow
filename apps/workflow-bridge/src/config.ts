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
}

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 8787;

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
    ...(mattermostBot === undefined ? {} : { mattermostBot }),
  };
}
