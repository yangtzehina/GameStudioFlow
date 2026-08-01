import assert from "node:assert/strict";
import test from "node:test";

import {
  hasExactMattermostMention,
  isSafeRepositoryAlias,
  isSafeRunId,
  parseMattermostCommand,
} from "../src/features/mattermost/command-parser.ts";

const BOT = "gamestudioflow-agent";

test("parses help and treats a bare mention as help", () => {
  assert.deepEqual(parseMattermostCommand(`@${BOT} help`, BOT), {
    kind: "help",
  });
  assert.deepEqual(parseMattermostCommand(`  @${BOT}   `, `@${BOT}`), {
    kind: "help",
  });
});

test("accepts a case-insensitive leading mention and command punctuation", () => {
  assert.deepEqual(
    parseMattermostCommand(
      "@GameStudioFlow-Agent: STATUS run_ABC-123",
      BOT,
    ),
    { kind: "status", runId: "run_ABC-123" },
  );
  assert.deepEqual(
    parseMattermostCommand(`@${BOT}, candidate RUN-0009`, BOT),
    { kind: "candidate", runId: "RUN-0009" },
  );
});

test("parses run and preserves the complete instruction remainder", () => {
  const instruction =
    "Implement perfect parry  with exact spacing.\nThen run 测试。  \n";
  const result = parseMattermostCommand(
    `@${BOT} run game-client ${instruction}`,
    BOT,
  );

  assert.deepEqual(result, {
    kind: "run",
    repoAlias: "game-client",
    instruction,
  });
});

test("allows safe opaque aliases without treating them as paths", () => {
  for (const alias of ["a", "game.client", "game_client", "Game-Client-2"]) {
    assert.equal(isSafeRepositoryAlias(alias), true, alias);
    const result = parseMattermostCommand(
      `@${BOT} run ${alias} Keep all of this instruction`,
      BOT,
    );
    assert.equal(result.kind, "run");
    if (result.kind === "run") {
      assert.equal(result.repoAlias, alias);
      assert.equal(result.instruction, "Keep all of this instruction");
    }
  }
});

test("parses every run-ID command into its own discriminant", () => {
  for (const kind of [
    "status",
    "cancel",
    "candidate",
    "approve",
    "promote",
  ] as const) {
    assert.deepEqual(
      parseMattermostCommand(`@${BOT} ${kind} run_1234-abcd`, BOT),
      { kind, runId: "run_1234-abcd" },
    );
  }
});

test("parses an explicit Thread lease stop without a Run ID", () => {
  assert.deepEqual(
    parseMattermostCommand("@gamebot stop", "gamebot"),
    { kind: "stop_thread" },
  );
  assert.deepEqual(
    parseMattermostCommand("@gamebot stop now", "gamebot"),
    {
      kind: "invalid",
      code: "unexpected_arguments",
      message: "stop does not accept arguments",
    },
  );
});

test("rejects repository aliases that could be paths or ambiguous names", () => {
  const unsafeAliases = [
    "../game",
    "game/child",
    "game\\child",
    ".hidden",
    "game..client",
    "game-",
    "game client",
    "a".repeat(65),
  ];

  for (const alias of unsafeAliases) {
    assert.equal(isSafeRepositoryAlias(alias), false, alias);
  }

  for (const alias of unsafeAliases.filter((value) => !value.includes(" "))) {
    const result = parseMattermostCommand(
      `@${BOT} run ${alias} Do not execute this`,
      BOT,
    );
    assert.equal(result.kind, "invalid", alias);
    if (result.kind === "invalid") {
      assert.equal(result.code, "invalid_repo_alias", alias);
    }
  }
});

test("rejects unsafe run IDs and never consumes additional arguments", () => {
  for (const runId of [
    "../run",
    "run/child",
    "run\\child",
    ".run",
    "run..other",
    "run-",
    "r".repeat(129),
  ]) {
    assert.equal(isSafeRunId(runId), false, runId);
    const result = parseMattermostCommand(`@${BOT} status ${runId}`, BOT);
    assert.equal(result.kind, "invalid", runId);
    if (result.kind === "invalid") {
      assert.equal(result.code, "invalid_run_id", runId);
    }
  }

  assert.deepEqual(
    parseMattermostCommand(`@${BOT} promote run_123 now`, BOT),
    {
      kind: "invalid",
      code: "unexpected_arguments",
      message: "promote accepts exactly one run ID",
    },
  );
});

test("returns structured errors for incomplete recognized commands", () => {
  assert.equal(parseMattermostCommand(`@${BOT} run`, BOT).kind, "invalid");
  assert.deepEqual(parseMattermostCommand(`@${BOT} run game-client`, BOT), {
    kind: "invalid",
    code: "missing_instruction",
    message: "run requires a non-empty instruction",
  });
  assert.deepEqual(parseMattermostCommand(`@${BOT} cancel`, BOT), {
    kind: "invalid",
    code: "missing_run_id",
    message: "cancel requires a run ID",
  });
  assert.deepEqual(parseMattermostCommand(`@${BOT} help please`, BOT), {
    kind: "invalid",
    code: "unexpected_arguments",
    message: "help does not accept arguments",
  });
});

test("turns unknown addressed text into a natural-language run request", () => {
  const input = "deploy game-client with the release settings  ";
  assert.deepEqual(parseMattermostCommand(`@${BOT} ${input}`, BOT), {
    kind: "run_natural_language",
    instruction: input,
  });
});

test("preserves natural language without interpreting embedded commands", () => {
  const input =
    "Please run game-client and fix the camera.\nDo not promote automatically.";
  const result = parseMattermostCommand(`@${BOT}\n${input}`, BOT);

  assert.deepEqual(result, {
    kind: "run_natural_language",
    instruction: input,
  });
  assert.notEqual(result.kind, "run");
});

test("ignores messages without an exact bot mention", () => {
  for (const message of [
    "run game-client implement it",
    `@${BOT}-other run game-client implement it`,
    "@another-bot run game-client implement it",
  ]) {
    assert.deepEqual(parseMattermostCommand(message, BOT), {
      kind: "ignored",
      reason: "not_addressed_to_bot",
    });
  }
});

test("accepts an exact mention anywhere and preserves surrounding prose", () => {
  assert.deepEqual(
    parseMattermostCommand(
      "请帮忙 @GameStudioFlow-Agent 看下这个错误",
      BOT,
    ),
    {
      kind: "run_natural_language",
      instruction: "请帮忙  看下这个错误",
    },
  );
  assert.equal(
    hasExactMattermostMention(
      "请帮忙 @GameStudioFlow-Agent 看下这个错误",
      BOT,
    ),
    true,
  );
  assert.equal(
    hasExactMattermostMention(`@${BOT}-extra 不应触发`, BOT),
    false,
  );
});

test("returns a structured error for an unsafe configured bot username", () => {
  assert.deepEqual(
    parseMattermostCommand("@bot help", "../../bot"),
    {
      kind: "invalid",
      code: "invalid_bot_username",
      message: "bot username must be a safe Mattermost username",
    },
  );
});
