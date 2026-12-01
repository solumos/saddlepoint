import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import React from "react";
import { render } from "ink";
import type { HarnessClient } from "@saddlepoint/client";
import { AgentSchema, SessionSchema, type SkillSummary } from "@saddlepoint/protocol";
import { clean } from "../src/navigation.js";
import { SkillLibraryOverlay } from "../src/skill-library.js";
import { compactUsage, formatCost, formatTokens, formatUsageReport } from "../src/usage.js";
import { atMentionFragment, listWorkspaceFiles, replaceAtMention } from "../src/workspace-files.js";

const now = "2026-12-01T00:00:00Z";

test("usage formatting reports tokens, cost, and per-agent breakdown cleanly", () => {
  assert.equal(formatTokens(850), "850");
  assert.equal(formatTokens(12_450), "12.4k");
  assert.equal(formatTokens(1_500_000), "1.5M");
  assert.equal(formatCost(0), "");
  assert.equal(formatCost(0.0025), "$0.0025");
  assert.equal(formatCost(0.12), "$0.12");
  assert.equal(compactUsage({ inputTokens: 1000, outputTokens: 500, costUsd: 0.03 }), "1.5k tok · $0.03");

  const base = { workspace: "/test", permission: {}, budget: {}, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, createdAt: now, updatedAt: now };
  const session = SessionSchema.parse({ ...base, id: "s1", title: "Audit", prompt: "Audit", profile: "general", routingProfile: "default", status: "completed", rootAgentId: "r1", approvedPlanSessionId: null });
  const root = AgentSchema.parse({ ...base, id: "r1", logicalId: "root", attempt: 1, sessionId: "s1", parentId: null, role: "root", task: "Audit", route: "claude", routingSource: "global", status: "completed", output: null, error: null, usage: { inputTokens: 4000, outputTokens: 1000, costUsd: 0.05 } });
  const report = formatUsageReport(session, [root]);
  assert.match(report, /USAGE · Audit/);
  assert.match(report, /5\.0k tokens/);
  assert.match(report, /\$0\.05/);
});

test("workspace-files lists nested files cleanly and parses @file / @skill mentions", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-mentions-"));
  try {
    await mkdir(path.join(dir, "src"), { recursive: true });
    await mkdir(path.join(dir, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(dir, "src", "index.ts"), "export {};\n");
    await writeFile(path.join(dir, "node_modules", "pkg", "ignored.ts"), "");
    const files = await listWorkspaceFiles(dir);
    assert.deepEqual(files, ["src/index.ts"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const fragment = atMentionFragment("Inspect @src/in");
  assert.deepEqual(fragment, { start: 8, end: 15, query: "src/in" });
  assert.equal(replaceAtMention("Inspect @src/in", fragment!, "src/index.ts"), "Inspect @src/index.ts ");
});

test("SkillLibraryOverlay groups skills by source, toggles skill and source mutes, and reads skill body", async () => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 96, rows: 24, isTTY: false });
  let frame = "";
  stdout.on("data", (chunk) => { frame = clean(String(chunk)); });

  const config: any = { skills: { disabled: [], disabledSources: [], extraDirs: [] } };
  const makeSkills = (): SkillSummary[] => [
    { name: "poteto-mode", description: "Rigorous engineering playbook", path: "/builtin/poteto-mode/SKILL.md", source: "builtin", scope: "global", editable: false, digest: "a".repeat(64), precedence: 6, active: !config.skills.disabled.includes("poteto-mode") && !config.skills.disabledSources.includes("builtin"), tools: [], budget: {} },
    { name: "legacy-codex", description: "Old codex helper", path: "/codex/legacy-codex/SKILL.md", source: "codex", scope: "global", editable: false, digest: "b".repeat(64), precedence: 5, active: !config.skills.disabled.includes("legacy-codex") && !config.skills.disabledSources.includes("codex"), tools: [], budget: {} },
  ];
  let inspected = "";
  const client = {
    rpc: async (method: string, params?: any) => {
      if (method === "skills.list") return makeSkills();
      if (method === "config.get") return { config: structuredClone(config) };
      if (method === "config.update") { Object.assign(config, structuredClone(params.config)); return { ok: true }; }
      if (method === "skills.read") return { ...makeSkills()[0]!, content: "# Poteto Mode\nShip verified code." };
      throw new Error(`Unexpected rpc: ${method}`);
    },
  } as unknown as HarnessClient;

  const app = render(
    React.createElement(SkillLibraryOverlay, {
      client,
      height: 18,
      onInspect: (text) => { inspected = text; },
      onClose: () => {},
    }),
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  const press = async (key: string, wait = 60) => { stdin.write(key); await delay(wait); };

  try {
    await delay(100);
    assert.match(frame, /SKILL LIBRARY · 2\/2 active/);
    assert.match(frame, /BUILT-IN/);
    assert.match(frame, /CODEX/);
    assert.match(frame, /poteto-mode/);
    assert.match(frame, /legacy-codex/);

    // Move to legacy-codex and Shift+Tab to mute the entire Codex import folder!
    await press("\u001b[B");
    await press("\u001b[Z", 100);
    assert.deepEqual(config.skills.disabledSources, ["codex"]);
    assert.match(frame, /IMPORTED \(~\/\.CODEX\) \(MUTED\)/);
    assert.match(frame, /1\/2 active/);

    // Move back to poteto-mode and Space to disable/re-enable it
    await press("\u001b[A");
    await press(" ", 100);
    assert.deepEqual(config.skills.disabled, ["poteto-mode"]);
    await press(" ", 100);
    assert.deepEqual(config.skills.disabled, []);

    // Enter inspects full skill document
    await press("\r", 100);
    assert.match(inspected, /SKILL · poteto-mode/);
    assert.match(inspected, /Ship verified code/);
  } finally {
    app.unmount();
    app.cleanup();
    stdin.destroy();
    stdout.destroy();
  }
});
