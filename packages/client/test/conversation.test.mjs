import assert from "node:assert/strict";
import { test } from "node:test";
import { agentConversation, agentHierarchy, conversationGroups } from "../src/conversation.ts";

test("folds adjacent progress without hiding answers, failures, or user input", () => {
  const entries = [
    ["user"], ["assistant", "commentary"], ["assistant", "commentary"],
    ["assistant", "final_answer"], ["assistant"], ["system"], ["user"], ["assistant", "commentary"],
  ].map(([role, phase], id) => ({ id: String(id), role, phase, text: String(id), createdAt: "now" }));
  const groups = conversationGroups(entries);
  assert.deepEqual(groups.map(group => group.map(entry => entry.id)), [["0"], ["1", "2"], ["3"], ["4"], ["5"], ["6"], ["7"]]);
  assert.deepEqual(groups.flat(), entries);
  assert.deepEqual(conversationGroups([]), []);
});

const agent = (id, logicalId, parentId = null, attempt = 1) => ({ id, logicalId, parentId, attempt, task: `${logicalId} assignment`, createdAt: `2026-09-21T10:00:0${attempt}Z` });

test("keeps each logical branch attached to the latest parent without changing durable records", () => {
  const agents = [agent("r1", "root"), agent("c1", "child", "r1"), agent("g1", "grandchild", "c1"), agent("r2", "root", null, 2), agent("c2", "child", "r1", 2), agent("other", "workflow")];
  const original = structuredClone(agents);
  assert.deepEqual(agentHierarchy(agents).map(({ id, parentId }) => [id, parentId]), [
    ["r2", null], ["c2", "r2"], ["g1", "c2"], ["other", null],
  ]);
  assert.deepEqual(agents, original);
  assert.deepEqual(agentHierarchy([]), []);
});

test("shows only the selected agent's assignment and conversation across attempts", () => {
  const agents = [agent("r1", "root"), agent("c1", "child", "r1"), { ...agent("c2", "child", "r1", 2), task: "Revised assignment" }, agent("s1", "sibling", "r1")];
  const session = { id: "session", rootAgentId: "r1", prompt: "Root request" };
  const event = (agentId, kind, payload, sessionId = session.id) => ({ id: `event-${events.length}`, agentId, kind, payload, sessionId, createdAt: "2026-09-21T10:00:10Z" });
  const events = [];
  events.push(event("r1", "agent.completed", { output: "Root response" }));
  events.push(event("c1", "agent.completed", { output: "First child answer" }));
  events.push(event("s1", "agent.completed", { output: "Sibling answer" }));
  events.push(event("c1", "agent.steered", { message: "Child follow-up", images: [{ title: "example.png" }] }));
  events.push(event("c2", "agent.delta", { delta: "Child ", messageId: "answer", phase: "final_answer" }));
  events.push(event("c2", "agent.delta", { delta: "response", messageId: "answer", phase: "final_answer" }));
  events.push(event("c2", "agent.completed", { output: "Child response" }));
  events.push(event("c2", "agent.completed", { output: "Different session" }, "other-session"));
  const entries = agentConversation(session, agents[2], agents, events);
  assert.deepEqual(entries.map(({ role, text }) => [role, text]), [
    ["user", "child assignment"], ["assistant", "First child answer"],
    ["user", "Child follow-up\nAttached: example.png"], ["assistant", "Child response"],
  ]);
  assert.deepEqual(agentConversation(session, agents[0], agents, events).map(({ text }) => text), ["Root request", "Root response"]);
});

test("coalesces legacy unphased streaming chunks that carry per-chunk uuids without merging across tool calls", () => {
  const root = agent("r1", "root");
  const session = { id: "session", rootAgentId: "r1", prompt: "Inspect project" };
  let seq = 0;
  const ev = (kind, payload) => ({ id: `e${++seq}`, sequence: seq, agentId: "r1", kind, payload, sessionId: session.id, createdAt: "2026-12-01T00:00:00Z" });
  const events = [
    ev("model.started", {}),
    ev("agent.delta", { delta: "I", messageId: "uuid-1" }),
    ev("agent.delta", { delta: "'ll expl", messageId: "uuid-2" }),
    ev("agent.delta", { delta: "ore the repo.", messageId: "uuid-3" }),
    ev("tool.started", { callId: "t1", name: "filesystem.list" }),
    ev("tool.completed", { callId: "t1", name: "filesystem.list" }),
    ev("agent.delta", { delta: "Now reading ", messageId: "uuid-4" }),
    ev("agent.delta", { delta: "the docs.", messageId: "uuid-5" }),
  ];
  const entries = agentConversation(session, root, [root], events, { includeTools: true });
  assert.deepEqual(
    entries.filter((item) => item.role === "assistant").map((item) => item.text),
    ["I'll explore the repo.", "Now reading the docs."],
  );
});
