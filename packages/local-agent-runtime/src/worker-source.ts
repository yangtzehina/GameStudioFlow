export const SCRIPTED_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const pendingTools = new Map();
let nextToolRequest = 1;

parentPort.on("message", (message) => {
  if (!message || message.type !== "tool_result") return;
  const pending = pendingTools.get(message.requestId);
  if (!pending) return;
  pendingTools.delete(message.requestId);
  if (message.ok) pending.resolve(message.result);
  else pending.reject(new Error(message.error));
});

function callTool(step, index) {
  const requestId = nextToolRequest++;
  return new Promise((resolve, reject) => {
    pendingTools.set(requestId, { resolve, reject });
    parentPort.postMessage({
      type: "tool_call",
      requestId,
      callId: step.callId || "call_" + (index + 1),
      name: step.name,
      arguments: step.arguments,
    });
  });
}

async function main() {
  parentPort.postMessage({ type: "started" });
  for (let index = 0; index < workerData.steps.length; index += 1) {
    const step = workerData.steps[index];
    parentPort.postMessage({ type: "provider_cycle", index, kind: step.kind });
    if (step.kind === "delay") {
      await new Promise((resolve) => setTimeout(resolve, step.ms));
    } else if (step.kind === "tool") {
      await callTool(step, index);
    } else if (step.kind === "text") {
      parentPort.postMessage({ type: "text", text: step.text });
    } else if (step.kind === "error") {
      throw new Error(step.message);
    } else {
      throw new Error("Unsupported scripted step: " + String(step.kind));
    }
  }
  parentPort.postMessage({ type: "done" });
  parentPort.close();
}

main().catch((error) => {
  parentPort.postMessage({
    type: "failed",
    message: error instanceof Error ? error.message : String(error),
  });
  parentPort.close();
});
`;
