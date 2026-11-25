#!/usr/bin/env node
import path from "node:path";
import React from "react";
import { render } from "ink";
import { discoverDaemon, HarnessClient } from "@saddlepoint/client";
import { App } from "./app.js";
import { synchronizedOutput } from "./terminal.js";

try {
  const args = process.argv.slice(2);
  const workspaceIndex = args.indexOf("--workspace");
  const workspace = path.resolve(workspaceIndex >= 0
    ? args[workspaceIndex + 1] ?? process.cwd()
    : process.env.SADDLEPOINT_WORKSPACE ?? process.env.INIT_CWD ?? process.cwd());
  const client = new HarnessClient(await discoverDaemon(workspace));
  const [initial, initialModels, initialSkills] = await Promise.all([client.snapshot(), client.models("default"), client.skills().catch(() => [])]);
  render(<App client={client} initial={initial} initialWorkspace={workspace} initialModels={initialModels} initialSkills={initialSkills} />, { stdout: synchronizedOutput(process.stdout) });
} catch (error) {
  process.stderr.write(`Unable to connect to Saddlepoint daemon: ${error instanceof Error ? error.message : String(error)}\nRun 'pnpm dev:daemon' first.\n`);
  process.exitCode = 1;
}
