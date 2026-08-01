import assert from "node:assert/strict";
import test from "node:test";

import {
  createDisabledMattermostSummaryControlConfig,
  DEFAULT_SUMMARY_DAILY_SCHEDULE,
  DisabledMattermostSummaryScheduler,
  nextMattermostSummaryRunAt,
  parseMattermostSummaryCommand,
  SummarySchedulerDisabledError,
  type DisabledMattermostSummaryControlInput,
} from "../src/features/mattermost/summary-control.ts";

test("creates an immutable credential-free disabled Summary Bot descriptor", () => {
  const channels = ["channel-b", "channel-a", "channel-a"];
  const config = createDisabledMattermostSummaryControlConfig({
    username: "@Summary-Agent",
    allowedChannelIds: channels,
  });
  channels.push("later-channel");

  assert.deepEqual(config, {
    descriptor: {
      agentId: "summary",
      username: "summary-agent",
      allowedChannelIds: ["channel-a", "channel-b"],
      consumerId: "mattermost:summary",
      enabled: false,
    },
    runtimeStatus: "disabled_pending_hard_read_only",
    schedule: {
      hour: 18,
      minute: 0,
      timezone: "Asia/Singapore",
    },
  });
  assert.equal(JSON.stringify(config).toLowerCase().includes("token"), false);
  assert.equal(Object.isFrozen(config), true);
  assert.equal(Object.isFrozen(config.descriptor), true);
  assert.equal(Object.isFrozen(config.schedule), true);
});

test("rejects credentials and invalid schedule values at the disabled boundary", () => {
  const unsafe = {
    username: "summary",
    token: "must-not-cross-the-boundary",
  } as unknown as DisabledMattermostSummaryControlInput;
  assert.throws(
    () => createDisabledMattermostSummaryControlConfig(unsafe),
    /must not receive or retain Mattermost credentials/,
  );
  assert.throws(
    () => createDisabledMattermostSummaryControlConfig({
      schedule: { hour: 24 },
    }),
    /hour must be an integer from 0 to 23/,
  );
  assert.throws(
    () => createDisabledMattermostSummaryControlConfig({
      schedule: { timezone: "not/a-real-timezone" },
    }),
    /valid IANA timezone/,
  );
});

test("strictly parses the channel-level Summary command", () => {
  assert.deepEqual(
    parseMattermostSummaryCommand({
      message: "  @SUMMARY summarize\n",
      botUsername: "@summary",
      channelId: "channel-1",
      postId: "post-1",
      rootPostId: "",
    }),
    {
      kind: "summarize",
      triggerPostId: "post-1",
      scope: { kind: "channel", channelId: "channel-1" },
    },
  );
});

test("strictly derives Thread scope from a reply", () => {
  assert.deepEqual(
    parseMattermostSummaryCommand({
      message: "@summary summarize",
      botUsername: "summary",
      channelId: "channel-1",
      postId: "reply-2",
      rootPostId: "root-1",
    }),
    {
      kind: "summarize",
      triggerPostId: "reply-2",
      scope: {
        kind: "thread",
        channelId: "channel-1",
        threadId: "root-1",
      },
    },
  );
});

test("ignores embedded or lookalike mentions and rejects every command extension", () => {
  const base = {
    botUsername: "summary",
    channelId: "channel-1",
    postId: "post-1",
    rootPostId: "",
  } as const;
  for (const message of [
    "please @summary summarize",
    "@summary-other summarize",
    "@another summarize",
  ]) {
    assert.deepEqual(parseMattermostSummaryCommand({ ...base, message }), {
      kind: "ignored",
      reason: "not_addressed_to_summary_bot",
    });
  }
  assert.deepEqual(parseMattermostSummaryCommand({
    ...base,
    message: "@summary",
  }), {
    kind: "invalid",
    code: "missing_command",
    message: "Summary Bot requires the summarize command",
  });
  assert.deepEqual(parseMattermostSummaryCommand({
    ...base,
    message: "@summary help",
  }), {
    kind: "invalid",
    code: "unsupported_command",
    message: "Summary Bot only accepts the summarize command",
  });
  assert.deepEqual(parseMattermostSummaryCommand({
    ...base,
    message: "@summary summarize last-week",
  }), {
    kind: "invalid",
    code: "unexpected_arguments",
    message: "summarize does not accept arguments",
  });
  assert.equal(
    parseMattermostSummaryCommand({
      ...base,
      message: "@summary: summarize",
    }).kind,
    "invalid",
  );
});

test("computes the first daily 18:00 Asia/Singapore instant strictly after now", () => {
  assert.deepEqual(DEFAULT_SUMMARY_DAILY_SCHEDULE, {
    hour: 18,
    minute: 0,
    timezone: "Asia/Singapore",
  });
  assert.equal(
    nextMattermostSummaryRunAt(new Date("2026-07-31T09:59:59.999Z")),
    "2026-07-31T10:00:00.000Z",
  );
  assert.equal(
    nextMattermostSummaryRunAt(new Date("2026-07-31T10:00:00.000Z")),
    "2026-08-01T10:00:00.000Z",
  );
  assert.equal(
    nextMattermostSummaryRunAt(new Date("2026-12-31T15:00:00.000Z")),
    "2027-01-01T10:00:00.000Z",
  );
});

test("disabled scheduler is deterministic, owns no timer and fails closed", () => {
  const scheduler = new DisabledMattermostSummaryScheduler();
  const originalSetTimeout = globalThis.setTimeout;
  let timerCalls = 0;
  globalThis.setTimeout = ((..._arguments: Parameters<typeof setTimeout>) => {
    timerCalls += 1;
    throw new Error("disabled scheduler attempted to create a timer");
  }) as unknown as typeof setTimeout;
  try {
    const reference = new Date("2026-07-31T00:00:00.000Z");
    assert.deepEqual(scheduler.start(reference), {
      enabled: false,
      runtimeStatus: "disabled_pending_hard_read_only",
      nextRunAt: "2026-07-31T10:00:00.000Z",
    });
    assert.deepEqual(scheduler.inspect(reference), scheduler.start(reference));
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(timerCalls, 0);
  assert.throws(
    () => scheduler.requestRun(),
    SummarySchedulerDisabledError,
  );
});
