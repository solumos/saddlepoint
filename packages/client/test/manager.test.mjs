import assert from "node:assert/strict";
import test from "node:test";
import { managerGroups } from "../dist/manager.js";

function session(id, status, origin = { kind: "user" }) {
  return { id, title: id, status, origin, rootAgentId: `${id}-root`, workspace: "/tmp", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, updatedAt: "2026-12-01T00:00:00.000Z" };
}

test("decisions outrank status, and evaluations stay out of the manager", () => {
  const snapshot = {
    sessions: [
      session("running-task", "running"),
      session("blocked-task", "running"),
      session("paused-task", "paused"),
      session("done-task", "completed"),
      session("eval-task", "running", { kind: "evaluation" }),
    ],
    approvals: [
      { id: "a1", sessionId: "blocked-task", status: "pending" },
      { id: "a2", sessionId: "done-task", status: "approved" },
    ],
  };

  const groups = managerGroups(snapshot);
  assert.deepEqual(groups.map((group) => group.id), ["review", "running", "paused", "done"]);
  assert.deepEqual(groups[0].sessions.map((item) => item.id), ["blocked-task"]);
  assert.deepEqual(groups[1].sessions.map((item) => item.id), ["running-task"]);
  assert.deepEqual(groups[3].sessions.map((item) => item.id), ["done-task"]);
  assert.ok(!groups.some((group) => group.sessions.some((item) => item.id === "eval-task")));
});

test("empty groups are omitted", () => {
  assert.deepEqual(managerGroups({ sessions: [session("only", "completed")], approvals: [] }).map((group) => group.id), ["done"]);
});
