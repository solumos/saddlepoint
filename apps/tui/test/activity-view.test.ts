import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import React from "react";
import { render } from "ink";
import type { Agent, Session } from "@saddlepoint/protocol";
import { TurnActivity } from "../src/activity-view.js";

test("renders changing working frames, a completion mark, and a static disconnected state", async () => {
  const stdout = new PassThrough();
  Object.assign(stdout, { columns: 80, rows: 24, isTTY: false });
  let output = "";
  let frames = 0;
  stdout.on("data", (chunk) => { output += String(chunk); frames++; });
  const now = new Date().toISOString();
  const root = { id: "root", role: "root", status: "running", createdAt: now, updatedAt: now } as Agent;
  const session = { id: "session", rootAgentId: "root", status: "running", updatedAt: now } as Session;
  const props = { session, agents: [root], activities: {}, connection: "open" as const, submitting: false };
  const app = render(React.createElement(TurnActivity, props), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await delay(1100);
    assert.match(output, /Working/);
    assert.ok(frames <= 6, `working animation should emit at most 6 frames in 1.1s, got ${frames}`);
    assert.ok(new Set(output.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu)).size >= 2, "working indicator animates");
    output = "";
    app.rerender(React.createElement(TurnActivity, { ...props, session: { ...session, status: "completed" }, agents: [{ ...root, status: "completed" }] }));
    await delay(50);
    assert.match(output, /✓ Turn complete/);
    output = "";
    app.rerender(React.createElement(TurnActivity, { ...props, connection: "reconnecting" }));
    await delay(50);
    assert.match(output, /Connection lost · reconnecting/);
    assert.match(output, /Work may still be running/);
    const disconnected = output;
    await delay(250);
    assert.equal(output, disconnected, "a stale running snapshot must not keep animating while disconnected");
  } finally { app.unmount(); app.cleanup(); stdout.destroy(); }
});
