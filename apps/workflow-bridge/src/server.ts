import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

import type { WorkflowBridgeConfig } from "./config.js";

const SERVICE_NAME = "workflow-bridge";

interface HealthResponse {
  readonly service: typeof SERVICE_NAME;
  readonly status: "ok";
}

interface ReadinessResponse {
  readonly service: typeof SERVICE_NAME;
  readonly status: "ready" | "not_ready";
  readonly checks: Readonly<{
    readonly configuration: "ok";
    readonly contextKernel?: "ok" | "error";
    readonly kandev?: "ok" | "error";
    readonly kandevAgentStatus?: string;
    readonly mattermost?: "ok" | "error";
    readonly conversation?: "ok" | "error" | "disabled";
    readonly summaryRuntime?: "disabled_pending_hard_read_only";
  }>;
}

export interface WorkflowBridgeHandlers {
  readonly mattermostAction?: (
    body: unknown,
  ) => Promise<{
    readonly statusCode: number;
    readonly body: Readonly<Record<string, unknown>>;
  }>;
}

export interface WorkflowBridgeProbes {
  readonly contextKernel?: () => boolean;
  readonly kandev?: () => Promise<{
    readonly ok: boolean;
    readonly agentStatus: string;
  }>;
  readonly mattermost?: () => Promise<boolean>;
  readonly conversation?: () => boolean;
  readonly summaryRuntime?: "disabled_pending_hard_read_only";
}

function writeJson(
  response: ServerResponse,
  statusCode: number,
  body:
    | HealthResponse
    | ReadinessResponse
    | Readonly<Record<string, unknown>>,
): void {
  const payload = JSON.stringify(body);

  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end(payload);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > 32_768) {
      throw new Error("request_too_large");
    }
    chunks.push(bytes);
  }
  if (length === 0) throw new Error("empty_request_body");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("invalid_json");
  }
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
  probes: WorkflowBridgeProbes,
  handlers: WorkflowBridgeHandlers,
): Promise<void> {
  const pathname = new URL(request.url ?? "/", "http://workflow-bridge").pathname;

  if (request.method === "POST" && pathname === "/mattermost/actions") {
    if (handlers.mattermostAction === undefined) {
      writeJson(response, 404, { error: "not_found" });
      return;
    }
    try {
      const result = await handlers.mattermostAction(await readJsonBody(request));
      writeJson(response, result.statusCode, result.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : "invalid_request";
      writeJson(response, 400, { error: message });
    }
    return;
  }

  if (request.method !== "GET") {
    response.setHeader("allow", "GET");
    writeJson(response, 405, { error: "method_not_allowed" });
    return;
  }

  if (pathname === "/healthz") {
    writeJson(response, 200, {
      service: SERVICE_NAME,
      status: "ok",
    });
    return;
  }

  if (pathname === "/readyz") {
    const checks: {
      configuration: "ok";
      contextKernel?: "ok" | "error";
      kandev?: "ok" | "error";
      kandevAgentStatus?: string;
      mattermost?: "ok" | "error";
      conversation?: "ok" | "error" | "disabled";
      summaryRuntime?: "disabled_pending_hard_read_only";
    } = {
      configuration: "ok",
    };
    let ready = true;
    if (probes.contextKernel !== undefined) {
      const healthy = probes.contextKernel();
      checks.contextKernel = healthy ? "ok" : "error";
      ready &&= healthy;
    }
    if (probes.kandev !== undefined) {
      try {
        const result = await probes.kandev();
        checks.kandev = result.ok ? "ok" : "error";
        checks.kandevAgentStatus = result.agentStatus;
        ready &&= result.ok;
      } catch {
        checks.kandev = "error";
        checks.kandevAgentStatus = "unreachable";
        ready = false;
      }
    }
    if (probes.mattermost !== undefined) {
      try {
        const healthy = await probes.mattermost();
        checks.mattermost = healthy ? "ok" : "error";
        ready &&= healthy;
      } catch {
        checks.mattermost = "error";
        ready = false;
      }
    }
    if (probes.conversation !== undefined) {
      const healthy = probes.conversation();
      checks.conversation = healthy ? "ok" : "error";
      ready &&= healthy;
    } else {
      checks.conversation = "disabled";
    }
    if (probes.summaryRuntime !== undefined) {
      checks.summaryRuntime = probes.summaryRuntime;
    }
    writeJson(response, ready ? 200 : 503, {
      service: SERVICE_NAME,
      status: ready ? "ready" : "not_ready",
      checks,
    });
    return;
  }

  writeJson(response, 404, { error: "not_found" });
}

export function createWorkflowBridgeServer(
  _config: WorkflowBridgeConfig,
  probes: WorkflowBridgeProbes = {},
  handlers: WorkflowBridgeHandlers = {},
): Server {
  return createServer((request, response) => {
    void route(request, response, probes, handlers).catch(() => {
      if (!response.headersSent) {
        writeJson(response, 500, { error: "internal_error" });
        return;
      }
      response.destroy();
    });
  });
}
