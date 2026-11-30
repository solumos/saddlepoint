import { spawn } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { lock } from "proper-lockfile";
import { PROTOCOL_VERSION } from "@saddlepoint/protocol";
import { discoverDaemon, HarnessClient } from "./index.js";

export async function connectOrLaunchDaemon(options: {
  workspace: string;
  daemonEntry: string;
  buildId?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<HarnessClient> {
  const { workspace, daemonEntry, buildId } = options;
  const stateDirectory = path.resolve(process.env.SADDLEPOINT_HOME ?? path.join(workspace, ".saddlepoint"));
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  // Serialize discovery and startup across terminal and desktop clients.
  const release = await lock(stateDirectory, {
    lockfilePath: path.join(stateDirectory, "daemon-start.lock"),
    retries: { retries: 310, minTimeout: 100, maxTimeout: 100 },
    stale: 10_000,
  });
  try {
    let existing: HarnessClient | undefined;
    try {
      const candidate = new HarnessClient(await discoverDaemon(workspace));
      if (await candidate.health()) existing = candidate;
    } catch {
      // Missing or stale discovery file; launch below.
    }
    if (existing) {
      if (existing.connection.protocolVersion === PROTOCOL_VERSION
        && (buildId === undefined || existing.connection.buildId === buildId)) {
        await existing.snapshot();
        return existing;
      }
      // Only the authenticated daemon may be stopped, never a possibly reused PID.
      await existing.rpc("daemon.shutdown");
      for (let attempt = 0; attempt < 50 && await existing.health(); attempt += 1) await delay(100);
      if (await existing.health()) throw new Error("The incompatible Saddlepoint daemon did not stop");
    }

    const logPath = path.join(stateDirectory, "daemon.log");
    const log = await open(logPath, "a", 0o600);
    const args = [daemonEntry, "--workspace", workspace, "--port", "0"];
    if (buildId !== undefined) args.push("--build-id", buildId);
    const child = spawn(process.execPath, args, {
      cwd: workspace,
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
      env: options.env ?? process.env,
    });
    let daemonExit: string | undefined;
    child.once("error", (error) => { daemonExit = error.message; });
    child.once("exit", (code, signal) => { daemonExit = `exited with ${signal ?? code ?? "unknown status"}`; });
    child.unref();
    await log.close();
    for (let attempt = 0; attempt < 300; attempt += 1) {
      await delay(100);
      if (daemonExit) break;
      try {
        const candidate = new HarnessClient(await discoverDaemon(workspace));
        if (candidate.connection.pid === child.pid && await candidate.health()) return candidate;
      } catch {
        // Keep waiting for the daemon state file.
      }
    }
    if (!daemonExit) child.kill("SIGTERM");
    throw new Error(`Unable to launch the Saddlepoint daemon${daemonExit ? `: ${daemonExit}` : " within 30 seconds"}. See ${logPath}`);
  } finally {
    await release();
  }
}
