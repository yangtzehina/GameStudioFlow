import assert from "node:assert/strict";
import test from "node:test";

import type { KandevMessage } from "@gamestudioflow/kandev-adapter";

import { extractFinalAgentOutcome } from "../src/application/m1-agent-outcome.ts";

const BASE_TIME = "2026-07-30T12:00:00.000Z";

function message(
  id: string,
  overrides: Partial<KandevMessage> = {},
): KandevMessage {
  return {
    id,
    sessionId: "session-1",
    taskId: "task-1",
    turnId: "turn-1",
    authorType: "agent",
    type: "message",
    content: id,
    requestsInput: false,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

test("selects the last safe agent text by createdAt then id without mutating input", () => {
  const input = [
    message("message-z", {
      content: "newest",
      createdAt: "2026-07-30T12:00:02.000Z",
    }),
    message("message-a", {
      content: "oldest",
      createdAt: "2026-07-30T12:00:00.000Z",
    }),
    message("message-b", {
      content: "same timestamp, lower id",
      createdAt: "2026-07-30T12:00:01.000Z",
    }),
    message("message-c", {
      content: "same timestamp, higher id",
      createdAt: "2026-07-30T12:00:01.000Z",
    }),
  ];
  const originalOrder = input.map((item) => item.id);

  assert.deepEqual(extractFinalAgentOutcome(input), {
    kind: "answer",
    messageId: "message-z",
    text: "newest",
  });
  assert.deepEqual(input.map((item) => item.id), originalOrder);

  assert.deepEqual(
    extractFinalAgentOutcome(input.filter((item) => item.id !== "message-z")),
    {
      kind: "answer",
      messageId: "message-c",
      text: "same timestamp, higher id",
    },
  );
});

test("accepts content messages and trims only surrounding whitespace", () => {
  assert.deepEqual(extractFinalAgentOutcome([
    message("content-1", {
      type: "content",
      content: "  final\nanswer  ",
    }),
  ]), {
    kind: "answer",
    messageId: "content-1",
    text: "final\nanswer",
  });
});

test("ignores non-answer authors, empty text, and non-blocking activity", () => {
  const noiseTypes: readonly KandevMessage["type"][] = [
    "thinking",
    "progress",
    "log",
    "status",
    "todo",
    "agent_plan",
    "script_execution",
  ];
  const messages = [
    message("user-text", {
      authorType: "user",
      content: "not an agent answer",
    }),
    message("blank", { content: " \n " }),
    message("answer", {
      content: "safe answer",
      createdAt: "2026-07-30T12:00:01.000Z",
    }),
    ...noiseTypes.map((type, index) =>
      message(`noise-${index}`, {
        type,
        content: `noise ${type}`,
        createdAt: `2026-07-30T12:00:${String(index + 2).padStart(2, "0")}.000Z`,
      })
    ),
  ];

  assert.deepEqual(extractFinalAgentOutcome(messages), {
    kind: "answer",
    messageId: "answer",
    text: "safe answer",
  });
  assert.deepEqual(
    extractFinalAgentOutcome(messages.filter((item) => item.id !== "answer")),
    { kind: "empty" },
  );
});

test("a later top-level tool clears stale text", () => {
  const toolTypes: readonly KandevMessage["type"][] = [
    "tool_call",
    "tool_edit",
    "tool_read",
    "tool_search",
    "tool_execute",
  ];

  for (const type of toolTypes) {
    assert.deepEqual(extractFinalAgentOutcome([
      message("answer", { content: "only progress so far" }),
      message(`tool-${type}`, {
        type,
        createdAt: "2026-07-30T12:00:01.000Z",
      }),
    ]), { kind: "empty" }, type);
  }
});

test("a subagent tool does not clear foreground final text", () => {
  assert.deepEqual(extractFinalAgentOutcome([
    message("answer", { content: "foreground answer" }),
    message("subagent-tool", {
      type: "tool_execute",
      metadata: { parent_tool_call_id: "parent-tool" },
      createdAt: "2026-07-30T12:00:01.000Z",
    }),
  ]), {
    kind: "answer",
    messageId: "answer",
    text: "foreground answer",
  });
});

test("errors, interaction requests, and request-input messages clear stale text", () => {
  const barriers: readonly KandevMessage[] = [
    message("error", { type: "error" }),
    message("permission", { type: "permission_request" }),
    message("clarification", { type: "clarification_request" }),
    message("request-input", { requestsInput: true }),
  ];

  for (const barrier of barriers) {
    assert.deepEqual(extractFinalAgentOutcome([
      message("answer", { content: "not final" }),
      {
        ...barrier,
        createdAt: "2026-07-30T12:00:01.000Z",
      },
    ]), { kind: "empty" }, barrier.id);
  }
});

test("safe text after a barrier becomes the final answer", () => {
  assert.deepEqual(extractFinalAgentOutcome([
    message("progress", { content: "checking" }),
    message("tool", {
      type: "tool_read",
      createdAt: "2026-07-30T12:00:01.000Z",
    }),
    message("final", {
      content: "done",
      createdAt: "2026-07-30T12:00:02.000Z",
    }),
  ]), {
    kind: "answer",
    messageId: "final",
    text: "done",
  });
});

test("a request-input text is never itself an answer", () => {
  assert.deepEqual(extractFinalAgentOutcome([
    message("question", {
      type: "content",
      content: "Which repository?",
      requestsInput: true,
    }),
  ]), { kind: "empty" });
});

test("rejects duplicate message IDs before selecting an answer", () => {
  assert.throws(
    () => extractFinalAgentOutcome([
      message("duplicate", { content: "first" }),
      message("duplicate", {
        content: "second",
        createdAt: "2026-07-30T12:00:01.000Z",
      }),
    ]),
    /message ID is duplicated: duplicate/,
  );
});

test("rejects an invalid createdAt before selecting an answer", () => {
  assert.throws(
    () => extractFinalAgentOutcome([
      message("valid", { content: "must not be returned" }),
      message("invalid-time", { createdAt: "not-an-rfc3339-timestamp" }),
    ]),
    /message createdAt is invalid for invalid-time/,
  );
});
