import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, HarnessEvent, Session } from "@saddlepoint/protocol";
import { activityLabel, applyActivity, elapsed, turnStatus, type ActivityMap } from "../src/activity.js";
import { watchSession } from "../src/live.js";

const at = (second: number) => new Date(Date.UTC(2026, 8, 21, 10, 0, second)).toISOString();
const event = (sequence: number, kind: HarnessEvent["kind"], payload = {}, agentId = "root") => ({
  id: String(sequence), sequence, kind, payload, agentId, sessionId: "session", createdAt: at(sequence),
}) as HarnessEvent;
const agent = (status: Agent["status"], id = "root") => ({ id, role: id, status, createdAt: at(0), updatedAt: at(10), pendingInputs: [] }) as unknown as Agent;
const session = (status: Session["status"]) => ({ id: "session", rootAgentId: "root", status, updatedAt: at(10) }) as Session;

test("live output follows provider turns, phases, concurrent tools, and completion without duplicates", () => {
  let activities: ActivityMap = {};
  const apply = (sequence: number, kind: HarnessEvent["kind"], payload = {}) => { activities = applyActivity(activities, event(sequence, kind, payload)); };
  apply(1, "model.started");
  assert.equal(activityLabel(agent("running"), activities.root), "Working");
  apply(2, "agent.delta", { delta: "Checking…", messageId: "progress", phase: "commentary" });
  apply(3, "tool.started", { name: "filesystem.read", callId: "one" });
  apply(4, "tool.started", { name: "shell", callId: "two" });
  apply(5, "tool.completed", { callId: "one" });
  assert.equal(activityLabel(agent("running"), activities.root), "Running shell");
  apply(6, "tool.failed", { callId: "two" });
  apply(7, "agent.delta", { delta: "The answer ", messageId: "answer", phase: "final_answer" });
  apply(8, "agent.delta", { delta: "is ready.", messageId: "answer", phase: "final_answer" });
  apply(8, "agent.delta", { delta: "is ready.", messageId: "answer", phase: "final_answer" });
  assert.equal(activities.root?.text, "The answer is ready.");
  assert.equal(activityLabel(agent("running"), activities.root), "Responding");
  apply(9, "model.completed", { message: { content: [{ type: "text", text: "The answer is ready." }] } });
  apply(10, "agent.completed", { output: "The answer is ready." });
  const done = turnStatus(session("completed"), [agent("completed")], activities, Date.parse(at(50)));
  assert.equal(done.busy, false);
  assert.equal(done.label, "Turn complete");
  assert.equal(done.duration, "9s");
  apply(11, "model.started");
  assert.equal(activities.root?.text, "");
  assert.equal(activities.root?.startedAt, at(11));
  apply(12, "agent.delta", { delta: "x".repeat(9000) });
  assert.equal(activities.root?.text.length, 4000);
});

test("waiting, pause, failure, background agents, and quiet periods have truthful states", () => {
  const activities = applyActivity({}, event(1, "model.started"));
  assert.equal(turnStatus(session("running"), [agent("running")], activities, Date.parse(at(20))).quiet, "No new activity for 19s");
  for (const [agentStatus, sessionStatus, label] of [
    ["waiting_approval", "waiting_approval", "Needs your decision"],
    ["paused", "running", "Paused"], ["failed", "failed", "Turn failed"], ["cancelled", "cancelled", "Stopped"],
  ] as const) {
    const result = turnStatus(session(sessionStatus), [agent(agentStatus)], activities, Date.parse(at(50)));
    assert.equal(result.busy, false);
    assert.equal(result.label, label);
    assert.equal(result.quiet, undefined);
  }
  const root = { ...agent("completed"), pendingInputs: [{ message: {} }] } as Agent;
  const status = turnStatus(session("running"), [root, agent("running", "reviewer")], activities, Date.parse(at(20)));
  assert.equal(status.busy, true);
  assert.equal(status.role, "reviewer");
  assert.equal(status.queued, 1);
  assert.equal(turnStatus(session("waiting_approval"), [agent("completed")], activities, Date.parse(at(20))).label, "Needs your decision");
  assert.equal(elapsed(at(1), Date.parse(at(70))), "1m 9s");
});

