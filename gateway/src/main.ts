// Entry point.
import { loadConfig } from "./config.ts";
import { Gateway } from "./gateway.ts";
import { agentsListener, healthListener } from "./server.ts";
import { uiListener } from "./ui.ts";

const config = loadConfig();
const gateway = new Gateway(config);
gateway.start();
const servers = [agentsListener(gateway, config.tlsDir).listen(config.agentsPort), healthListener(gateway).listen(config.healthPort)];
if (config.ui) servers.push(uiListener(gateway, config.ui.login).listen(config.ui.port));
console.log(`gateway ready: agents on ${config.agentsPort}, health on ${config.healthPort}${config.ui ? `, page on ${config.ui.port}` : ""}`);

function stop(): void {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  gateway.close();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
