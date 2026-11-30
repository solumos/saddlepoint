import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { PROTOCOL_VERSION } from "@saddlepoint/protocol";
import { HarnessClient, type DaemonConnection } from "@saddlepoint/client";
import { connectOrLaunchDaemon } from "../../../packages/client/src/launch.js";

const execFileAsync = promisify(execFile);

test("terminal launcher starts once, survives its parent, reconnects, and recovers stale discovery", { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-launch-"));
  const previousHome = process.env.SADDLEPOINT_HOME;
  process.env.SADDLEPOINT_HOME = path.join(directory, "state");
  const clients: HarnessClient[] = [];
  try {
    // A real child process, with deterministic HTTP responses and no provider access.
    const daemonEntry = path.join(directory, "daemon.mjs");
    await writeFile(daemonEntry, `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
const server = createServer((req, res) => {
  if (req.url !== '/health' && req.headers.authorization !== 'Bearer test-token') {
    res.writeHead(401).end(); return;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(req.url === '/snapshot'
    ? { protocolVersion: ${PROTOCOL_VERSION}, sessions: [], agents: [], approvals: [], artifacts: [], lastSequence: 0 }
    : { ok: true }));
});
server.listen(Number(value('--port')), '127.0.0.1', () => {
  writeFileSync(path.join(process.env.SADDLEPOINT_HOME, 'daemon.json'), JSON.stringify({
    host: '127.0.0.1', port: server.address().port, token: 'test-token', pid: process.pid,
    protocolVersion: ${PROTOCOL_VERSION}, buildId: 'test'
  }));
  console.log('workspace=' + value('--workspace'));
  console.log('cwd=' + process.cwd());
});
`);
    const launcher = path.join(directory, "launcher.mjs");
    const moduleUrl = import.meta.resolve("@saddlepoint/client/launch");
    await writeFile(launcher, `
import { connectOrLaunchDaemon } from ${JSON.stringify(moduleUrl)};
const client = await connectOrLaunchDaemon(${JSON.stringify({ workspace: directory, daemonEntry })});
console.log(JSON.stringify(client.connection));
`);
    const launched = await Promise.all([0, 1].map(async () => {
      const { stdout } = await execFileAsync(process.execPath, [launcher], { timeout: 10_000 });
      const client = new HarnessClient(JSON.parse(stdout) as DaemonConnection);
      clients.push(client);
      return client;
    }));
    assert.equal(launched[0]!.connection.pid, launched[1]!.connection.pid);
    assert.equal(await launched[0]!.health(), true, "daemon survives both launcher processes");
    const reconnected = await connectOrLaunchDaemon({ workspace: directory, daemonEntry: "/unused" });
    assert.equal(reconnected.connection.pid, launched[0]!.connection.pid);
    assert.equal((await reconnected.snapshot()).lastSequence, 0);
    const logPath = path.join(process.env.SADDLEPOINT_HOME, "daemon.log");
    assert.equal((await stat(logPath)).mode & 0o777, 0o600);
    const log = await readFile(logPath, "utf8");
    assert.ok(log.includes(`workspace=${directory}`));
    assert.ok(log.includes(`cwd=${await realpath(directory)}`));

    const pid = reconnected.connection.pid!;
    process.kill(pid, "SIGTERM");
    while (await reconnected.health()) await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(connectOrLaunchDaemon({ workspace: directory, daemonEntry: path.join(directory, "missing.mjs") }), /exited with 1.*daemon\.log/);
    const restarted = await connectOrLaunchDaemon({ workspace: directory, daemonEntry });
    clients.push(restarted);
    assert.notEqual(restarted.connection.pid, pid);
    assert.equal(await restarted.health(), true);
  } finally {
    for (const client of clients) {
      try { process.kill(client.connection.pid!, "SIGTERM"); } catch { /* Already stopped. */ }
    }
    if (previousHome === undefined) delete process.env.SADDLEPOINT_HOME;
    else process.env.SADDLEPOINT_HOME = previousHome;
    await rm(directory, { recursive: true, force: true });
  }
});
