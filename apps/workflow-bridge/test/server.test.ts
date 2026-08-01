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
  mattermostSummary: {
    enabled: false,
    status: "disabled_pending_hard_read_only",
    scheduleHour: 18,
    timezone: "Asia/Singapore",
  },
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
      conversation: "disabled",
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
        conversation: "disabled",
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

test("readiness fails closed when the enabled Mattermost transport is unavailable", async () => {
  const probeServer = createWorkflowBridgeServer(config, {
    mattermost: async () => false,
  });
  await new Promise<void>((resolve, reject) => {
    probeServer.once("error", reject);
    probeServer.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = probeServer.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/readyz`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      checks: {
        configuration: "ok",
        conversation: "disabled",
        mattermost: "error",
      },
      service: "workflow-bridge",
      status: "not_ready",
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      probeServer.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("POST /mattermost/actions delegates JSON to the configured action handler", async () => {
  const received: unknown[] = [];
  const actionServer = createWorkflowBridgeServer(config, {}, {
    mattermostAction: async (body) => {
      received.push(body);
      return {
        statusCode: 200,
        body: { update: { message: "confirmed", props: {} } },
      };
    },
  });
  await new Promise<void>((resolve, reject) => {
    actionServer.once("error", reject);
    actionServer.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = actionServer.address() as AddressInfo;
    const response = await fetch(
      `http://127.0.0.1:${address.port}/mattermost/actions`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ context: { action: "confirm" } }),
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(received, [{ context: { action: "confirm" } }]);
    assert.deepEqual(await response.json(), {
      update: { message: "confirmed", props: {} },
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      actionServer.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("Mattermost action route fails closed when disabled or malformed", async () => {
  const missing = await fetch(`${baseUrl}/mattermost/actions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(missing.status, 404);

  const actionServer = createWorkflowBridgeServer(config, {}, {
    mattermostAction: async () => ({ statusCode: 200, body: { ok: true } }),
  });
  await new Promise<void>((resolve, reject) => {
    actionServer.once("error", reject);
    actionServer.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = actionServer.address() as AddressInfo;
    const malformed = await fetch(
      `http://127.0.0.1:${address.port}/mattermost/actions`,
      { method: "POST", body: "not-json" },
    );
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: "invalid_json" });
  } finally {
    await new Promise<void>((resolve, reject) => {
      actionServer.close((error) => error ? reject(error) : resolve());
    });
  }
});
