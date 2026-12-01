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
const root = AgentSchema.parse({
  ...base, id: "r1", logicalId: "root", attempt: 1, sessionId: "s", parentId: null, role: "root",
  task: "Root assignment", route: "mock", routingSource: "global",
  routingDecision: { selected: "mock", source: "global", capabilities: ["text"], reasoning: "high" },
  taskList: [{ id: "t1", step: "Inspect codebase", status: "completed", createdAt: now, updatedAt: now }, { id: "t2", step: "Run tests", status: "in_progress", createdAt: now, updatedAt: now }],
  status: "completed", output: null, error: null,
});
const child = AgentSchema.parse({ ...root, id: "c1", logicalId: "child", parentId: "r1", role: "researcher", task: "Child assignment", taskList: [] });
const session = SessionSchema.parse({ ...base, id: "s", title: "Test task", prompt: "Root assignment", profile: "general", routingProfile: "default", status: "completed", rootAgentId: "r1", approvedPlanSessionId: null });

test("conversation-first landing, resume/agents overlays, expandable live progress, shortcuts, and decisions", async () => {
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = new PassThrough();
  Object.assign(stdout, { columns: 90, rows: 26, isTTY: true });
  let frame = "";
  let allOutput = "";
  let chimes = 0;
  stdout.on("data", (data) => {
    const raw = String(data);
    chimes += (raw.match(/\u0007/g) ?? []).length;
    const text = clean(raw);
    if (text.trim()) { frame = text; allOutput += `\n${text}`; }
  });

  let listener: ((event: HarnessEvent) => void) | undefined;
  let stateListener: ((state: "open" | "closed" | "error") => void) | undefined;
  const history: HarnessEvent[] = [];
  const snapshot: Snapshot = { protocolVersion: PROTOCOL_VERSION, sessions: [session], agents: [root, child], approvals: [], artifacts: [], lastSequence: 0 };
  const add = (kind: HarnessEvent["kind"], payload: Record<string, unknown>, agentId = "r1", live = false) => {
    const sequence = ++snapshot.lastSequence;
    const event = { id: String(sequence), sequence, kind, payload, agentId, sessionId: "s", createdAt: now, traceId: "s", spanId: agentId, parentSpanId: "s" };
    history.push(event);
    if (live) listener?.(event);
  };
  for (let n = 0; n < 4; n++) {
    add("model.started", {});
    add("tool.started", { name: "shell.exec", callId: `call-${n}`, input: { command: `echo step-${n}` } });
    add("tool.completed", { name: "shell.exec", callId: `call-${n}` });
    add("agent.delta", { delta: `ROOT turn ${n} response`, messageId: `answer${n}`, phase: "final_answer" });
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
  let savedDefault = "mock";
  let automaticRouting = true;
  let configWrites = 0;

  const client = {
    snapshot: async () => structuredClone(snapshot),
    subscribe: (_since: number, onEvent: typeof listener, onState: typeof stateListener) => {
      listener = onEvent; stateListener = onState;
      queueMicrotask(() => onState?.("open"));
      return () => {};
    },
    rpc: async (method: string, params: { before?: number; sessionId: string }) => {
      if (method === "config.get") {
        return {
          config: {
            routes: { mock: { provider: "mock", runtime: "mock", model: "mock" }, claude: { provider: "anthropic", runtime: "claude", model: "sonnet" } },
            profiles: { default: { defaultRoute: savedDefault, automaticRouting } },
          },
          routing: { enabled: true },
        };
      }
      if (method === "config.update") {
        savedDefault = (params as any).config.profiles.default.defaultRoute;
        configWrites++;
        return { path: "/test/saddlepoint.yaml" };
      }
      if (method === "skills.list") {
        return [{
          name: "legacy-review", source: "codex", path: "/test/.codex/skills/legacy-review/SKILL.md",
          description: "Review changes", scope: "workspace", editable: false,
          digest: "a".repeat(64), precedence: 2, active: true,
        }];
      }
      assert.equal(method, "events.page");
      pageReads++;
      const all = history.filter((event) => event.sessionId === params.sessionId && event.sequence < (params.before ?? Infinity));
      const events = all.slice(-6);
      return { events, nextBefore: all.length > events.length ? events[0]!.sequence : null };
    },
    commandAgent: async (id: string, command: { message: string }) => {
      commands.push({ id, message: command.message });
      if (rejectMessage) throw new Error("Test send failed");
      const next = { ...child, id: "c2", attempt: 2, output: "CONTINUED CHILD" };
      snapshot.agents.push(next);
      add("agent.steered", { message: command.message }, id, true);
      add("model.started", {}, next.id, true);
      add("agent.completed", { output: next.output }, next.id, true);
      return next;
    },
    createSession: async (input: any) => {
      creations.push(input);
      if (rejectCreation) throw new Error("Test creation failed");
      const task = { ...session, id: "new-task", rootAgentId: "new-root", title: input.prompt, prompt: input.prompt };
      snapshot.sessions.unshift(task);
      snapshot.agents.push({ ...root, id: "new-root", logicalId: "new-root", sessionId: task.id, taskList: [] });
      snapshot.lastSequence++;
      return task;
    },
    skills: HarnessClient.prototype.skills,
    models: async () => ({
      routes: [
        { route: "mock", displayName: "Mock model", provider: "mock", runtime: "mock", source: "configured", templateRoute: "mock", model: "mock" },
        { route: "claude", displayName: "Claude", provider: "anthropic", runtime: "claude", source: "configured", templateRoute: "claude", model: "sonnet", isDefault: true },
      ],
      checkedAt: now,
    }),
    providers: async () => ({ accounts: Array.from({ length: 30 }, (_, n) => ({ label: `Provider ${n}`, authenticated: true })), models: [] }),
    resolveApproval: async (id: string, _approved: boolean, _execute: boolean, response: unknown) => {
      inputResponse = response;
      decisions.push(id);
      snapshot.approvals = [];
      add("approval.resolved", {}, "r1", true);
    },
  } as unknown as HarnessClient;

  const app = render(
    React.createElement(App, {
      client,
      initial: structuredClone(snapshot),
      initialWorkspace: "/test",
      initialModels: { routes: [], checkedAt: now },
      initialSkills: [],
    }),
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  const press = async (key: string, wait = 60) => { stdin.write(key); await delay(wait); };

  try {
    await delay(150);
    // 1. Conversation-first landing: full-screen welcome banner + ready composer (never duplicated!)
    assert.match(frame, /SADDLEPOINT/);
    assert.equal((frame.match(/SADDLEPOINT/g) ?? []).length, 1, "welcome banner renders once");
    assert.ok(frame.split("\n").length >= 24, `welcome view fills terminal height (${frame.split("\n").length} lines)`);
    assert.match(frame, /new chat ·/);
    assert.match(frame, /contained/);

    // 2. Shift+Tab cycles approval modes cleanly
    await press("\u001b[Z");
    assert.match(frame, /ask all/);
    await press("\u001b[Z");
    assert.match(frame, /always approve/);
    await press("\u001b[Z");
    assert.match(frame, /contained/);

    // 3. /help overlay opens and closes cleanly
    await press("/help"); await press("\r");
    assert.match(frame, /SADDLEPOINT SHORTCUTS/);
    await press("\u001b");
    assert.doesNotMatch(frame, /SADDLEPOINT SHORTCUTS/);

    // 4. /resume opens searchable session picker and enters session
    await press("/resume"); await press("\r");
    assert.match(frame, /RESUME SESSION/);
    assert.match(frame, /Test task/);
    await press("\r", 200);
    assert.match(frame, /to root ·/);
    assert.match(frame, /mock · high thinking · \/route/);
    // ActiveAgentsBar is immediately visible because the session has Root + researcher!
    assert.match(frame, /AGENTS · 2/);
    assert.match(frame, /researcher/);
    assert.match(allOutput, /ROOT turn 3 response/);

    // 5. /route displays routing explanation and Esc closes it
    await press("/route"); await press("\r");
    assert.match(frame, /Routing · root/);
    assert.match(frame, /Source: global/);
    await press("\u001b");

    // 6. Live progress with current action + Ctrl+O expand without typing "o" into draft
    await press("root draft");
    snapshot.agents[0] = { ...root, status: "running" };
    snapshot.sessions[0] = { ...session, status: "running" };
    add("model.started", {}, "r1", true);
    add("tool.started", { name: "shell.exec", callId: "live-1", input: { command: "pnpm test" } }, "r1", true);
    await delay(200);
    assert.match(frame, /Running shell\.exec/);
    assert.match(frame, /shell\.exec: pnpm test/);
    assert.match(frame, /Run tests/);
    await press("\u000f");
    assert.match(frame, /Inspect codebase/);
    assert.match(frame, /root draft/);
    assert.doesNotMatch(frame, /root drafto/);
    await press("\u000f");

    // 7. /history loads older event pages
    const readsBefore = pageReads;
    for (let n = 0; n < "root draft".length; n++) await press("\u007f", 10);
    await press("/history"); await press("\r", 200);
    assert.ok(pageReads > readsBefore, "/history loads older history");

    // 8. /agents overlay switches to subagent while preserving drafts & enforcing inherited approval policy
    await press("/agents"); await press("\r");
    assert.match(frame, /AGENTS · 2/);
    await press("\u001b[B"); await press("\r", 150);
    assert.match(frame, /to researcher ·/);
    assert.match(allOutput, /CHILD RESPONSE/);
    // Shift+Tab on subagent respects Root authority boundary
    await press("\u001b[Z");
    assert.match(frame, /inherited authority/);

    // 9. Subagent follow-up retains draft on failure and succeeds on retry
    await press("child draft");
    await press("\r");
    assert.deepEqual(commands, [{ id: "c1", message: "child draft" }]);
    assert.match(frame, /Test send failed/);
    assert.match(frame, /child draft/);
    rejectMessage = false;
    await press("\r", 200);
    assert.equal(commands.at(-1)?.id, "c1");
    assert.match(allOutput, /CONTINUED CHILD/);

    // 10. Esc on a subagent returns cleanly to Root
    await press("\u001b");
    assert.match(frame, /to root ·/);

    // 11. Inline Decisions: bell chime once, stray typing cannot approve, Esc preserves draft, questions + reply work
    await press("held draft");
    snapshot.approvals = [{ id: "approval", sessionId: "s", agentId: "r1", kind: "tool", title: "Allow local write?", detail: {}, status: "pending", response: null, createdAt: now, resolvedAt: null }];
    add("approval.requested", {}, "r1", true);
    await delay(200);
    assert.match(frame, /Allow local write/);
    assert.match(frame, /› Approve once/);
    assert.equal(chimes, 1);
    await press("y");
    assert.deepEqual(decisions, [], "typing at popup time cannot approve");
    await press("\u001b");
    assert.match(frame, /held draft/);
    add("system.notice", {}, "r1", true);
    await delay(200);
    assert.equal(chimes, 1, "snapshot refreshes do not repeat the chime");
    for (let n = 0; n < "held draft".length; n++) await press("\u007f", 5);
    await press("/decisions"); await press("\r");
    assert.match(frame, /Allow local write/);
    await press("\r", 200);
    assert.deepEqual(decisions, ["approval"]);
    await press("\u001b");

    snapshot.approvals = [{
      id: "question", sessionId: "s", agentId: "c2", kind: "input", title: "Choose a format",
      detail: { questions: [{ id: "format", question: "Which format?", options: [{ label: "Markdown", description: "Plain text" }] }, { id: "title", question: "What title?" }] },
      status: "pending", response: null, createdAt: now, resolvedAt: null,
    }];
    add("approval.requested", {}, "c2", true);
    await delay(200);
    assert.equal(chimes, 2);
    assert.match(frame, /Choose a format/);
    assert.match(frame, /› Markdown/);
    await press("\r");
    assert.match(frame, /What title/);
    await press("Summary"); await press("\r", 200);
    assert.deepEqual(inputResponse, { answers: { format: "Markdown", "Which format?": "Markdown", title: "Summary", "What title?": "Summary" } });
    assert.deepEqual(decisions, ["approval", "question"]);
    assert.match(frame, /to root ·/);

    // 12. /clear starts a fresh conversation; settings & model pickers work and create a session
    await press("/clear"); await press("\r");
    assert.match(frame, /new chat ·/);
    await press("/settings"); await press("\r");
    await press("default-model"); await press("\r");
    assert.match(frame, /›     ● Provider default \(saved default\)/);
    assert.equal(configWrites, 0);
    await press("claude"); await press("\r"); await press("\r");
    await press("\r");
    assert.equal(savedDefault, "claude");
    assert.equal(configWrites, 1);

    await press("/settings"); await press("\r");
    await press("\r");
    assert.match(frame, /MODEL/);
    await press("mock"); await press("\r"); await press("\r"); await press("\r");
    assert.match(frame, /Next: mock/);

    await press("/settings"); await press("\r");
    await press("\u001b[B"); await press("\r");
    assert.match(frame, /SKILLS/);
    assert.match(frame, /\[ \] @legacy-review/);
    await press(" "); assert.match(frame, /\[x\] @legacy-review/);
    await press("\r"); assert.match(frame, /Custom skills: legacy-review/);

    // Ctrl+D once shows exit hint without typing "d"
    await press("\u0004");
    assert.match(frame, /Press Ctrl\+D again to exit/);

    // New task creation preserves draft on error, then succeeds
    await press("New task draft"); await press("\r");
    assert.match(frame, /Test creation failed/);
    assert.match(frame, /New task draft/);
    rejectCreation = false;
    await press("\r", 200);
    assert.equal(creations.at(-1).prompt, "New task draft");
    assert.equal(creations.at(-1).routeOverrides.root, "mock");
    assert.deepEqual(creations.at(-1).skills, ["legacy-review"]);
    assert.equal(creations.at(-1).capabilityMode, "custom");
    assert.match(frame, /to root ·/);
  } finally {
    app.unmount();
    app.cleanup();
    stdin.destroy();
    stdout.destroy();
  }
});

test("composer wraps long lines across rows and Ctrl+C prompts before double Ctrl+C exits", async () => {
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = new PassThrough();
  Object.assign(stdout, { columns: 60, rows: 24, isTTY: true });
  let frame = "";
  stdout.on("data", (data) => { const text = clean(String(data)); if (text.trim()) frame = text; });

  const snapshot: Snapshot = { protocolVersion: PROTOCOL_VERSION, sessions: [], agents: [], approvals: [], artifacts: [], lastSequence: 0 };
  const client = {
    snapshot: async () => structuredClone(snapshot),
    subscribe: (_since: number, _onEvent: unknown, onState?: (s: "open" | "closed" | "error") => void) => {
      queueMicrotask(() => onState?.("open"));
      return () => {};
    },
    rpc: async () => ({ events: [], nextBefore: null }),
    skills: async () => [],
    models: async () => ({ routes: [], checkedAt: now }),
  } as unknown as HarnessClient;

  const app = render(
    React.createElement(App, {
      client,
      initial: snapshot,
      initialWorkspace: "/test",
      initialModels: { routes: [], checkedAt: now },
      initialSkills: [],
    }),
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  const press = async (key: string, wait = 60) => { stdin.write(key); await delay(wait); };

  let exited = false;
  void app.waitUntilExit().then(() => { exited = true; });

  try {
    await delay(120);
    // Long input wraps cleanly across multiple visible lines inside the composer box
    const longPrompt = "START_MARKER " + "wrapping text cleanly across multiple rows ".repeat(3) + "END_MARKER";
    await press(longPrompt, 100);
    assert.match(frame, /START_MARKER/);
    assert.match(frame, /END_MARKER/, "wrapped tail of long prompt remains visible inside composer");

    // Single Ctrl+C asks for confirmation instead of exiting immediately
    await press("\u0003");
    assert.equal(exited, false, "single Ctrl+C must not exit immediately");
    assert.match(frame, /Exit Saddlepoint\?/);

    // Pressing n cancels exit, preserves draft, and does not swallow the next typed character
    await press("n");
    assert.doesNotMatch(frame, /Exit Saddlepoint\?/);
    assert.match(frame, /END_MARKER/);
    await press("!");
    assert.match(frame, /END_MARKER!/);

    // Double Ctrl+C exits immediately
    await press("\u0003");
    assert.match(frame, /Exit Saddlepoint\?/);
    assert.equal(exited, false);
    await press("\u0003", 120);
    assert.equal(exited, true, "double Ctrl+C exits immediately");
  } finally {
    app.unmount();
    app.cleanup();
    stdin.destroy();
    stdout.destroy();
  }
});
