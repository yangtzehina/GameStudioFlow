import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { loadKandevSliceConfig as loadM1SliceConfig } from "../src/integrations/kandev/config.ts";

const EXISTING_WORKSPACE_ROOT = realpathSync.native(process.cwd());
const BRIDGE_CONTROL_ROOT = mkdtempSync(
  path.join(path.dirname(process.cwd()), ".gameflow-config-control-"),
);

after(() => {
  rmSync(BRIDGE_CONTROL_ROOT, { force: true, recursive: true });
});

test("loads the required integration configuration", () => {
  const config = loadConfig({
    AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
    BRIDGE_CONTROL_ROOT,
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
  assert.equal(config.agentWorkspaceRoot, EXISTING_WORKSPACE_ROOT);
  assert.equal(config.bridgeControlRoot, BRIDGE_CONTROL_ROOT);
});

test("loads Kandev authentication and artifact settings without placing secrets in URLs", () => {
  const config = loadConfig({
    AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
    BRIDGE_CONTROL_ROOT,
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

test("loads an optional fail-closed Mattermost bot configuration", () => {
  const allowedUserId = "a".repeat(26);
  const allowedChannelId = "b".repeat(26);
  const repository = path.join(EXISTING_WORKSPACE_ROOT, "src");
  const config = loadConfig({
    AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
    BRIDGE_CONTROL_ROOT,
    DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
    KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
    KANDEV_EXECUTOR_ID: "exec-worktree",
    KANDEV_EXECUTOR_PROFILE_ID: "executor-profile-safe",
    KANDEV_URL: "http://kandev.internal:8080",
    KANDEV_WORKFLOW_ID: "workflow-safe",
    KANDEV_WORKFLOW_STEP_ID: "workflow-step-safe",
    KANDEV_WORKSPACE_ID: "workspace-safe",
    MATTERMOST_ACTION_SECRET: "s".repeat(32),
    MATTERMOST_ACTION_URL: "http://workflow-bridge:8787/mattermost/actions",
    MATTERMOST_ALLOWED_CHANNEL_IDS: allowedChannelId,
    MATTERMOST_ALLOWED_USER_IDS: allowedUserId,
    MATTERMOST_BOT_TOKEN: "bot-token-secret",
    MATTERMOST_BOT_USERNAME: "gamestudioflow-agent",
    MATTERMOST_MAX_CONCURRENT_RUNS: "2",
    MATTERMOST_REPOSITORIES_JSON: JSON.stringify({ game: repository }),
    MATTERMOST_RUN_TIMEOUT_MS: "120000",
    MATTERMOST_URL: "https://chat.example.com",
  });

  assert.deepEqual(config.mattermostBot, {
    agentId: "coding",
    token: "bot-token-secret",
    username: "gamestudioflow-agent",
    actionUrl: new URL("http://workflow-bridge:8787/mattermost/actions"),
    actionSecret: "s".repeat(32),
    allowedUserIds: [allowedUserId],
    allowedChannelIds: [allowedChannelId],
    repositories: [{
      alias: "game",
      path: realpathSync.native(repository),
    }],
    workspaceId: "workspace-safe",
    workflowId: "workflow-safe",
    workflowStepId: "workflow-step-safe",
    executorId: "exec-worktree",
    executorProfileId: "executor-profile-safe",
    runTimeoutMs: 120_000,
    maxConcurrentRuns: 2,
    initialBackfillDays: 30,
    initialBackfillMaxPosts: 10_000,
    participationLeaseMs: 86_400_000,
  });
  assert.deepEqual(config.mattermostSummary, {
    enabled: false,
    status: "disabled_pending_hard_read_only",
    scheduleHour: 18,
    timezone: "Asia/Singapore",
  });
});

test("keeps the summary runtime safety-gated while validating its schedule", () => {
  const base = {
    AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
    BRIDGE_CONTROL_ROOT,
    DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
    KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
    KANDEV_URL: "http://kandev.internal:8080",
    MATTERMOST_URL: "https://chat.example.com",
  };
  const config = loadConfig({
    ...base,
    MATTERMOST_SUMMARY_SCHEDULE_HOUR: "9",
    MATTERMOST_SUMMARY_TIMEZONE: "UTC",
  });
  assert.deepEqual(config.mattermostSummary, {
    enabled: false,
    status: "disabled_pending_hard_read_only",
    scheduleHour: 9,
    timezone: "UTC",
  });
  assert.throws(
    () => loadConfig({ ...base, MATTERMOST_SUMMARY_ENABLED: "true" }),
    /cannot be enabled until Kandev provides/,
  );
  assert.throws(
    () => loadConfig({ ...base, MATTERMOST_SUMMARY_SCHEDULE_HOUR: "24" }),
    /must be an integer from 0 to 23/,
  );
});

test("keeps Mattermost mutation integration disabled without a bot token", () => {
  const config = loadConfig({
    AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
    BRIDGE_CONTROL_ROOT,
    DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
    KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
    KANDEV_URL: "http://kandev.internal:8080",
    MATTERMOST_URL: "https://chat.example.com",
  });

  assert.equal(config.mattermostBot, undefined);
});

test("rejects partial or unsafe Mattermost bot configuration", () => {
  const base = {
    AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
    BRIDGE_CONTROL_ROOT,
    DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
    KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
    KANDEV_URL: "http://kandev.internal:8080",
    MATTERMOST_BOT_TOKEN: "bot-token-secret",
    MATTERMOST_URL: "https://chat.example.com",
  };
  assert.throws(() => loadConfig(base), /MATTERMOST_ACTION_URL is required/);
  assert.throws(
    () => loadConfig({
      ...base,
      MATTERMOST_ACTION_URL: "http://workflow-bridge:8787/mattermost/actions",
      MATTERMOST_ACTION_SECRET: "too-short",
    }),
    /MATTERMOST_ACTION_SECRET must contain at least 32 characters/,
  );
});

test("loads the M1 slice configuration without Mattermost", () => {
  const config = loadM1SliceConfig({
    AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
    BRIDGE_CONTROL_ROOT,
    DATABASE_PATH: "/tmp/m1-slice.sqlite",
    KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
    KANDEV_URL: "http://127.0.0.1:38429",
    MATTERMOST_URL: "not-used-by-m1",
  });

  assert.equal(config.databasePath, "/tmp/m1-slice.sqlite");
  assert.equal(config.agentWorkspaceRoot, EXISTING_WORKSPACE_ROOT);
  assert.equal(config.bridgeControlRoot, BRIDGE_CONTROL_ROOT);
  assert.equal(config.kandevUrl.href, "http://127.0.0.1:38429/");
  assert.equal("mattermostUrl" in config, false);
});

test("the full service configuration still requires Mattermost", () => {
  assert.throws(
    () =>
      loadConfig({
        AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
        BRIDGE_CONTROL_ROOT,
        DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
        KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
        KANDEV_URL: "http://127.0.0.1:38429",
      }),
    /MATTERMOST_URL is required/,
  );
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
        AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
        BRIDGE_CONTROL_ROOT,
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
        AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
        BRIDGE_CONTROL_ROOT,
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
        AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
        BRIDGE_CONTROL_ROOT,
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
        AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
        DATABASE_PATH: "/tmp/workflow-bridge.sqlite",
        KANDEV_URL: "https://kandev.example.com",
        MATTERMOST_URL: "https://chat.example.com",
      }),
    /KANDEV_AGENT_PROFILE_ID is required/,
  );
});

test("requires an absolute existing Agent workspace directory", () => {
  const base = {
    BRIDGE_CONTROL_ROOT,
    DATABASE_PATH: "/tmp/m1-slice.sqlite",
    KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
    KANDEV_URL: "http://127.0.0.1:38429",
  };

  assert.throws(
    () => loadM1SliceConfig(base),
    /AGENT_WORKSPACE_ROOT is required/,
  );
  assert.throws(
    () =>
      loadM1SliceConfig({
        ...base,
        AGENT_WORKSPACE_ROOT: "relative/workspaces",
      }),
    /AGENT_WORKSPACE_ROOT must be an absolute path/,
  );
  assert.throws(
    () =>
      loadM1SliceConfig({
        ...base,
        AGENT_WORKSPACE_ROOT:
          "/definitely-missing-gamestudioflow-agent-workspace",
      }),
    /AGENT_WORKSPACE_ROOT must reference an existing directory/,
  );
  assert.throws(
    () =>
      loadM1SliceConfig({
        ...base,
        AGENT_WORKSPACE_ROOT: realpathSync.native(tmpdir()),
      }),
    /must not contain the host temporary directory/,
  );

  const directory = mkdtempSync(path.join(tmpdir(), "gameflow-config-"));
  const file = path.join(directory, "not-a-directory");
  writeFileSync(file, "fixture");
  try {
    assert.throws(
      () =>
        loadM1SliceConfig({
          ...base,
          AGENT_WORKSPACE_ROOT: file,
        }),
      /AGENT_WORKSPACE_ROOT must reference an existing directory/,
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("canonicalizes an Agent workspace symlink with realpath", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gameflow-workspace-"));
  const alias = `${directory}-alias`;
  symlinkSync(directory, alias, "dir");
  try {
    const config = loadM1SliceConfig({
      AGENT_WORKSPACE_ROOT: alias,
      BRIDGE_CONTROL_ROOT,
      DATABASE_PATH: "/tmp/m1-slice.sqlite",
      KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
      KANDEV_URL: "http://127.0.0.1:38429",
    });

    assert.equal(
      config.agentWorkspaceRoot,
      realpathSync.native(directory),
    );
  } finally {
    rmSync(alias, { force: true });
    rmSync(directory, { force: true, recursive: true });
  }
});

test("requires a private Bridge control root outside Agent writable paths", () => {
  const base = {
    AGENT_WORKSPACE_ROOT: EXISTING_WORKSPACE_ROOT,
    DATABASE_PATH: "/tmp/m1-slice.sqlite",
    KANDEV_AGENT_PROFILE_ID: "profile-codex-safe",
    KANDEV_URL: "http://127.0.0.1:38429",
  };

  assert.throws(
    () => loadM1SliceConfig(base),
    /BRIDGE_CONTROL_ROOT is required/,
  );
  assert.throws(
    () =>
      loadM1SliceConfig({
        ...base,
        BRIDGE_CONTROL_ROOT: "relative/control",
      }),
    /BRIDGE_CONTROL_ROOT must be an absolute path/,
  );
  assert.throws(
    () =>
      loadM1SliceConfig({
        ...base,
        BRIDGE_CONTROL_ROOT: EXISTING_WORKSPACE_ROOT,
      }),
    /must not overlap AGENT_WORKSPACE_ROOT/,
  );
  assert.throws(
    () =>
      loadM1SliceConfig({
        ...base,
        BRIDGE_CONTROL_ROOT: realpathSync.native(tmpdir()),
      }),
    /must not overlap the host temporary directory/,
  );

  const parent = path.dirname(process.cwd());
  const insecure = mkdtempSync(
    path.join(parent, ".gameflow-insecure-control-"),
  );
  const alias = `${BRIDGE_CONTROL_ROOT}-alias`;
  chmodSync(insecure, 0o777);
  symlinkSync(BRIDGE_CONTROL_ROOT, alias, "dir");
  try {
    assert.throws(
      () =>
        loadM1SliceConfig({
          ...base,
          BRIDGE_CONTROL_ROOT: insecure,
        }),
      /not group\/world writable/,
    );
    assert.throws(
      () =>
        loadM1SliceConfig({
          ...base,
          BRIDGE_CONTROL_ROOT: alias,
        }),
      /must not use a symlink alias/,
    );
  } finally {
    rmSync(alias, { force: true });
    rmSync(insecure, { force: true, recursive: true });
  }
});
