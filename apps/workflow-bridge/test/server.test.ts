import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import type { WorkflowBridgeConfig } from "../src/config.ts";
import { createWorkflowBridgeServer } from "../src/server.ts";

const config: WorkflowBridgeConfig = {
  databasePath: "/tmp/workflow-bridge.sqlite",
  host: "127.0.0.1",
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
