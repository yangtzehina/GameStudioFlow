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
  readonly status: "ready";
  readonly checks: {
    readonly configuration: "ok";
  };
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

function route(request: IncomingMessage, response: ServerResponse): void {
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
    writeJson(response, 200, {
      service: SERVICE_NAME,
      status: "ready",
      checks: {
        configuration: "ok",
      },
    });
    return;
  }

  writeJson(response, 404, { error: "not_found" });
}

export function createWorkflowBridgeServer(
  _config: WorkflowBridgeConfig,
): Server {
  return createServer(route);
}
