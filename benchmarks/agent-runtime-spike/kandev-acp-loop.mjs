import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";

const agentBinary = process.env.KANDEV_MOCK_AGENT_BIN?.trim();
if (agentBinary === undefined || agentBinary === "") {
  throw new Error("KANDEV_MOCK_AGENT_BIN must point to the pinned mock-agent binary");
}
const workdir = process.env.KANDEV_BENCH_WORKDIR ?? process.cwd();
const iterations = Number(process.argv[2] ?? "1");
const workload = process.argv[3] ?? "text";

if (!Number.isSafeInteger(iterations) || iterations < 1) {
  throw new Error("iterations must be a positive integer");
}
if (workload !== "text" && workload !== "edit" && workload !== "fault") {
  throw new Error("workload must be text, edit, or fault");
}

class AcpFixtureClient {
  #nextId = 0;
  #pending = new Map();
  #notificationListener;

  constructor() {
    this.child = spawn(agentBinary, ["--model", "mock-fast"], {
      cwd: workdir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.stderr = "";
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (line.trim() === "") return;
      const frame = JSON.parse(line);
      if (frame.method && frame.id !== undefined) {
        this.#write({
          jsonrpc: "2.0",
          id: frame.id,
          error: { code: -32601, message: `method not found: ${frame.method}` },
        });
        return;
      }
      if (frame.method) {
        this.#notificationListener?.(frame);
        return;
      }
      const pending = this.#pending.get(frame.id);
      if (pending !== undefined) {
        this.#pending.delete(frame.id);
        frame.error === undefined
          ? pending.resolve(frame.result)
          : pending.reject(new Error(String(frame.error.message ?? "ACP error")));
      }
    });
    this.child.on("exit", (code, signal) => {
      const error = new Error(`ACP fixture exited (${code ?? signal ?? "unknown"})`);
      for (const pending of this.#pending.values()) pending.reject(error);
      this.#pending.clear();
    });
  }

  #write(frame) {
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  request(method, params) {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async initialize() {
    await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "gamestudioflow-benchmark", version: "0.1.0" },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
  }

  async run(workloadName) {
    const totalStarted = performance.now();
    const prepareStarted = performance.now();
    const session = await this.request("session/new", {
      cwd: workdir,
      mcpServers: [],
    });
    const prepareMs = performance.now() - prepareStarted;
    let contents = "alpha\nomega\n";
    let notifications = 0;
    let toolCalls = 0;
    let text = "";
    this.#notificationListener = (frame) => {
      if (frame.params?.sessionId !== session.sessionId) return;
      notifications += 1;
      const update = frame.params?.update;
      if (update?.sessionUpdate === "tool_call") {
        toolCalls += 1;
        const first = contents.indexOf("alpha");
        const second = contents.indexOf("alpha", first + 5);
        if (first < 0 || second >= 0) throw new Error("exactly one match required");
        contents = `${contents.slice(0, first)}beta${contents.slice(first + 5)}`;
      }
      if (update?.sessionUpdate === "agent_message_chunk") {
        text += String(update.content?.text ?? "");
      }
    };
    const prompt = workloadName === "edit"
      ? [
          'e2e:tool_use("replace_exact_text", {"path":"fixture.txt","oldText":"alpha","newText":"beta"})',
          'e2e:tool_result("applied")',
          'e2e:message("deterministic response")',
        ].join("\n")
      : workloadName === "fault"
        // Unlike `/error`, `/overloaded` returns a real prompt-time JSON-RPC
        // error. This keeps the fault workload comparable to provider failure
        // in the other two deterministic loops.
        ? "/overloaded:9"
        : 'e2e:message("deterministic response")';
    const started = performance.now();
    let failed = false;
    try {
      await this.request("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: prompt }],
      });
    } catch {
      failed = true;
    }
    const turnMs = performance.now() - started;
    this.#notificationListener = undefined;
    const closeStarted = performance.now();
    await this.request("session/close", { sessionId: session.sessionId });
    const closeMs = performance.now() - closeStarted;
    if (workloadName === "edit" && (contents !== "beta\nomega\n" || toolCalls !== 1)) {
      throw new Error("Kandev ACP edit fixture did not observe exactly one tool call");
    }
    if (workloadName === "text" && text !== "deterministic response") {
      throw new Error(`Kandev ACP text fixture returned ${JSON.stringify(text)}`);
    }
    if (workloadName === "fault" && !failed) {
      throw new Error("Kandev ACP fault fixture did not return a prompt error");
    }
    return {
      prepareMs,
      turnMs,
      stopMs: closeMs,
      closeMs,
      totalMs: performance.now() - totalStarted,
      notifications,
      toolCalls,
      failed,
    };
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        resolve();
        return;
      }
      this.child.once("exit", resolve);
      setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) {
          this.child.kill("SIGTERM");
        }
      }, 1_000).unref();
    });
  }
}

const client = new AcpFixtureClient();
await client.initialize();
const samples = [];
let peakRssBytes = process.memoryUsage().rss;
try {
  for (let index = 0; index < iterations; index += 1) {
    samples.push(await client.run(workload));
    const childRssKiB = Number(execFileSync(
      "ps",
      ["-o", "rss=", "-p", String(client.child.pid)],
      { encoding: "utf8" },
    ).trim());
    const combinedRss = process.memoryUsage().rss +
      (Number.isFinite(childRssKiB) ? childRssKiB * 1024 : 0);
    peakRssBytes = Math.max(peakRssBytes, combinedRss);
  }
} finally {
  await client.close();
}

process.stdout.write(`${JSON.stringify({
  adapter: "kandev-acp-mock",
  upstreamRevision: "5b2cd5954566fddf3ae1136f9a8ec2d12bc81324",
  workload,
  iterations,
  peakRssBytes,
  processCount: 2,
  samples,
})}\n`);
