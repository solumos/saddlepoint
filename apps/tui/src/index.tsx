#!/usr/bin/env node
import { createRequire } from "node:module";
import React from "react";
import { render } from "ink";
import { connectOrLaunchDaemon } from "@saddlepoint/client/launch";
import { App } from "./app.js";
import { CLI_HELP, parseCliArgs, resolveModelRoute, resolveResumeSession, runPrintMode } from "./cli.js";
import { synchronizedOutput } from "./terminal.js";

try {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(CLI_HELP);
    process.exit(0);
  }
  const client = await connectOrLaunchDaemon({
    workspace: options.workspace,
    daemonEntry: createRequire(import.meta.url).resolve("@saddlepoint/daemon"),
  });
  const [initial, initialModels, initialSkills] = await Promise.all([
    client.snapshot(),
    client.models("default"),
    client.skills().catch(() => []),
  ]);
  const initialRoute = resolveModelRoute(options.model, initialModels);

  if (options.print && options.prompt) {
    process.exitCode = await runPrintMode(client, {
      prompt: options.prompt,
      workspace: options.workspace,
      route: initialRoute,
    });
  } else {
    const resumed = resolveResumeSession(initial.sessions, options);
    render(
      <App
        client={client}
        initial={initial}
        initialWorkspace={options.workspace}
        initialModels={initialModels}
        initialSkills={initialSkills}
        initialSessionId={resumed?.id}
        initialRoute={initialRoute}
      />,
      { stdout: synchronizedOutput(process.stdout), exitOnCtrlC: false },
    );
  }
} catch (error) {
  process.stderr.write(`Unable to start Saddlepoint: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
