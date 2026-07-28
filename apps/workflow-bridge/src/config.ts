import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { canonicalBridgeControlRoot } from "./isolated-git-view.js";

export interface M1SliceConfig {
  readonly databasePath: string;
  readonly artifactDirectory: string;
  readonly kandevUrl: URL;
  readonly kandevToken?: string;
  readonly kandevAgentProfileId: string;
  readonly kandevRequestTimeoutMs: number;
  readonly agentWorkspaceRoot: string;
  readonly bridgeControlRoot: string;
}

export interface WorkflowBridgeConfig extends M1SliceConfig {
  readonly host: string;
  readonly port: number;
  readonly mattermostUrl: URL;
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

function parseAgentWorkspaceRoot(environment: Environment): string {
  const configured = requireValue(environment, "AGENT_WORKSPACE_ROOT");
  if (!path.isAbsolute(configured)) {
    throw new Error("AGENT_WORKSPACE_ROOT must be an absolute path");
  }

  let canonical: string;
  try {
    canonical = realpathSync.native(configured);
    if (!statSync(canonical).isDirectory()) {
      throw new Error("not a directory");
    }
  } catch {
    throw new Error(
      "AGENT_WORKSPACE_ROOT must reference an existing directory",
    );
  }
  const temporaryDirectory = realpathSync.native(os.tmpdir());
  const temporaryRelative = path.relative(canonical, temporaryDirectory);
  if (
    temporaryRelative === "" ||
    (
      temporaryRelative !== ".." &&
      !temporaryRelative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(temporaryRelative)
    )
  ) {
    throw new Error(
      "AGENT_WORKSPACE_ROOT must not contain the host temporary directory",
    );
  }
  return canonical;
}

export function loadM1SliceConfig(
  environment: Environment = process.env,
): M1SliceConfig {
  const databasePath = requireValue(environment, "DATABASE_PATH");
  const kandevToken = environment.KANDEV_TOKEN?.trim();
  const agentWorkspaceRoot = parseAgentWorkspaceRoot(environment);

  return {
    databasePath,
    artifactDirectory:
      environment.ARTIFACT_DIRECTORY?.trim() ||
      path.join(path.dirname(databasePath), "artifacts"),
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
    agentWorkspaceRoot,
    bridgeControlRoot: canonicalBridgeControlRoot(
      requireValue(environment, "BRIDGE_CONTROL_ROOT"),
      agentWorkspaceRoot,
    ),
  };
}

export function loadConfig(
  environment: Environment = process.env,
): WorkflowBridgeConfig {
  return {
    ...loadM1SliceConfig(environment),
    host: environment.HOST?.trim() || DEFAULT_HOST,
    port: parsePort(environment.PORT),
    mattermostUrl: parseHttpUrl(environment, "MATTERMOST_URL"),
  };
}
