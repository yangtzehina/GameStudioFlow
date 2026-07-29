import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import type { WorkflowBridgeConfig } from "../src/config.ts";
import { createWorkflowBridgeServer } from "../src/server.ts";

const config: WorkflowBridgeConfig = {
  agentWorkspaceRoot: "/tmp",
  artifactDirectory: "/tmp/workflow-bridge-artifacts",
  bridgeControlRoot: "/var/lib/gamestudioflow/control",
  databasePath: "/tmp/workflow-bridge.sqlite",
  host: "127.0.0.1",
  kandevAgentProfileId: "profile-codex-safe",
  kandevRequestTimeoutMs: 10_000,
  kandevUrl: new URL("http://kandev.internal:8080"),
  mattermostUrl: new URL("https://chat.example.com"),
  port: 8787,
};

const server = createWorkflowBridgeServer(config);
let baseUrl = "";

before(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
});

test("GET /healthz reports liveness", async () => {
  const response = await fetch(`${baseUrl}/healthz`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    service: "workflow-bridge",
    status: "ok",
  });
});

test("GET /readyz reports configuration readiness without probing integrations", async () => {
  const response = await fetch(`${baseUrl}/readyz`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    checks: {
      configuration: "ok",
    },
    service: "workflow-bridge",
    status: "ready",
  });
});

test("unknown routes and mutating methods are rejected", async () => {
  const missingResponse = await fetch(`${baseUrl}/missing`);
  const postResponse = await fetch(`${baseUrl}/healthz`, {
    method: "POST",
  });

  assert.equal(missingResponse.status, 404);
  assert.equal(postResponse.status, 405);
  assert.equal(postResponse.headers.get("allow"), "GET");
});

test("readiness fails closed when the Kandev agent is not runnable", async () => {
  const probeServer = createWorkflowBridgeServer(config, {
    contextKernel: () => true,
    kandev: async () => ({
      ok: false,
      agentStatus: "auth_required",
    }),
  });
  await new Promise<void>((resolve, reject) => {
    probeServer.once("error", reject);
    probeServer.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = probeServer.address() as AddressInfo;
    const response = await fetch(
      `http://127.0.0.1:${address.port}/readyz`,
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      checks: {
        configuration: "ok",
        contextKernel: "ok",
        kandev: "error",
        kandevAgentStatus: "auth_required",
      },
      service: "workflow-bridge",
      status: "not_ready",
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      probeServer.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});