test("replays live activity around history loading, coalesces snapshots, and reconnects at the last event", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const connections: Array<{ since: number; event: (event: HarnessEvent) => void; state: (state: "open" | "closed" | "error") => void }> = [];
  let resolveHistory!: (events: HarnessEvent[]) => void;
  let resolveSnapshot!: (snapshot: Snapshot) => void;
  let reads = 0;
  let activity: ActivityMap = {};
  const states: string[] = [];
  const errors: string[] = [];
  const flush = async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); };
  const stop = watchSession({
    subscribe(since, onEvent, onState) { connections.push({ since, event: onEvent, state: onState! }); return () => {}; },
    rpc: () => new Promise((resolve) => { resolveHistory = resolve; }) as any,
    snapshot() { reads++; return new Promise((resolve) => { resolveSnapshot = resolve; }); },
  }, "session", 1, { activity: (value) => { activity = value; }, snapshot: () => {}, connection: (state) => states.push(state), error: (message) => errors.push(message) });
  connections[0]!.state("open");
  connections[0]!.event(event(2, "agent.delta", { delta: "Hello" }));
  resolveHistory([event(1, "model.started"), event(2, "agent.delta", { delta: "Hello" })]);
  await flush();
  t.mock.timers.tick(100);
  assert.equal(activity.root?.text, "Hello");
  assert.equal(reads, 1);
  for (let n = 3; n < 20; n++) connections[0]!.event(event(n, "agent.delta", { delta: "." }));
  t.mock.timers.tick(100);
  assert.equal(reads, 1, "no concurrent snapshot reads");
  resolveSnapshot({ lastSequence: 2 } as Snapshot); await flush(); t.mock.timers.tick(100);
  assert.equal(reads, 2);
  connections[0]!.state("error"); connections[0]!.state("closed");
  t.mock.timers.tick(1000);
  assert.equal(connections.length, 2, "error and close schedule one reconnect");
  assert.equal(connections[1]!.since, 19);
  connections[1]!.state("open");
  connections[1]!.event(event(19, "agent.delta", { delta: "duplicate" }));
  connections[1]!.event(event(20, "agent.completed", { output: "Done" }));
  t.mock.timers.tick(100);
  assert.equal(activity.root?.text, "Done");
  assert.ok(states.includes("reconnecting"));
  assert.deepEqual(errors, []);
  stop();
  connections[1]!.event(event(21, "agent.delta", { delta: "ignored" }));
  connections[1]!.state("closed");
  resolveSnapshot({ lastSequence: 20 } as Snapshot); await flush(); t.mock.timers.tick(10_000);
  assert.equal(connections.length, 2);
  assert.equal(activity.root?.text, "Done");
});

test("paged history merges replay and retains loaded older pages across navigation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let receive!: (event: HarnessEvent) => void;
  let published: HarnessEvent[] = [];
  let cursor: number | null | undefined;
  const flush = async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); t.mock.timers.tick(100); };
  const requests: Array<number | undefined> = [];
  const history = Array.from({ length: 20 }, (_, index) => event(index + 1, "agent.delta", { delta: String(index) }));
  const stop = watchSession({
    subscribe(since, callback) { assert.equal(since, 8, "replay starts at the cached tail to fill gaps before the latest page"); receive = callback; return () => {}; },
    snapshot: async () => ({ lastSequence: 21 }) as Snapshot,
    rpc: async (_method: string, params: any) => {
      requests.push(params.before);
      const available = history.filter((event) => event.sequence < (params.before ?? Infinity));
      const events = available.slice(-3);
      return { events, nextBefore: available.length > events.length ? events[0]!.sequence : null } as any;
    },
  }, "session", 20, {
    activity() {}, snapshot() {}, connection() {}, error(message) { assert.fail(message); },
    history(events, nextBefore) { published = events; cursor = nextBefore; },
  }, { events: history.slice(3, 8), nextBefore: 4 });
  for (const event of history.slice(8)) receive(event);
  receive(event(21, "agent.delta", { delta: "live" }));
  await flush();
  assert.deepEqual(published.map((event) => event.sequence), Array.from({ length: 18 }, (_, n) => n + 4));
  assert.equal(cursor, 4);
  await stop.loadOlder(); await flush();
  assert.deepEqual(published.map((event) => event.sequence), Array.from({ length: 21 }, (_, index) => index + 1));
  assert.equal(cursor, null);
  await stop.loadOlder();
  assert.deepEqual(requests, [undefined, 4]);
  stop();
});
