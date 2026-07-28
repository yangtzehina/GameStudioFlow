import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";

test("loads the required integration configuration", () => {
  const config = loadConfig({
    DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
    HOST: "127.0.0.1",
    KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
    KANDEV_URL: "http://kandev.internal:8080",
    MATTERMOST_URL: "https://chat.example.com",
    PORT: "9000",
  });

  assert.equal(config.databasePath, "/tmp/workflow-bridge.sqlite");
  assert.equal(config.artifactDirectory, "/tmp/artifacts");
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.kandevUrl.href, "http://kandev.internal:8080/");
  assert.equal(config.mattermostUrl.href, "https://chat.example.com/");
  assert.equal(config.port, 9000);
  assert.equal(config.kandevRequestTimeoutMs, 10_000);
  assert.equal(config.kandevToken, undefined);
  assert.equal(config.kandevAgentProfileId, "profile-codex-safe");
});

test("loads Kandev authentication and artifact settings without placing secrets in URLs", () => {
  const config = loadConfig({
    ARTIFACT_DIRECTORY: "/srv/gameflow/cas",
    DATABASE_PATH: "/srv/gameflow/bridge.sqlite",
    KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
    KANDEV_REQUEST_TIMEOUT_MS: "2500",
    KANDEV_TOKEN: "kandev_pat_example",
    KANDEV_URL: "https://kandev.example.com",
    MATTERMOST_URL: "https://chat.example.com",
  });

  assert.equal(config.artifactDirectory, "/srv/gameflow/cas");
  assert.equal(config.kandevRequestTimeoutMs, 2500);
  assert.equal(config.kandevToken, "kandev_pat_example");
  assert.equal(config.kandevUrl.href, "https://kandev.example.com/");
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
        KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
        KANDEV_URL: "file:///tmp/kandev",
        MATTERMOST_URL: "https://chat.example.com",
      }),
    /KANDEV_URL must use http or https/,
  );
});

test("rejects URL credentials and invalid Kandev timeouts", () => {
  assert.throws(
    () =>
      loadConfig({
        DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
        KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
        KANDEV_URL: "https://token@example.com",
        MATTERMOST_URL: "https://chat.example.com",
      }),
    /KANDEV_URL must not contain credentials/,
  );

  assert.throws(
    () =>
      loadConfig({
        DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
        KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
        KANDEV_REQUEST_TIMEOUT_MS: "0",
        KANDEV_URL: "https://kandev.example.com",
        MATTERMOST_URL: "https://chat.example.com",
      }),
    /KANDEV_REQUEST_TIMEOUT_MS must be a positive integer/,
  );
});

test("requires an explicit Kandev agent profile", () => {
  assert.throws(
    () =>
      loadConfig({
        DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
        KANDEV_URL: "https://kandev.example.com",
        MATTERMOST_URL: "https://chat.example.com",
      }),
    /KANDEV_AGENT_PROFILE_ID is required/,
  );
});
