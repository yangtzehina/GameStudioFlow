import { ContextKernel } from "@gamestudioflow/context-kernel";
import { KandevClient } from "@gamestudioflow/kandev-adapter";

import { M1ExecutionSupervisor } from "./application/m1-execution-supervisor.js";
import {
  HostAgentWorkspaceBoundary,
  M1RunCoordinator,
} from "./application/m1-run-coordinator.js";
import { ContentAddressedArtifactStore } from "./artifact-store.js";
import { loadConfig } from "./config.js";
import { createKandevReadinessProbe } from "./readiness.js";
import { createWorkflowBridgeServer } from "./server.js";

const config = loadConfig();
const kernel = new ContextKernel(config.databasePath);
const artifacts = new ContentAddressedArtifactStore(
  config.artifactDirectory,
);
const kandev = new KandevClient({
  baseUrl: config.kandevUrl,
  requestTimeoutMs: config.kandevRequestTimeoutMs,
  ...(config.kandevToken === undefined
    ? {}
    : { token: config.kandevToken }),
});
const coordinator = new M1RunCoordinator(kernel, kandev, artifacts, {
  workspaceBoundary: new HostAgentWorkspaceBoundary(
    config.agentWorkspaceRoot,
    config.bridgeControlRoot,
  ),
});
const supervisor = new M1ExecutionSupervisor(
  kernel,
  coordinator,
  {
    connect: async () => {
      await kandev.connect();
    },
    resume: async (execution) => {
      await kandev.connect();
      await kandev.subscribeTask(execution.externalTaskId);
      await kandev.subscribeSession(execution.externalSessionId);
    },
    close: () => {
      kandev.close("workflow-bridge recovery supervisor closed");
    },
  },
);
const server = createWorkflowBridgeServer(config, {
  contextKernel: () => kernel.healthCheck(),
  kandev: createKandevReadinessProbe(
    kandev,
    config.kandevAgentProfileId,
  ),
});

try {
  await supervisor.start();
} catch (error) {
  supervisor.close();
  kernel.close();
  throw error;
}

server.listen(config.port, config.host, () => {
  console.info(
    JSON.stringify({
      event: "server_started",
      host: config.host,
      port: config.port,
      service: "workflow-bridge",
    }),
  );
});

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  console.info(
    JSON.stringify({
      event: "server_stopping",
      service: "workflow-bridge",
      signal,
    }),
  );

  supervisor.close();
  server.close((error) => {
    kernel.close();
    if (error) {
      console.error(
        JSON.stringify({
          event: "server_stop_failed",
          message: error.message,
          service: "workflow-bridge",
        }),
      );
      process.exitCode = 1;
    }
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
