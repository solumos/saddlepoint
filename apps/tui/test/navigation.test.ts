import assert from "node:assert/strict";
import test from "node:test";
import { agentConversation, agentHierarchy, type ConversationEntry } from "@saddlepoint/client";
import type { Agent, HarnessEvent, Session } from "@saddlepoint/protocol";
import { agentPath, hierarchyRows, transcriptLines, viewport } from "../src/navigation.js";

const entry = (id: string, text: string, phase?: string): ConversationEntry => ({ id, role: "assistant", text, phase, createdAt: "now" });
test("scroll anchors stay on the same text across streaming, older pages, and resize", () => {
  const history = Array.from({ length: 20 }, (_, n) => entry(String(n), `Answer ${n}: ` + "long text ".repeat(8)));
  const lines = transcriptLines(history, 60, false);
  const line = lines[12]!;
  const anchor = { id: line.id, offset: line.offset };
  const initial = viewport(lines, 5, anchor);
  const growing = transcriptLines([entry("older", "Previously"), ...history, entry("new", "New output")], 60, false);
  assert.equal(viewport(growing, 5, anchor).lines[0]!.text, initial.lines[0]!.text);
  assert.ok(viewport(growing, 5, anchor).below > initial.below);
  assert.equal(viewport(transcriptLines(history, 30, false), 5, anchor).lines[0]!.id, anchor.id);
  assert.equal(viewport(growing, 5, null).below, 0);
  assert.ok(viewport(growing, 5, null).lines.some((line) => line.text === "New output"));
  const folded = transcriptLines([entry("p", "progress", "commentary"), entry("a", "answer", "final_answer")], 60, false);
  assert.ok(folded.some((line) => line.text.includes("expand")));
  assert.ok(folded.some((line) => line.text === "answer"));
  assert.ok(transcriptLines([entry("ansi", "\u001b[31mAnswer\u001b[0m")], 30, true).some((line) => line.text === "Answer"));
});

test("tree traversal keeps logical children attached after replacements", () => {
  const agent = (id: string, logicalId: string, parentId: string | null, attempt = 1) => ({ id, logicalId, parentId, attempt, createdAt: "now" }) as Agent;
  const agents = agentHierarchy([agent("r1", "root", null), agent("r2", "root", null, 2), agent("c1", "child", "r1"), agent("g1", "grandchild", "c1")]);
  assert.deepEqual(hierarchyRows(agents, new Set()).map(({ agent, depth }) => [agent.id, depth]), [["r2", 0], ["c1", 1], ["g1", 2]]);
  assert.deepEqual(hierarchyRows(agents, new Set(["child"])).map(({ agent }) => agent.id), ["r2", "c1"]);
  assert.deepEqual(agentPath(agents.find((agent) => agent.id === "g1"), agents).map((agent) => agent.id), ["r2", "c1", "g1"]);
});

test("shared history preserves answers after commentary-only and nonstreaming follow-up turns", () => {
  const agent = { id: "r", logicalId: "r", task: "Original", attempt: 1, createdAt: "now" } as Agent;
  const session = { id: "s", rootAgentId: "r", prompt: "Original" } as Session;
  const events = [
    ["model.started", {}], ["agent.delta", { delta: "Working", phase: "commentary" }],
    ["model.completed", { message: { content: [{ type: "text", text: "First answer" }] } }],
    ["agent.steered", { message: "Follow up" }], ["model.started", {}],
    ["model.completed", { message: { content: [{ type: "text", text: "Second answer" }] } }],
    ["agent.completed", { output: "Second answer" }],
  ].map(([kind, payload], n) => ({ kind, payload, id: String(n), sequence: n + 1, sessionId: "s", agentId: "r", createdAt: "now" })) as HarnessEvent[];
  assert.deepEqual(agentConversation(session, agent, [agent], events).map((entry) => entry.text), ["Original", "Working", "First answer", "Follow up", "Second answer"]);
});

test("reused provider message ids cannot hide answers inside progress or join separate turns", () => {
  const agent = { id: "r", logicalId: "r", task: "Original", attempt: 1, createdAt: "now" } as Agent;
  const session = { id: "s", rootAgentId: "r", prompt: "Original" } as Session;
  const events = [
    ["model.started", {}], ["agent.delta", { delta: "Working", phase: "commentary", messageId: "same" }],
    ["agent.delta", { delta: "Answer", phase: "final_answer", messageId: "same" }],
    ["model.started", {}], ["agent.delta", { delta: "Next answer", phase: "final_answer", messageId: "same" }],
  ].map(([kind, payload], n) => ({ kind, payload, id: String(n), sequence: n + 1, sessionId: "s", agentId: "r", createdAt: "now" })) as HarnessEvent[];
  const entries = agentConversation(session, agent, [agent], events);
  assert.deepEqual(entries.map((entry) => entry.text), ["Original", "Working", "Answer", "Next answer"]);
  const visible = transcriptLines(entries, 60, false).map((line) => line.text);
  assert.ok(visible.includes("Answer")); assert.ok(visible.includes("Next answer"));
});
