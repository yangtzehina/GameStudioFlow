import path from "node:path";

export interface WorkflowBridgeConfig {
  readonly host: string;
  readonly port: number;
  readonly databasePath: string;
  readonly artifactDirectory: string;
  readonly mattermostUrl: URL;
  readonly kandevUrl: URL;
  readonly kandevToken?: string;
  readonly kandevAgentProfileId: string;
  readonly kandevRequestTimeoutMs: number;
}

export type Environment = Readonly<Record<string, string | undefined>>;

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 8787;
const DEFAULT_KANDEV_REQUEST_TIMEOUT_MS = 10_000;

function requireValue(environment: Environment, name: string): string {
  const value = environment[name]?.trim();

  if (!value) {
    throw new Error(`${name} is required`);
  }

  return value;
}

function parsePort(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return DEFAULT_PORT;
  }

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  return port;
}

function parsePositiveInteger(
  value: string | undefined,
  name: string,
  fallback: number,
): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function parseHttpUrl(environment: Environment, name: string): URL {
  const value = requireValue(environment, name);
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

export function loadConfig(
  environment: Environment = process.env,
): WorkflowBridgeConfig {
  const databasePath = requireValue(environment, "DATABASE_PATH");
  const kandevToken = environment.KANDEV_TOKEN?.trim();

  return {
    host: environment.HOST?.trim() || DEFAULT_HOST,
    port: parsePort(environment.PORT),
    databasePath,
    artifactDirectory:
      environment.ARTIFACT_DIRECTORY?.trim() ||
      path.join(path.dirname(databasePath), "artifacts"),
    mattermostUrl: parseHttpUrl(environment, "MATTERMOST_URL"),
    kandevUrl: parseHttpUrl(environment, "KANDEV_URL"),
    ...(kandevToken ? { kandevToken } : {}),
    kandevAgentProfileId: requireValue(
      environment,
      "KANDEV_AGENT_PROFILE_ID",
    ),
    kandevRequestTimeoutMs: parsePositiveInteger(
      environment.KANDEV_REQUEST_TIMEOUT_MS,
      "KANDEV_REQUEST_TIMEOUT_MS",
      DEFAULT_KANDEV_REQUEST_TIMEOUT_MS,
    ),
  };
}
