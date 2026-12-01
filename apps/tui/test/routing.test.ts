import assert from "node:assert/strict";
import test from "node:test";
import { AgentSchema, RoutingDecisionSchema } from "@saddlepoint/protocol";
import { routeDetails, routeSummary } from "../src/routing.js";

test("routing display explains selection, pending state, pins and fallbacks from persisted data", () => {
  const decision = RoutingDecisionSchema.parse({
    selected: "fast", requested: "default", source: "jev", capabilities: ["text"], reasoning: "low",
    adjudication: {
      trigger: "followup", inputId: "input", model: "jev", policyVersion: "v1", catalogHash: "hash", stateHash: "hash",
      outcome: "selected", reason: "Adequate for this task", confidence: 0.9, intelligence: 1,
      durationMs: 42, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 }, truncated: false,
      candidates: { a: { route: "fast", reasoning: "low" }, b: { route: "strong", reasoning: "high" } }, probabilities: { a: 0.9, b: 0.1, none: 0 },
    },
  });
  const agent = AgentSchema.parse({
    id: "a", logicalId: "a", sessionId: "s", parentId: null, attempt: 1, role: "root", task: "Task",
    route: "fast", routingSource: "jev", routingDecision: decision,
    routeSnapshot: { provider: "mock", runtime: "mock", model: "Fast model", reasoning: "low", capabilities: ["text"] },
    status: "running", workspace: "/test", permission: {}, budget: {}, usage: {}, output: null, error: null, createdAt: "now", updatedAt: "now",
  });
  assert.equal(routeSummary(agent), "Fast model · low thinking");
  assert.match(routeDetails(agent), /Source: jev/);
  assert.match(routeDetails(agent), /Adequate for this task/);
  assert.match(routeDetails(agent), /Selection confidence: 90%/);
  assert.match(routeDetails(agent), /fast · low thinking · 90.0%/);
  assert.match(routeDetails(agent), /strong · high thinking · 10.0%/);
  assert.match(routeDetails(agent), /No adequate candidate: 0.0%/);
  assert.equal(routeSummary({ ...agent, routingPending: true }), "Choosing model…");
  assert.match(routeDetails({ ...agent, routingPending: true }), /provisional/);
  const fallback = { ...agent, route: "strong", routingSource: "fallback", routeSnapshot: undefined,
    routingDecision: { ...decision, source: "fallback" as const, selected: "strong", reasoning: "high" as const, fallbacksTried: ["fast"] } };
  assert.equal(routeSummary(fallback), "strong · high thinking");
  assert.match(routeDetails(fallback), /Source: fallback[\s\S]*Provider fallback after: fast[\s\S]*Pre-flight: selected/);
  const pinned = { ...agent, routingDecision: { ...decision, source: "prompt" as const, adjudication: { ...decision.adjudication!, outcome: "pinned" as const, reason: "Explicit route preserved" } } };
  assert.match(routeDetails(pinned), /Pre-flight: pinned[\s\S]*Explicit route preserved/);
  const unavailable = { ...agent, routingDecision: { ...decision, source: "global" as const, adjudication: { ...decision.adjudication!, outcome: "fallback" as const, reason: "Jev credential is not configured" } } };
  assert.match(routeDetails(unavailable), /Source: global[\s\S]*Jev credential is not configured/);
  assert.match(routeDetails({ ...agent, routingDecision: undefined }), /No pre-flight explanation recorded/);
});
