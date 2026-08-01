import { ContextKernel } from "@gamestudioflow/context-kernel";
import { KandevClient } from "@gamestudioflow/kandev-adapter";
import { chmodSync } from "node:fs";
import path from "node:path";

import { ContentAddressedArtifactStore } from "./application/agent-runs/artifact-store.js";
import { HostAgentWorkspaceBoundary } from "./application/agent-runs/workspace-boundary.js";
import { DefaultConversationAttentionPolicy } from "./application/conversations/attention.js";
import { ConversationContextAssembler } from "./application/conversations/context-assembler.js";
import {
  ConversationCasRetentionDeleter,
  ConversationRetentionCollector,
} from "./application/conversations/retention.js";
import { SqliteConversationIndex } from "./application/conversations/sqlite-index.js";
import {
  createBoundedMattermostScheduler,
  KandevMattermostBackend,
} from "./integrations/kandev/mattermost-backend.js";
import { loadConfig } from "./config.js";
import { MattermostAgentBot } from "./features/mattermost/bot.js";
import { MattermostClient } from "./features/mattermost/client.js";
import { AgentRegistry } from "./features/mattermost/agent-registry.js";
import { MattermostConversationControlPlane } from "./features/mattermost/conversation-control.js";
import {
  MattermostCodingConversationSource,
  MattermostConversationSource,
} from "./features/mattermost/conversation-source.js";
import { SqliteMattermostRunStore } from "./features/mattermost/durable-run-store.js";
import {
  OpenAICompatibleRunRouter,
  SingleRepositoryRunRouter,
} from "./features/mattermost/natural-language-parser.js";
import { MattermostRunService } from "./features/mattermost/run-service.js";
import { MattermostIntegrationStore } from "./features/mattermost/store.js";
import { KandevExecutionSupervisor } from "./integrations/kandev/execution-supervisor.js";
import { KandevConnectivitySupervisor } from "./integrations/kandev/connectivity-supervisor.js";
import { createKandevReadinessProbe } from "./integrations/kandev/readiness.js";
import { KandevRunCoordinator } from "./integrations/kandev/run-coordinator.js";
import { createWorkflowBridgeServer } from "./server.js";

