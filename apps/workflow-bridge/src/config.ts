export interface WorkflowBridgeConfig {
  readonly host: string;
  readonly port: number;
  readonly databasePath: string;
  readonly mattermostUrl: URL;
  readonly kandevUrl: URL;
}

export type Environment = Readonly<Record<string, string | undefined>>;

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 8787;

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

  return url;
}

export function loadConfig(
  environment: Environment = process.env,
): WorkflowBridgeConfig {
  return {
    host: environment.HOST?.trim() || DEFAULT_HOST,
    port: parsePort(environment.PORT),
    databasePath: requireValue(environment, "DATABASE_PATH"),
    mattermostUrl: parseHttpUrl(environment, "MATTERMOST_URL"),
    kandevUrl: parseHttpUrl(environment, "KANDEV_URL"),
  };
}
