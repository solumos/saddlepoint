import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import React from "react";
import { render } from "ink";
import { AgentSchema, SessionSchema, PROTOCOL_VERSION, type HarnessEvent, type Snapshot } from "@saddlepoint/protocol";
import { HarnessClient } from "@saddlepoint/client";
import { App } from "../src/app.js";
import { clean } from "../src/navigation.js";

const now = "2026-09-22T10:00:00Z";
const base = { workspace: "/test", permission: {}, budget: {}, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, createdAt: now, updatedAt: now };
const root = AgentSchema.parse({ ...base, id: "r1", logicalId: "root", attempt: 1, sessionId: "s", parentId: null, role: "root", task: "Root assignment", route: "mock", routingSource: "global", status: "completed", output: null, error: null });
const child = AgentSchema.parse({ ...root, id: "c1", logicalId: "child", parentId: "r1", role: "researcher", task: "Child assignment" });
const session = SessionSchema.parse({ ...base, id: "s", title: "Test task", prompt: "Root assignment", profile: "general", routingProfile: "default", status: "completed", rootAgentId: "r1", approvedPlanSessionId: null });

test("task, transcript and hierarchy navigation preserve drafts, scrolling, targeting and decisions", async () => {
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = new PassThrough();
  Object.assign(stdout, { columns: 80, rows: 24, isTTY: true });
  let frame = "";
  let chimes = 0;
  stdout.on("data", (data) => { chimes += (String(data).match(/\u0007/g) ?? []).length; const text = clean(String(data)); if (text.includes("SADDLEPOINT")) frame = text; });
  let listener: ((event: HarnessEvent) => void) | undefined;
  let stateListener: ((state: "open" | "closed" | "error") => void) | undefined;
  const history: HarnessEvent[] = [];
  const snapshot: Snapshot = { protocolVersion: PROTOCOL_VERSION, sessions: [session], agents: [root, child], approvals: [], artifacts: [], lastSequence: 0 };
  const add = (kind: HarnessEvent["kind"], payload: Record<string, unknown>, agentId = "r1", live = false) => {
    const sequence = ++snapshot.lastSequence;
    const event = { id: String(sequence), sequence, kind, payload, agentId, sessionId: "s", createdAt: now, traceId: "s", spanId: agentId, parentSpanId: "s" };
    history.push(event); if (live) listener?.(event);
  };
  for (let n = 0; n < 8; n++) {
    add("model.started", {});
    add("agent.delta", { delta: Array.from({ length: 20 }, (_, line) => `ROOT turn ${n} line ${line}`).join("\n"), messageId: `answer${n}`, phase: "final_answer" });
    add("model.completed", {});
  }
  add("agent.completed", { output: "CHILD RESPONSE" }, "c1");
  const commands: Array<{ id: string; message: string }> = [];
  const decisions: string[] = [];
  let inputResponse: unknown;
  let rejectMessage = true;
  let pageReads = 0;
  let rejectCreation = true;
  const creations: any[] = [];
  const client = {
    snapshot: async () => structuredClone(snapshot),
    subscribe: (_since: number, onEvent: typeof listener, onState: typeof stateListener) => { listener = onEvent; stateListener = onState; queueMicrotask(() => onState?.("open")); return () => {}; },
    rpc: async (method: string, params: { before?: number; sessionId: string }) => {
      if (method === "skills.list") return [{
        name: "legacy-review", source: "codex", path: "/test/.codex/skills/legacy-review/SKILL.md",
        description: "Review changes", scope: "workspace", editable: false,
        digest: "a".repeat(64), precedence: 2, active: true,
      }];
      assert.equal(method, "events.page"); pageReads++;
      const all = history.filter((event) => event.sessionId === params.sessionId && event.sequence < (params.before ?? Infinity));
      const events = all.slice(-6);
      return { events, nextBefore: all.length > events.length ? events[0]!.sequence : null };
    },
    commandAgent: async (id: string, command: { message: string }) => {
      commands.push({ id, message: command.message }); if (rejectMessage) throw new Error("Test send failed");
      const next = { ...child, id: "c2", attempt: 2, output: "CONTINUED CHILD" };
      snapshot.agents.push(next);
      add("agent.steered", { message: command.message }, id, true);
      add("model.started", {}, next.id, true);
      add("agent.completed", { output: next.output }, next.id, true);
      return next;
    },
    createSession: async (input: any) => {
      creations.push(input); if (rejectCreation) throw new Error("Test creation failed");
      const task = { ...session, id: "new-task", rootAgentId: "new-root", title: input.prompt, prompt: input.prompt };
      snapshot.sessions.unshift(task);
      snapshot.agents.push({ ...root, id: "new-root", logicalId: "new-root", sessionId: task.id });
      snapshot.lastSequence++;
      return task;
    },
    skills: HarnessClient.prototype.skills,
    models: async () => ({ routes: [{ route: "mock", displayName: "Mock model", provider: "mock", runtime: "mock" }], checkedAt: now }),
    providers: async () => ({ accounts: Array.from({ length: 30 }, (_, n) => ({ label: `Provider ${n}`, authenticated: true })), models: [] }),
    resolveApproval: async (id: string, _approved: boolean, _execute: boolean, response: unknown) => { inputResponse = response; decisions.push(id); snapshot.approvals = []; add("approval.resolved", {}, "r1", true); },
  } as unknown as HarnessClient;
  const app = render(React.createElement(App, { client, initial: structuredClone(snapshot), initialWorkspace: "/test", initialModels: { routes: [], checkedAt: now }, initialSkills: [] }), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const press = async (key: string, wait = 50) => { stdin.write(key); await delay(wait); };
  try {
    await delay(150);
    assert.match(frame, /ALL TASKS/);
    await press("\r", 200);
    assert.match(frame, /to root ·/);
    assert.match(frame, /ROOT turn 7/);
    assert.ok(frame.split("\n").length <= 24, frame);
    // The composer is always focused: Ctrl+O toggles progress without typing, and Esc keeps the draft.
    await press("root draft");
    await press("\u000f"); assert.match(frame, /Showing all steps/); assert.match(frame, /root draft/); assert.doesNotMatch(frame, /root drafto/);
    await press("\u000f"); assert.doesNotMatch(frame, /Showing all steps/);
    await press("\u001b"); assert.match(frame, /ALL TASKS/); assert.doesNotMatch(frame, /root draft/);
    await press("\r", 200); assert.match(frame, /root draft/);
    for (let n = 0; n < "root draft".length; n++) await press("\u007f", 10);
    await press("/agents"); await press("\r");
    assert.match(frame, /AGENTS/);
    await press("\u001b[B"); await press("\r");
    assert.match(frame, /to researcher ·/);
    assert.match(frame, /CHILD RESPONSE/);
    assert.doesNotMatch(frame, /root draft/);
    await press("child draft");
    await press("\r");
    assert.deepEqual(commands, [{ id: "c1", message: "child draft" }]);
    assert.match(frame, /Test send failed/);
    assert.match(frame, /child draft/);
    rejectMessage = false; await press("\r", 200);
    assert.equal(commands.at(-1)?.id, "c1");
    assert.match(frame, /to researcher ·/);
    assert.match(frame, /CONTINUED CHILD/);
    await press("\u001b");
    assert.match(frame, /AGENTS/);
    // Back restores the previously highlighted Root row.
    await press("\r");
    assert.match(frame, /to root ·/);
    await press("\u001b[5~");
    const held = frame.match(/ROOT turn \d+ line \d+/)?.[0];
    assert.ok(held);
    snapshot.agents[0] = { ...root, status: "running" };
    snapshot.sessions[0] = { ...session, status: "running" };
    add("model.started", {}, "r1", true);
    add("agent.delta", { delta: "NEW LIVE OUTPUT", phase: "final_answer", messageId: "new" }, "r1", true);
    await delay(200);
    assert.ok(frame.includes(held!), frame);
    assert.match(frame, /New output below/);
    await press("\u001b[F");
    assert.match(frame, /NEW LIVE OUTPUT/);
    assert.doesNotMatch(frame, /lines below/);
    await press("\u001b[H", 200);
    assert.ok(pageReads >= 2, "Home loads older history");
    const beforeResize = frame.match(/ROOT turn \d+ line \d+/)?.[0];
    Object.assign(stdout, { columns: 52, rows: 20 }); stdout.emit("resize"); await delay(100);
    assert.match(frame, /to root ·/);
    if (beforeResize) assert.ok(frame.includes(beforeResize));
    await press("held draft");
    snapshot.approvals = [{ id: "approval", sessionId: "s", agentId: "r1", kind: "tool", title: "Allow local write?", detail: {}, status: "pending", response: null, createdAt: now, resolvedAt: null }];
    add("approval.requested", {}, "r1", true); await delay(200);
    assert.match(frame, /1 pending decisions/);
    assert.match(frame, /Allow local write/);
    assert.match(frame, /Enter to review/);
    assert.equal(chimes, 1);
    await press("y"); assert.deepEqual(decisions, [], "typing at popup time cannot approve");
    await press("\u001b"); assert.match(frame, /held draft/);
    add("system.notice", {}, "r1", true); await delay(200);
    assert.equal(chimes, 1, "snapshot refreshes do not repeat the chime");
    assert.doesNotMatch(frame, /DECISIONS ·/);
    for (let n = 0; n < "held draft".length; n++) await press("\u007f", 5);
    await press("/decisions"); await press("\r"); assert.match(frame, /Allow local write/);
    assert.match(frame, /› Approve once/); assert.match(frame, /Reply with guidance/);
    await press("\r", 200); assert.deepEqual(decisions, ["approval"]);
    await press("\u001b");
    snapshot.approvals = [{ id: "question", sessionId: "s", agentId: "c2", kind: "input", title: "Choose a format", detail: { questions: [
      { id: "format", question: "Which format?", options: [{ label: "Markdown", description: "Plain text" }] },
      { id: "title", question: "What title?" },
    ] }, status: "pending", response: null, createdAt: now, resolvedAt: null }];
    add("approval.requested", {}, "c2", true); await delay(200);
    assert.equal(chimes, 2);
    assert.match(frame, /Choose a format/);
    await press("\r"); await press("\r"); assert.match(frame, /Which format/);
    assert.match(frame, /› Markdown — Plain text/); assert.match(frame, /Type my own answer/);
    await press("\r"); assert.match(frame, /What title/);
    await press("Summary"); await press("\r", 200);
    assert.deepEqual(inputResponse, { answers: { format: "Markdown", "Which format?": "Markdown", title: "Summary", "What title?": "Summary" } });
    assert.deepEqual(decisions, ["approval", "question"]);
    assert.match(frame, /to root ·/, "resolved automatic popup returns to the conversation");
    await press("/tasks"); await press("\r");
    assert.match(frame, /ALL TASKS/);
    assert.match(frame, /new task ·/, "tasks view keeps a composer");
    await press("/find nothing-matches"); await press("\r"); assert.match(frame, /No matching tasks/);
    await press("/find"); await press("\r"); await press("\r"); assert.match(frame, /Test task/);
    await press("/new"); await press("\r"); assert.match(frame, /Start a task/);
    assert.equal(commands.length, 2, "navigation never executes an agent command");
    await press("/providers"); await press("\r");
    await press("/output"); await press("\r"); assert.match(frame, /COMMAND RESULT/);
    for (let n = 0; n < 5; n++) await press("\u001b[6~");
    assert.match(frame, /Provider 29/);
    snapshot.approvals = [{ id: "output-decision", sessionId: "s", agentId: "r1", kind: "tool", title: "Review during output", detail: {}, status: "pending", response: null, createdAt: now, resolvedAt: null }];
    add("approval.requested", {}, "r1", true); await delay(200);
    assert.match(frame, /Review during output/); assert.equal(chimes, 3);
    await press("\r"); for (let n = 0; n < 3; n++) await press("\u001b[B");
    await press("\r"); assert.match(frame, /Reply ›/);
    await press("Use a temp dir instead"); await press("\r", 200);
    assert.deepEqual(commands.at(-1), { id: "r1", message: "Use a temp dir instead" }, "reply steers the requesting agent");
    snapshot.approvals = []; add("approval.resolved", {}, "r1", true); await delay(200);
    assert.match(frame, /COMMAND RESULT/);
    await press("\u001b");
    await press("/settings"); await press("\r");
    assert.match(frame, /SETTINGS/);
    await press("\r"); assert.match(frame, /MODEL/);
    await press("\u001b[B"); await press("\r");
    await press("/settings"); await press("\r");
    await press("\u001b[B"); await press("\r");
    assert.match(frame, /SKILLS/);
    assert.match(frame, /\[ \] @legacy-review/);
    await press(" "); assert.match(frame, /\[x\] @legacy-review/);
    await press("\r"); assert.match(frame, /Custom skills: legacy-review/);
    await press("New task draft"); await press("\r");
    assert.match(frame, /Test creation failed/);
    assert.match(frame, /New task draft/);
    rejectCreation = false; await press("\r", 200);
    assert.equal(creations.at(-1).prompt, "New task draft");
    assert.equal(creations.at(-1).routeOverrides.root, "mock");
    assert.deepEqual(creations.at(-1).skills, ["legacy-review"]);
    assert.equal(creations.at(-1).capabilityMode, "custom");
    assert.match(frame, /to root ·/);
    assert.match(frame, /New task draft/);
    Object.assign(stdout, { columns: 120, rows: 30 }); stdout.emit("resize"); await delay(100);
    await press("/agents"); await press("\r");
    assert.match(frame, /AGENTS/); assert.match(frame, /› New task draft/);
    assert.ok(frame.split("\n").length <= 30, frame);
  } finally { app.unmount(); app.cleanup(); stdin.destroy(); stdout.destroy(); }
});
