#!/usr/bin/env node
import { loadConfig, resolveStateDirectory } from "@saddlepoint/core";
import { argumentValue, resolveDaemonWorkspace } from "./launch.js";
import { DaemonServer } from "./server.js";

const args = process.argv.slice(2);
const workspace = resolveDaemonWorkspace(args, process.env, process.cwd());
const { config, path: configPath } = await loadConfig(workspace, argumentValue(args, "--config"));
const port = argumentValue(args, "--port");
const portOverride = port === undefined ? undefined : Number(port);
if (portOverride !== undefined && (!Number.isInteger(portOverride) || portOverride < 0 || portOverride > 65_535)) {
  throw new Error("--port must be an integer from 0 through 65535");
}
const server = new DaemonServer({
  config,
  configPath,
  stateDirectory: resolveStateDirectory(workspace),
  workspace,
  portOverride,
  buildId: argumentValue(args, "--build-id") ?? "standalone",
});
const address = await server.start();
process.stdout.write(`Saddlepoint daemon listening on http://${address.host}:${address.port}\n`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void server.stop().finally(() => process.exit(0)));
}
