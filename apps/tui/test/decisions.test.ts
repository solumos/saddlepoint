import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import React from "react";
import { render } from "ink";
import type { Approval } from "@saddlepoint/protocol";
import { approvalBody } from "../src/approval.js";
import { Decisions } from "../src/decisions.js";
import { clean } from "../src/navigation.js";

const request = (detail: Record<string, unknown>, kind: Approval["kind"] = "tool"): Approval => ({
  id: "approval", sessionId: "session", agentId: "agent", kind, title: "Allow shell.exec", detail,
  status: "pending", response: null, createdAt: "now", resolvedAt: null,
});

test("approval summaries expose commands, file changes, permissions, merge targets and missing details", () => {
  const command = approvalBody(request({ name: "shell.exec", input: { command: "pnpm test", timeoutMs: 1000 }, reason: "Verify the fix" }), "/work");
  assert.match(command, /^Command: pnpm test/);
  assert.match(command, /Tool: shell.exec/);
  assert.match(command, /timeoutMs[\s\S]*1000/);
  assert.match(command, /Working directory: \/work/);
  assert.match(command, /Why approval is needed: Verify the fix/);
  assert.match(approvalBody(request({ command: ["echo", "two words"], cwd: "/actual" }), "/other"), /"two words"[\s\S]*Working directory: \/actual/);
  assert.match(approvalBody(request({ toolName: "Edit", input: { file_path: "/work/app.ts", old_string: "before", new_string: "after" } })), /File: \/work\/app.ts[\s\S]*before[\s\S]*after/);
  assert.match(approvalBody(request({ fileChanges: { "/work/app.ts": { type: "update", unified_diff: "-before\n+after" } } })), /File changes:[\s\S]*app.ts[\s\S]*before/);
  assert.match(approvalBody(request({ permissions: { network: { enabled: true } } }, "authority")), /Permissions requested:[\s\S]*network/);
  assert.match(approvalBody(request({ branch: "feature", sourceWorkspace: "/branch", targetWorkspace: "/main" })), /Branch: feature[\s\S]*Merge from: \/branch[\s\S]*Merge into: \/main/);
  assert.match(approvalBody(request({ plan: "Update the app" }, "plan")), /Plan to execute: Update the app[\s\S]*new session/);
  assert.match(approvalBody(request({ requestKind: "file", itemId: "opaque" })), /File paths and diff were not supplied/);
  assert.match(approvalBody(request({})), /No action details were supplied/);
});

test("approval selection is immediately active, scoped, scrollable and bounded at narrow and wide sizes", async () => {
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = new PassThrough();
  Object.assign(stdout, { columns: 52, rows: 20, isTTY: false });
  let frame = "";
  stdout.on("data", (data) => { frame = clean(String(data)); });
  const approval = request({ name: "shell.exec", input: { command: "pnpm test" }, cwd: "/work", reason: "Verify the fix" });
  const resolved: unknown[] = [];
  let fail = true;
  const props = { approvals: [approval], agents: [], sessions: [], height: 16, inspect() {}, close() {}, async reply() {},
    async resolve(item: Approval, approved: boolean, response?: unknown, always?: boolean) {
      if (fail) throw new Error("Daemon disconnected; try again");
      resolved.push([item.id, approved, response, always]);
    },
  };
  const app = render(React.createElement(Decisions, props), { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { stdin.write(key); await delay(60); };
  try {
    await delay(100);
    assert.match(frame, /Command: pnpm test/);
    assert.match(frame, /› Approve once/);
    assert.doesNotMatch(frame, /Enter to review/);
    assert.ok(frame.trimEnd().split("\n").length <= 16, frame);
    await press("\u001b[6~"); assert.match(frame, /Verify the fix/);
    await press("\r");
    assert.match(frame, /Daemon disconnected/);
    assert.deepEqual(resolved, []);
    await press("\u001b[B");
    assert.match(frame, /› Approve \+ skip task prompts/);
    assert.match(frame, /ALL agents in this[\s\S]*task\. Required approvals still apply/);
    fail = false; await press("\r");
    assert.deepEqual(resolved, [["approval", true, undefined, true]]);
    await press("d"); assert.match(frame, /"name": "shell.exec"/);
    await press("d"); assert.match(frame, /Command: pnpm test/);
    Object.assign(stdout, { columns: 100, rows: 30 });
    app.rerender(React.createElement(Decisions, { ...props, height: 26 }));
    await delay(100);
    assert.match(frame, /Why approval is needed: Verify the fix/);
    assert.ok(frame.trimEnd().split("\n").length <= 26, frame);
    const question = request({ questions: [{ id: "format", question: "Choose a format", options: Array.from({ length: 12 }, (_, n) => ({ label: `Format ${n}` })) }] }, "input");
    app.rerender(React.createElement(Decisions, { ...props, approvals: [{ ...question, id: "question" }] }));
    await delay(100);
    assert.match(frame, /› Format 0/);
    for (let n = 0; n < 11; n++) await press("\u001b[B");
    assert.match(frame, /› Format 11/);
    assert.ok(frame.trimEnd().split("\n").length <= 16, frame);
    await press("\r");
    assert.deepEqual(resolved.at(-1), ["question", true, { answers: { format: "Format 11", "Choose a format": "Format 11" } }, false]);
  } finally { app.unmount(); app.cleanup(); stdin.destroy(); stdout.destroy(); }
});
