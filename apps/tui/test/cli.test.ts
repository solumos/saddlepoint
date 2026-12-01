import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { AgentSchema, PROTOCOL_VERSION, SessionSchema, type HarnessEvent, type ModelRouteCatalog, type Snapshot } from "@saddlepoint/protocol";
import { parseCliArgs, resolveModelRoute, resolveResumeSession, runPrintMode } from "../src/cli.js";
import { approvalModeBadge, nextApprovalMode } from "../src/draft.js";

const now = "2026-12-01T00:00:00Z";
const base = { workspace: "/work/a", permission: {}, budget: {}, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, createdAt: now, updatedAt: now };

test("parseCliArgs parses workspace, resume, continue, model, print, and help flags", () => {
  const help = parseCliArgs(["--help"], {}, "/cwd");
  assert.equal(help.help, true);

  const defaults = parseCliArgs([], {}, "/cwd");
  assert.equal(defaults.workspace, path.resolve("/cwd"));
  assert.equal(defaults.resume, undefined);
  assert.equal(defaults.continueLatest, false);
  assert.equal(defaults.print, false);

  const flags = parseCliArgs(["-w", "/repo", "-r", "abc123", "-m", "claude-sonnet"], {}, "/cwd");
  assert.equal(flags.workspace, path.resolve("/repo"));
  assert.equal(flags.resume, "abc123");
  assert.equal(flags.model, "claude-sonnet");

  const bareResume = parseCliArgs(["--resume", "-c"], {}, "/cwd");
  assert.equal(bareResume.resume, true);
  assert.equal(bareResume.continueLatest, true);

  const print = parseCliArgs(["-p", "Summarize git status", "--model=fast"], {}, "/cwd");
  assert.equal(print.print, true);
  assert.equal(print.prompt, "Summarize git status");
  assert.equal(print.model, "fast");

  assert.throws(() => parseCliArgs(["-p"], {}, "/cwd"), /Missing prompt/);
  assert.throws(() => parseCliArgs(["--unknown"], {}, "/cwd"), /Unknown option/);
});

test("resolveResumeSession matches prefix, prefers current workspace on -c, and ignores evaluations", () => {
  const s1 = SessionSchema.parse({ ...base, id: "aaa11111", title: "Older A", prompt: "a", profile: "general", routingProfile: "default", status: "completed", rootAgentId: "r1", approvedPlanSessionId: null, createdAt: "2026-12-01T01:00:00Z" });
  const s2 = SessionSchema.parse({ ...base, id: "bbb22222", workspace: "/work/b", title: "Newer B", prompt: "b", profile: "general", routingProfile: "default", status: "completed", rootAgentId: "r2", approvedPlanSessionId: null, createdAt: "2026-12-01T02:00:00Z" });
  const evalSession = SessionSchema.parse({ ...base, id: "ccc33333", title: "Eval", prompt: "c", profile: "general", routingProfile: "default", status: "completed", rootAgentId: "r3", approvedPlanSessionId: null, origin: { kind: "evaluation", evalRunId: "run-1", evalTrialId: "trial-1", suiteId: "suite-1", caseId: "case-1" }, createdAt: "2026-12-01T03:00:00Z" });

  assert.equal(resolveResumeSession([s1, s2, evalSession], { resume: "bbb", continueLatest: false, workspace: "/work/a" })?.id, "bbb22222");
  assert.equal(resolveResumeSession([s1, s2, evalSession], { resume: undefined, continueLatest: true, workspace: "/work/a" })?.id, "aaa11111");
  assert.equal(resolveResumeSession([s1, s2, evalSession], { resume: true, continueLatest: false, workspace: "/work/other" })?.id, "bbb22222");
  assert.throws(() => resolveResumeSession([s1, s2], { resume: "zzz", continueLatest: false, workspace: "/work/a" }), /not found/);
});

