import assert from "node:assert/strict";
import test from "node:test";

import {
  NaturalLanguageRunRoutingError,
  OpenAICompatibleRunRouter,
  SingleRepositoryRunRouter,
} from "../src/features/mattermost/natural-language-parser.ts";

test("single-repository router preserves the instruction and selects the sole alias", async () => {
  const router = new SingleRepositoryRunRouter();
  const instruction = "请修改战斗逻辑。  \n保留空格。";
  assert.deepEqual(await router.route(instruction, ["combat"]), {
    repoAlias: "combat",
    instruction,
    title: "请修改战斗逻辑。  ",
  });
  await assert.rejects(
    router.route(instruction, ["combat", "ui"]),
    /use `run <alias> <instruction>`/,
  );
});

test("OpenAI-compatible router may only select an allowlisted alias and title", async () => {
  const requests: Array<{ readonly url: string; readonly body: unknown }> = [];
  const router = new OpenAICompatibleRunRouter(
    {
      url: new URL("http://nlu.example.test/v1/chat/completions"),
      model: "router-model",
      apiKey: "secret",
    },
    (async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          repo_alias: "combat",
          title: "Perfect parry",
        }) } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  );
  const instruction = "Implement parry; do not promote.";
  assert.deepEqual(await router.route(instruction, ["combat", "ui"]), {
    repoAlias: "combat",
    title: "Perfect parry",
    instruction,
  });
  assert.equal(requests[0]?.url, "http://nlu.example.test/v1/chat/completions");
  const body = requests[0]?.body as {
    readonly response_format?: {
      readonly json_schema?: { readonly strict?: boolean };
    };
  };
  assert.equal(body.response_format?.json_schema?.strict, true);
});

test("OpenAI-compatible router rejects aliases and schema outside the allowlist", async () => {
  const response = (content: unknown): typeof fetch =>
    (async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(content) } }],
    }), { status: 200 })) as typeof fetch;

  await assert.rejects(
    new OpenAICompatibleRunRouter(
      {
        url: new URL("http://nlu.example.test/v1/chat/completions"),
        model: "router-model",
      },
      response({ repo_alias: "../private", title: "Escape" }),
    ).route("Do work", ["combat"]),
    NaturalLanguageRunRoutingError,
  );
  await assert.rejects(
    new OpenAICompatibleRunRouter(
      {
        url: new URL("http://nlu.example.test/v1/chat/completions"),
        model: "router-model",
      },
      response({ repo_alias: "combat", title: "Valid", execute: true }),
    ).route("Do work", ["combat"]),
    /invalid schema/,
  );
});
