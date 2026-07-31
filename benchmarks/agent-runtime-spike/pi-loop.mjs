import { pathToFileURL } from "node:url";

const piRoot = process.env.PI_REPO?.trim();
if (piRoot === undefined || piRoot === "") {
  throw new Error("PI_REPO must point to the pinned built Pi checkout");
}
const iterations = Number(process.argv[2] ?? "1");
const workload = process.argv[3] ?? "text";

if (!Number.isSafeInteger(iterations) || iterations < 1) {
  throw new Error("iterations must be a positive integer");
}
if (workload !== "text" && workload !== "edit" && workload !== "fault") {
  throw new Error("workload must be text, edit, or fault");
}

const [{ Agent }, { EventStream }, { Type }] = await Promise.all([
  import(pathToFileURL(`${piRoot}/packages/agent/dist/index.js`).href),
  import(pathToFileURL(`${piRoot}/packages/ai/dist/index.js`).href),
  import(pathToFileURL(`${piRoot}/node_modules/typebox/build/index.mjs`).href),
]);

class FixtureStream extends EventStream {
  constructor() {
    super(
      (event) => event.type === "done" || event.type === "error",
      (event) => event.type === "done" ? event.message : event.error,
    );
  }
}

function usage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function model() {
  return {
    id: "deterministic-fixture",
    name: "Deterministic Fixture",
    api: "openai-responses",
    provider: "scripted",
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 2048,
  };
}

function assistant(content, stopReason = "stop") {
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "scripted",
    model: "deterministic-fixture",
    usage: usage(),
    stopReason,
    timestamp: Date.now(),
  };
}

async function runOnce() {
  const totalStarted = performance.now();
  let providerCalls = 0;
  let contents = "alpha\nomega\n";
  let toolCalls = 0;
  let events = 0;
  const streamFn = () => {
    const stream = new FixtureStream();
    queueMicrotask(() => {
      if (workload === "fault") {
        const message = assistant([], "error");
        message.errorMessage = "deterministic provider failure";
        stream.push({ type: "done", reason: "error", message });
      } else if (workload === "edit" && providerCalls === 0) {
        stream.push({
          type: "done",
          reason: "toolUse",
          message: assistant([
            {
              type: "toolCall",
              id: "replace-1",
              name: "replace_exact_text",
              arguments: { oldText: "alpha", newText: "beta" },
            },
          ], "toolUse"),
        });
      } else {
        stream.push({
          type: "done",
          reason: "stop",
          message: assistant([{ type: "text", text: "deterministic response" }]),
        });
      }
      providerCalls += 1;
    });
    return stream;
  };
  const tools = workload === "edit"
    ? [{
        name: "replace_exact_text",
        label: "Replace exact text",
        description: "Replace one exact occurrence in the fixture.",
        parameters: Type.Object({ oldText: Type.String(), newText: Type.String() }),
        async execute(_callId, input) {
          toolCalls += 1;
          const first = contents.indexOf(input.oldText);
          const second = first < 0
            ? -1
            : contents.indexOf(input.oldText, first + input.oldText.length);
          if (first < 0 || second >= 0) throw new Error("exactly one match required");
          contents = `${contents.slice(0, first)}${input.newText}${contents.slice(first + input.oldText.length)}`;
          return {
            content: [{ type: "text", text: "applied" }],
            details: { applied: true },
          };
        },
      }]
    : [];
  const agent = new Agent({
    initialState: {
      systemPrompt: "Deterministic benchmark fixture.",
      model: model(),
      tools,
      messages: [],
    },
    streamFn,
    toolExecution: "sequential",
  });
  agent.subscribe(() => {
    events += 1;
  });
  const prepareMs = performance.now() - totalStarted;
  const started = performance.now();
  await agent.prompt("run deterministic workload");
  const turnMs = performance.now() - started;
  if (workload === "edit" && (contents !== "beta\nomega\n" || toolCalls !== 1)) {
    throw new Error("Pi edit fixture did not execute exactly once");
  }
  if (workload === "text" && providerCalls !== 1) {
    throw new Error("Pi text fixture used an unexpected provider cycle count");
  }
  if (workload === "fault" && agent.state.errorMessage !== "deterministic provider failure") {
    throw new Error("Pi fault fixture did not surface the provider error");
  }
  return {
    prepareMs,
    turnMs,
    stopMs: 0,
    closeMs: 0,
    totalMs: performance.now() - totalStarted,
    events,
    providerCalls,
    toolCalls,
    failed: workload === "fault",
  };
}

const samples = [];
let peakRssBytes = process.memoryUsage().rss;
for (let index = 0; index < iterations; index += 1) {
  samples.push(await runOnce());
  peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
}

process.stdout.write(`${JSON.stringify({
  adapter: "pi-agent-core",
  upstreamRevision: "c13ffe1877c3a47ce9f2fc98d9880447d64a0e87",
  workload,
  iterations,
  peakRssBytes,
  processCount: 1,
  samples,
})}\n`);
