#!/usr/bin/env node
import path from "node:path";
import { createRequire } from "node:module";
import React from "react";
import { render } from "ink";
import { connectOrLaunchDaemon } from "@saddlepoint/client/launch";
import { App } from "./app.js";
import { synchronizedOutput } from "./terminal.js";

try {
  const args = process.argv.slice(2);
  const workspaceIndex = args.indexOf("--workspace");
  const workspace = path.resolve(workspaceIndex >= 0
    ? args[workspaceIndex + 1] ?? process.cwd()
    : process.env.SADDLEPOINT_WORKSPACE ?? process.env.INIT_CWD ?? process.cwd());
  const client = await connectOrLaunchDaemon({
    workspace,
    daemonEntry: createRequire(import.meta.url).resolve("@saddlepoint/daemon"),
  });
  const [initial, initialModels, initialSkills] = await Promise.all([client.snapshot(), client.models("default"), client.skills().catch(() => [])]);
  render(<App client={client} initial={initial} initialWorkspace={workspace} initialModels={initialModels} initialSkills={initialSkills} />, { stdout: synchronizedOutput(process.stdout) });
} catch (error) {
  process.stderr.write(`Unable to start Saddlepoint: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
