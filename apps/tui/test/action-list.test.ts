import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import React from "react";
import { render } from "ink";
import type { ConversationEntry } from "@saddlepoint/client";
import type { HarnessEvent } from "@saddlepoint/protocol";
import { ActionList, buildActionLookup, coalesceStepActions, nextActionMode, type ActionItem, type ActionMode } from "../src/action-list.js";
import { clean } from "../src/navigation.js";

const now = "2026-12-01T00:00:00Z";

test("coalesces tool.started and tool.completed/failed into one action per line with input details", () => {
  const events: HarnessEvent[] = [
    { id: "e1", sequence: 1, kind: "tool.started", payload: { callId: "c1", name: "filesystem.read", input: { path: "src/app.tsx" } }, agentId: "r1", sessionId: "s", createdAt: now, traceId: "s", spanId: "r1", parentSpanId: "s" },
    { id: "e2", sequence: 2, kind: "tool.completed", payload: { callId: "c1", name: "filesystem.read" }, agentId: "r1", sessionId: "s", createdAt: now, traceId: "s", spanId: "r1", parentSpanId: "s" },
    { id: "e3", sequence: 3, kind: "tool.started", payload: { callId: "c2", name: "shell.exec", input: { command: "pnpm test" } }, agentId: "r1", sessionId: "s", createdAt: now, traceId: "s", spanId: "r1", parentSpanId: "s" },
    { id: "e4", sequence: 4, kind: "tool.failed", payload: { callId: "c2", name: "shell.exec", error: "exit code 1" }, agentId: "r1", sessionId: "s", createdAt: now, traceId: "s", spanId: "r1", parentSpanId: "s" },
  ];
  const entries: ConversationEntry[] = [
    { id: "note1", role: "assistant", phase: "commentary", text: "Checking build", createdAt: now },
    { id: "e1", role: "system", phase: "tool", text: "filesystem.read · started", createdAt: now },
    { id: "e2", role: "system", phase: "tool", text: "filesystem.read · completed", createdAt: now },
    { id: "e3", role: "system", phase: "tool", text: "shell.exec · started", createdAt: now },
    { id: "e4", role: "system", phase: "error", text: "shell.exec · failed: exit code 1", createdAt: now },
  ];
  const actions = coalesceStepActions(entries, buildActionLookup(events));
  assert.deepEqual(actions, [
    { id: "note1", kind: "commentary", title: "Checking build", status: "done" },
    { id: "action-c1", kind: "tool", title: "filesystem.read", detail: "src/app.tsx", status: "done" },
    { id: "action-c2", kind: "tool", title: "shell.exec", detail: "pnpm test — exit code 1", status: "failed" },
  ]);
  assert.equal(nextActionMode("compact"), "expanded");
  assert.equal(nextActionMode("expanded"), "collapsed");
  assert.equal(nextActionMode("collapsed"), "compact");
});

test("ActionList renders green/red one-action-per-line rows and supports compact, expanded, and collapsed modes", async () => {
  const stdout = new PassThrough();
  Object.assign(stdout, { columns: 90, rows: 20, isTTY: false });
  let frame = "";
  stdout.on("data", (chunk) => { frame = clean(String(chunk)); });
  const actions: ActionItem[] = [
    { id: "n1", kind: "commentary", title: "Inspecting failure", status: "done" },
    { id: "a1", kind: "tool", title: "filesystem.read", detail: "src/app.tsx", status: "done" },
    { id: "a2", kind: "tool", title: "shell.exec", detail: "pnpm test — exit code 1", status: "failed" },
  ];
  const renderMode = (mode: ActionMode) => React.createElement(ActionList, { actions, mode, spinner: "⠋" });
  const app = render(renderMode("compact"), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  try {
    await delay(50);
    assert.match(frame, /▾ 2 actions · 1 ✓ · 1 ✗/);
    assert.match(frame, /✓ filesystem\.read · src\/app\.tsx/);
    assert.match(frame, /✗ shell\.exec · pnpm test — exit code 1/);
    assert.doesNotMatch(frame, /Inspecting failure/);

    app.rerender(renderMode("expanded"));
    await delay(50);
    assert.match(frame, /⋯ Inspecting failure/);
    assert.match(frame, /Ctrl\+O to collapse/);

    app.rerender(renderMode("collapsed"));
    await delay(50);
    assert.match(frame, /▸ 2 actions · 1 ✓ · 1 ✗ · Ctrl\+O to expand/);
    assert.doesNotMatch(frame, /✓ filesystem\.read/);
    assert.match(frame, /✗ shell\.exec · pnpm test — exit code 1/, "failed action stays visible when collapsed");
  } finally {
    app.unmount();
    app.cleanup();
    stdout.destroy();
  }
});