test("resolveModelRoute resolves exact route, model id, display name, and auto", () => {
  const catalog: ModelRouteCatalog = {
    routes: [
      { route: "anthropic-claude", displayName: "Claude Sonnet", provider: "anthropic", runtime: "claude", source: "configured", templateRoute: "anthropic-claude", model: "claude-sonnet" },
    ],
    checkedAt: now,
  };
  assert.equal(resolveModelRoute("auto", catalog), undefined);
  assert.equal(resolveModelRoute("anthropic-claude", catalog), "anthropic-claude");
  assert.equal(resolveModelRoute("claude-sonnet", catalog), "anthropic-claude");
  assert.equal(resolveModelRoute("claude sonnet", catalog), "anthropic-claude");
  assert.throws(() => resolveModelRoute("missing", catalog), /not available/);
});

test("runPrintMode prints completed answer, surfaces failures, and exits cleanly when approval is required", async () => {
  const makeClient = (finalStatus: "completed" | "failed" | "waiting_approval") => {
    const session = SessionSchema.parse({ ...base, id: "s1234567", title: "One-shot", prompt: "hi", profile: "general", routingProfile: "default", status: "running", rootAgentId: "r1", approvedPlanSessionId: null });
    const root = AgentSchema.parse({ ...base, id: "r1", logicalId: "root", attempt: 1, sessionId: "s1234567", parentId: null, role: "root", task: "hi", route: "mock", routingSource: "global", status: "running", output: null, error: null });
    const snapshot: Snapshot = { protocolVersion: PROTOCOL_VERSION, sessions: [session], agents: [root], approvals: [], artifacts: [], lastSequence: 1 };
    return {
      createSession: async () => session,
      snapshot: async () => structuredClone(snapshot),
      subscribe: (_since: number, onEvent: (e: HarnessEvent) => void, onState?: (s: "open" | "closed" | "error") => void) => {
        queueMicrotask(() => {
          onState?.("open");
          session.status = finalStatus;
          if (finalStatus === "completed") { root.status = "completed"; root.output = "Final answer text"; }
          if (finalStatus === "failed") { root.status = "failed"; root.error = "Provider error"; }
          if (finalStatus === "waiting_approval") {
            root.status = "waiting_approval";
            snapshot.approvals.push({ id: "a1", sessionId: "s1234567", agentId: "r1", kind: "tool", title: "Run shell.exec", detail: {}, status: "pending", response: null, createdAt: now, resolvedAt: null });
          }
          onEvent({ id: "2", sequence: 2, kind: "agent.status", payload: {}, sessionId: "s1234567", agentId: "r1", createdAt: now, traceId: "s1234567", spanId: "r1", parentSpanId: "s1234567" });
        });
        return () => {};
      },
    };
  };

  let out = ""; let err = "";
  const io = { stdout: { write: (s: string) => { out += s; return true; } }, stderr: { write: (s: string) => { err += s; return true; } } };
  assert.equal(await runPrintMode(makeClient("completed"), { prompt: "hi", workspace: "/work/a" }, io), 0);
  assert.equal(out, "Final answer text\n");
  assert.equal(err, "");

  out = ""; err = "";
  assert.equal(await runPrintMode(makeClient("failed"), { prompt: "hi", workspace: "/work/a" }, io), 1);
  assert.match(err, /Provider error/);

  out = ""; err = "";
  assert.equal(await runPrintMode(makeClient("waiting_approval"), { prompt: "hi", workspace: "/work/a" }, io), 2);
  assert.match(err, /requires approval.*--resume s1234567/);
});

test("approval cycling rotates contained -> strict -> unrestricted -> contained with distinct badges", () => {
  assert.equal(nextApprovalMode("contained"), "strict");
  assert.equal(nextApprovalMode("strict"), "unrestricted");
  assert.equal(nextApprovalMode("unrestricted"), "contained");
  assert.equal(approvalModeBadge("unrestricted").color, "yellow");
  assert.equal(approvalModeBadge("unrestricted").label, "always approve");
});
