import { loadConfig } from "./config.js";
import { createWorkflowBridgeServer } from "./server.js";

const config = loadConfig();
const server = createWorkflowBridgeServer(config);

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

  server.close((error) => {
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
