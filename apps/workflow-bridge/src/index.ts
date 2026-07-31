import { ContextKernel } from "@gamestudioflow/context-kernel";
import { KandevClient } from "@gamestudioflow/kandev-adapter";

import { ContentAddressedArtifactStore } from "./application/agent-runs/artifact-store.js";
import { HostAgentWorkspaceBoundary } from "./application/agent-runs/workspace-boundary.js";
import {
  createBoundedMattermostScheduler,
  KandevMattermostBackend,
} from "./integrations/kandev/mattermost-backend.js";
import { loadConfig } from "./config.js";
import { MattermostAgentBot } from "./features/mattermost/bot.js";
import { MattermostClient } from "./features/mattermost/client.js";
import { SqliteMattermostRunStore } from "./features/mattermost/durable-run-store.js";
import {
  OpenAICompatibleRunRouter,
  SingleRepositoryRunRouter,
} from "./features/mattermost/natural-language-parser.js";
import { MattermostRunService } from "./features/mattermost/run-service.js";
import { MattermostIntegrationStore } from "./features/mattermost/store.js";
import { KandevExecutionSupervisor } from "./integrations/kandev/execution-supervisor.js";
import { createKandevReadinessProbe } from "./integrations/kandev/readiness.js";
import { KandevRunCoordinator } from "./integrations/kandev/run-coordinator.js";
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
const coordinator = new KandevRunCoordinator(kernel, kandev, artifacts, {
  workspaceBoundary: new HostAgentWorkspaceBoundary(
    config.agentWorkspaceRoot,
    config.bridgeControlRoot,
  ),
});
const botConfig = config.mattermostBot;
const mattermostStore = botConfig === undefined
  ? undefined
  : new MattermostIntegrationStore(config.databasePath);
const mattermostRunStore = botConfig === undefined
  ? undefined
  : new SqliteMattermostRunStore(config.databasePath);
let mattermostReadiness: (() => Promise<boolean>) | undefined;
let mattermostRuns: MattermostRunService<string> | undefined;
const mattermostBot = botConfig === undefined ||
  mattermostStore === undefined ||
  mattermostRunStore === undefined
  ? undefined
  : (() => {
      const runtime = new KandevMattermostBackend(kernel, coordinator, {
        agentWorkspaceRoot: config.agentWorkspaceRoot,
        bridgeControlRoot: config.bridgeControlRoot,
        workspaceId: botConfig.workspaceId,
        workflowId: botConfig.workflowId,
        workflowStepId: botConfig.workflowStepId,
        agentProfileId: config.kandevAgentProfileId,
        executorId: botConfig.executorId,
        executorProfileId: botConfig.executorProfileId,
      });
      const repositories = Object.fromEntries(
        botConfig.repositories.map((repository) => [
          repository.alias,
          repository.path,
        ]),
      );
      const runs = new MattermostRunService(kernel, runtime, repositories, {
        agent: {
          adapterId: "kandev",
          tool: "codex",
          profile: config.kandevAgentProfileId,
        },
        timeoutMs: botConfig.runTimeoutMs,
        store: mattermostRunStore,
        schedule: createBoundedMattermostScheduler(
          botConfig.maxConcurrentRuns,
        ),
      });
      mattermostRuns = runs;
      const client = new MattermostClient(config.mattermostUrl, botConfig.token);
      mattermostReadiness = async () =>
        (await client.currentUser()).username.toLowerCase() ===
          botConfig.username.toLowerCase();
      const runRouter = botConfig.naturalLanguage === undefined
        ? new SingleRepositoryRunRouter()
        : new OpenAICompatibleRunRouter(botConfig.naturalLanguage);
      return new MattermostAgentBot(
        botConfig,
        client,
        mattermostStore,
        runs,
        runRouter,
      );
    })();
const supervisor = new KandevExecutionSupervisor(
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
  {
    isRecoveryClaimed: (execution) => {
      const record = mattermostRunStore?.getByRunId(execution.runId);
      return record !== undefined && (
        record.phase === "queued" ||
        record.phase === "starting" ||
        record.phase === "running" ||
        record.phase === "cancelling"
      );
    },
  },
);
const server = createWorkflowBridgeServer(config, {
  contextKernel: () => kernel.healthCheck(),
  kandev: createKandevReadinessProbe(
    kandev,
    config.kandevAgentProfileId,
  ),
  ...(mattermostReadiness === undefined
    ? {}
    : { mattermost: mattermostReadiness }),
}, {
  ...(mattermostBot === undefined
    ? {}
    : { mattermostAction: (body: unknown) => mattermostBot.handleAction(body) }),
});

try {
  await supervisor.start();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  await mattermostBot?.start();
} catch (error) {
  mattermostBot?.close();
  const serverStopped = server.listening
    ? new Promise<void>((resolve) => {
        server.close(() => resolve());
      })
    : Promise.resolve();
  await Promise.allSettled([
    serverStopped,
    mattermostBot?.drain() ?? Promise.resolve(),
  ]);
  await Promise.allSettled([
    mattermostRuns?.shutdown("workflow_bridge_startup_failed") ??
      Promise.resolve(),
  ]);
  await Promise.allSettled([supervisor.shutdown()]);
  mattermostRunStore?.close();
  mattermostStore?.close();
  kernel.close();
  throw error;
}

console.info(
  JSON.stringify({
    event: "server_started",
    host: config.host,
    mattermost_bot: mattermostBot === undefined ? "disabled" : "connected",
    port: config.port,
    service: "workflow-bridge",
  }),
);

let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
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

  mattermostBot?.close();
  const serverStopped = server.listening
    ? new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      })
    : Promise.resolve();
  const ingressResults = await Promise.allSettled([
    serverStopped,
    mattermostBot?.drain() ?? Promise.resolve(),
  ]);
  const runResults = await Promise.allSettled([
    mattermostRuns?.shutdown("workflow_bridge_shutdown") ?? Promise.resolve(),
  ]);
  const supervisorResults = await Promise.allSettled([
    supervisor.shutdown(),
  ]);
  const results = [
    ...ingressResults,
    ...runResults,
    ...supervisorResults,
  ];
  try {
    mattermostRunStore?.close();
    mattermostStore?.close();
    kernel.close();
  } finally {
    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length > 0) {
      console.error(JSON.stringify({
        event: "server_stop_failed",
        message: failures.map((failure) =>
          failure.reason instanceof Error
            ? failure.reason.message
            : String(failure.reason)
        ).join("; "),
        service: "workflow-bridge",
      }));
      process.exitCode = 1;
    }
  }
}

process.once("SIGINT", (signal) => void shutdown(signal));
process.once("SIGTERM", (signal) => void shutdown(signal));