// Local workflow state can contain trigger instructions and Agent replies.
// Restrictive creation permissions are set before SQLite opens WAL/SHM files.
process.umask(0o077);
const config = loadConfig();
function secureDeploymentState(): void {
  const database = path.resolve(config.databasePath);
  const directory = path.dirname(database);
  // Repair the known container deployment volume without ever chmodding an
  // arbitrary configured parent such as /tmp or a user's home directory.
  if (directory === "/var/lib/gamestudioflow") {
    chmodSync(directory, 0o700);
  }
  for (const filename of [database, `${database}-wal`, `${database}-shm`]) {
    try {
      chmodSync(filename, 0o600);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
  }
}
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
const kandevConnectivity = new KandevConnectivitySupervisor(kandev);
kandevConnectivity.start();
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
let conversationReadiness: (() => boolean) | undefined;
let mattermostRuns: MattermostRunService<string> | undefined;
let conversationIndex: SqliteConversationIndex | undefined;
let retentionCollector: ConversationRetentionCollector | undefined;
let retentionTimer: ReturnType<typeof setInterval> | undefined;
const mattermostBot = botConfig === undefined ||
  mattermostStore === undefined ||
  mattermostRunStore === undefined
  ? undefined
  : await (async () => {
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
        availability: kandevConnectivity,
        requireFrozenConversation: true,
      });
      mattermostRuns = runs;
      const client = new MattermostClient(config.mattermostUrl, botConfig.token);
      const identity = await client.currentUser();
      const registry = new AgentRegistry([{
        agentId: botConfig.agentId,
        username: botConfig.username,
        allowedChannelIds: botConfig.allowedChannelIds,
        consumerId: `mattermost:${botConfig.agentId}`,
      }]);
      const registered = registry.bindBotUser(botConfig.agentId, identity);
      const channelVisibilityCache = new Map<
        string,
        "public" | "private" | "direct"
      >();
      const channelVisibility = async (
        channelId: string,
      ): Promise<"public" | "private" | "direct"> => {
        const [, channel] = await Promise.all([
          client.getChannelMember(channelId, identity.id),
          client.getChannel(channelId),
        ]);
        if (channel.id !== channelId) {
          throw new Error("Mattermost returned a mismatched channel");
        }
        const visibility = channel.type === "O"
          ? "public" as const
          : channel.type === "P"
            ? "private" as const
            : "direct" as const;
        channelVisibilityCache.set(channelId, visibility);
        return visibility;
      };
      await Promise.all(
        registered.allowedChannelIds.map(channelVisibility),
      );
      mattermostReadiness = async () => {
        const current = await client.currentUser();
        if (
          current.id !== registered.botUserId ||
          current.username.toLowerCase() !== registered.username
        ) return false;
        try {
          await Promise.all(
            registered.allowedChannelIds.map(channelVisibility),
          );
          return true;
        } catch (error) {
          for (const channelId of registered.allowedChannelIds) {
            channelVisibilityCache.delete(channelId);
          }
          throw error;
        }
      };
      conversationIndex = new SqliteConversationIndex(config.databasePath, {
        participationLeaseMs: botConfig.participationLeaseMs,
      });
      const source = new MattermostCodingConversationSource(
        new MattermostConversationSource(client),
      );
      const assembler = new ConversationContextAssembler(
        source,
        artifacts,
        conversationIndex,
      );
      const conversation = new MattermostConversationControlPlane(
        conversationIndex,
        assembler,
        new DefaultConversationAttentionPolicy(),
        {
          agentId: registered.agentId,
          botUsername: registered.username,
          botUserId: registered.botUserId ?? identity.id,
          baseConsumerId: registered.consumerId,
          allowedUserIds: new Set(botConfig.allowedUserIds),
          allowedChannelIds: new Set(registered.allowedChannelIds),
          channelVisibility,
          indexedChannelVisibility: (channelId) =>
            channelVisibilityCache.get(channelId),
        },
      );
      retentionCollector = new ConversationRetentionCollector(
        conversationIndex,
        new ConversationCasRetentionDeleter(artifacts),
      );
      const runRouter = botConfig.naturalLanguage === undefined
        ? new SingleRepositoryRunRouter()
        : new OpenAICompatibleRunRouter(botConfig.naturalLanguage);
      const bot = new MattermostAgentBot(
        botConfig,
        client,
        mattermostStore,
        runs,
        runRouter,
        conversation,
      );
      conversationReadiness = () => {
        for (const channelId of registered.allowedChannelIds) {
          conversationIndex?.latestSequence("mattermost", channelId);
        }
        return bot.conversationReady();
      };
      return bot;
    })();
secureDeploymentState();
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
  ...(conversationReadiness === undefined
    ? {}
    : { conversation: conversationReadiness }),
  summaryRuntime: config.mattermostSummary.status,
}, {
  ...(mattermostBot === undefined
    ? {}
    : { mattermostAction: (body: unknown) => mattermostBot.handleAction(body) }),
});

try {
  await supervisor.start();
  await mattermostBot?.start();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  if (retentionCollector !== undefined) {
    const collect = async (): Promise<void> => {
      try {
        const receipt = await retentionCollector?.collect(
          new Date().toISOString(),
        );
        if (receipt !== undefined && receipt.failed > 0) {
          console.warn(JSON.stringify({
            event: "conversation_retention_objects_deferred",
            failed: receipt.failed,
            inspected: receipt.inspected,
          }));
        }
      } catch (error) {
        console.warn(JSON.stringify({
          event: "conversation_retention_sweep_failed",
          message: error instanceof Error ? error.message : String(error),
        }));
      }
    };
    void collect();
    retentionTimer = setInterval(() => void collect(), 60 * 60 * 1_000);
  }
} catch (error) {
  if (retentionTimer !== undefined) clearInterval(retentionTimer);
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
  kandevConnectivity.close();
  await Promise.allSettled([supervisor.shutdown()]);
  mattermostRunStore?.close();
  mattermostStore?.close();
  conversationIndex?.close();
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
  if (retentionTimer !== undefined) clearInterval(retentionTimer);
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
  kandevConnectivity.close();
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
    conversationIndex?.close();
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
