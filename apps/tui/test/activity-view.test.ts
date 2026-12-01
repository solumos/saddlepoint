import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import React from "react";
import { render } from "ink";
import type { Agent, HarnessEvent, Session } from "@saddlepoint/protocol";
import { applyActivity } from "../src/activity.js";
import { ActiveAgentsBar, TurnActivity } from "../src/activity-view.js";
import { clean } from "../src/navigation.js";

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

test("shows expandable current tool action, task checklist, and running agents strip", async () => {
  const stdout = new PassThrough();
  Object.assign(stdout, { columns: 90, rows: 24, isTTY: false });
  let frame = "";
  stdout.on("data", (chunk) => { frame = clean(String(chunk)); });
  const now = new Date().toISOString();
  const root = {
    id: "r1", logicalId: "root", parentId: null, role: "root", status: "running", createdAt: now, updatedAt: now,
    taskList: [
      { id: "1", step: "Read config", status: "completed", createdAt: now, updatedAt: now },
      { id: "2", step: "Run verification", status: "in_progress", createdAt: now, updatedAt: now },
    ],
  } as unknown as Agent;
  const worker = {
    id: "c1", logicalId: "worker", parentId: "r1", role: "reviewer", status: "running", createdAt: now, updatedAt: now, taskList: [],
  } as unknown as Agent;
  const session = { id: "s", rootAgentId: "r1", status: "running", updatedAt: now } as Session;
  let activities = applyActivity({}, { id: "1", sequence: 1, kind: "model.started", payload: {}, agentId: "r1", sessionId: "s", createdAt: now } as HarnessEvent);
  activities = applyActivity(activities, { id: "2", sequence: 2, kind: "tool.started", payload: { callId: "t2", name: "filesystem.read", input: { path: "src/app.tsx" } }, agentId: "c1", sessionId: "s", createdAt: now } as HarnessEvent);
  activities = applyActivity(activities, { id: "3", sequence: 3, kind: "tool.started", payload: { callId: "t1", name: "shell.exec", input: { command: "pnpm test" } }, agentId: "r1", sessionId: "s", createdAt: now } as HarnessEvent);

  const view = (expanded: boolean) => React.createElement(React.Fragment, null,
    React.createElement(TurnActivity, { session, agents: [root, worker], activities, connection: "open", submitting: false, expanded }),
    React.createElement(ActiveAgentsBar, { hierarchy: [root, worker], selectedLogicalId: "root", activities, pendingApprovals: [], expanded, connection: "open" }),
  );
  const app = render(view(false), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await delay(80);
    assert.match(frame, /Running shell\.exec/);
    assert.match(frame, /shell\.exec: pnpm test/);
    assert.match(frame, /AGENTS · 2 · 2 running/);
    assert.match(frame, /reviewer · filesystem\.read: src\/app\.tsx/);
    assert.doesNotMatch(frame, /Read config/);

    app.rerender(view(true));
    await delay(80);
    assert.match(frame, /Read config/);
    assert.match(frame, /Run verification/);
  } finally { app.unmount(); app.cleanup(); stdout.destroy(); }
});
