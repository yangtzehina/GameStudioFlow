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
  }>;
}

export interface WorkflowBridgeProbes {
  readonly contextKernel?: () => boolean;
  readonly kandev?: () => Promise<{
    readonly ok: boolean;
    readonly agentStatus: string;
  }>;
}

function writeJson(
  response: ServerResponse,
  statusCode: number,
  body: HealthResponse | ReadinessResponse | { readonly error: string },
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

async function route(
  request: IncomingMessage,
  response: ServerResponse,
  probes: WorkflowBridgeProbes,
): Promise<void> {
  const pathname = new URL(request.url ?? "/", "http://workflow-bridge").pathname;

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
): Server {
  return createServer((request, response) => {
    void route(request, response, probes).catch(() => {
      if (!response.headersSent) {
        writeJson(response, 500, { error: "internal_error" });
        return;
      }
      response.destroy();
    });
  });
}
