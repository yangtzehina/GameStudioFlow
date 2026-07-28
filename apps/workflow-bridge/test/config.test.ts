import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";

test("loads the required integration configuration", () => {
  const config = loadConfig({
    DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
    HOST: "127.0.0.1",
    KANDEV_URL: "http://kandev.internal:8080",
    MATTERMOST_URL: "https://chat.example.com",
    PORT: "9000",
  });

  assert.equal(config.databasePath, "/tmp/workflow-bridge.sqlite");
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.kandevUrl.href, "http://kandev.internal:8080/");
  assert.equal(config.mattermostUrl.href, "https://chat.example.com/");
  assert.equal(config.port, 9000);
});

test("rejects missing required configuration", () => {
  assert.throws(
    () => loadConfig({}),
    /DATABASE_PATH is required/,
  );
});

test("rejects unsupported integration URL protocols", () => {
  assert.throws(
    () =>
      loadConfig({
        DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
        KANDEV_URL: "file:///tmp/kandev",
        MATTERMOST_URL: "https://chat.example.com",
      }),
    /KANDEV_URL must use http or https/,
  );
});
