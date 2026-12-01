import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { HarnessClient } from "@saddlepoint/client";
import { canonicalComposerCommand } from "@saddlepoint/protocol";
import type { Agent, ApprovalMode, EvalTrial, ModelRouteCatalog, Session, Snapshot, TaskProfileRequest } from "@saddlepoint/protocol";
import { buildTuiFollowupCommand, type OverlayKind, type ViewAction } from "./commands.js";
import { imageMediaType, workStyleOrchestration, type ComposerDraft } from "./draft.js";
import { routeDetails } from "./routing.js";
import { runSettingsCommand } from "./settings.js";
import { formatUsageReport } from "./usage.js";

const execFileAsync = promisify(execFile);

export type PickerKind = "skills" | "tools" | "model" | "routing" | "workflow" | "workstyle" | "settings" | "accounts" | "default-model" | "routing-models";

export interface CommandRouterContext {
  client: HarnessClient;
  snapshot: Snapshot;
  selectedSession?: Session;
  selectedAgent?: Agent;
  sessionWorkspace: string;
  draft: ComposerDraft;
  modelCatalog: ModelRouteCatalog;
  lastMessage: string;
  setDraft(patch: Partial<ComposerDraft>): void;
  resetDraft(): void;
  setSessionWorkspace(path: string): void;
  setModelCatalog(catalog: ModelRouteCatalog): void;
  setMessage(text: string): void;
  setSecretName(name: string): void;
  openPicker(kind: PickerKind, initialQuery?: string): Promise<void>;
  onSession(id: string): void;
  onOverlay(overlay: OverlayKind | "decisions"): void;
  onAction(action: ViewAction): void;
  onOutput(text: string): void;
  refresh(): Promise<void>;
  exit(): void;
}

function buildFollowup(draft: ComposerDraft, message: string, target?: Agent) {
  return buildTuiFollowupCommand(message, {
    images: draft.pendingImages.map((imagePath) => ({ path: imagePath, mediaType: imageMediaType(imagePath) })),
    route: draft.rootRoute || (draft.automaticRoute ? null : undefined),
    capabilityMode: !target?.parentId && draft.capabilityOverrideActive ? draft.capabilityMode : undefined,
    tools: draft.sessionTools,
    skills: target?.parentId ? [] : draft.sessionSkills,
    approvalMode: !target?.parentId && draft.approvalOverrideActive ? draft.approvalMode : undefined,
  });
}

export async function executeComposerInput(rawValue: string, ctx: CommandRouterContext): Promise<void> {
  const trimmed = rawValue.trim();
  if (!trimmed) return;
  if (trimmed === "/quit" || trimmed === "/exit" || trimmed === "/q") { ctx.exit(); return; }

  const { client, snapshot, selectedSession, selectedAgent, sessionWorkspace, draft, modelCatalog } = ctx;

  // Direct shell passthrough (!<command>) — runs in workspace without spending model tokens.
  if (trimmed.startsWith("!")) {
    const shellCmd = trimmed.slice(1).trim();
    if (!shellCmd) throw new Error("Usage: !<command> (run a shell command in the current workspace)");
    try {
      const { stdout, stderr } = await execFileAsync("/bin/sh", ["-lc", shellCmd], {
        cwd: sessionWorkspace,
        timeout: 30_000,
        maxBuffer: 500_000,
      });
      const combined = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n") || "(no output)";
      ctx.setMessage(`$ ${shellCmd}`);
      ctx.onOutput(`$ ${shellCmd}\n\n${combined}`);
    } catch (error) {
      const err = error as Error & { stdout?: string; stderr?: string; code?: number | string };
      const combined = [err.stdout?.trimEnd(), err.stderr?.trimEnd(), err.message].filter(Boolean).join("\n");
      ctx.setMessage(`$ ${shellCmd} (exit ${err.code ?? 1})`);
      ctx.onOutput(`$ ${shellCmd} (exit ${err.code ?? 1})\n\n${combined}`);
    }
    return;
  }

  const tokens = trimmed.split(/\s+/);
  const command = tokens[0];
  const composerCommand = command ? canonicalComposerCommand(command) : undefined;

  if (selectedAgent?.parentId && ["default", "all", "tools", "skills", "safe", "ask", "dangerous", "approvals", "use-skills"].includes(composerCommand ?? command?.slice(1) ?? "")) {
    throw new Error("Task access and capabilities are configured in Root; subagents retain inherited access.");
  }

  // Task profile toggles (bare /code, /plan, /research, /general, /auto)
  if (["auto", "general", "code", "research", "plan"].includes(composerCommand ?? "") && tokens.length === 1) {
    ctx.setDraft({ taskProfile: composerCommand as TaskProfileRequest });
    ctx.setMessage(`Next task profile: ${composerCommand}`);
    return;
  }

  // Resume: unpause a paused agent (or explicit agent id), otherwise open searchable session resume picker
  if (command === "/resume") {
    const arg = tokens[1];
    const explicitAgent = arg ? snapshot.agents.find((agent) => agent.id === arg || agent.id.startsWith(arg)) : undefined;
    if (explicitAgent) {
      await client.commandAgent(explicitAgent.id, { type: "resume" });
      await ctx.refresh();
      ctx.setMessage(`Resumed ${explicitAgent.role}`);
      return;
    }
    if (!arg && selectedAgent?.status === "paused") {
      await client.commandAgent(selectedAgent.id, { type: "resume" });
      await ctx.refresh();
      ctx.setMessage(`Resumed ${selectedAgent.role}`);
      return;
    }
    if (arg) ctx.onAction({ type: "find", query: tokens.slice(1).join(" ") });
    else ctx.onOverlay("resume");
    return;
  }

  // Overlays & navigation
  if (command === "/tasks" || command === "/sessions") { ctx.onOverlay("resume"); return; }
  if (command === "/agents") { ctx.onOverlay("agents"); return; }
  if (command === "/library") { ctx.onOverlay("library"); return; }
  if (command === "/help") { ctx.onOverlay("help"); return; }
  if (command === "/decisions") { ctx.onOverlay("decisions"); return; }
  if (command === "/usage" && tokens.length === 1) {
    const sessionAgents = selectedSession ? snapshot.agents.filter((agent) => agent.sessionId === selectedSession.id) : [];
    ctx.onOutput(formatUsageReport(selectedSession, sessionAgents));
    return;
  }
  if (command === "/diff") {
    try {
      const [{ stdout: statusOut }, { stdout: diffOut }] = await Promise.all([
        execFileAsync("git", ["status", "--short", "--branch"], { cwd: sessionWorkspace, timeout: 10_000, maxBuffer: 200_000 }),
        execFileAsync("git", ["diff", "--stat", ...tokens.slice(1)], { cwd: sessionWorkspace, timeout: 10_000, maxBuffer: 500_000 }),
      ]);
      const { stdout: fullDiff } = await execFileAsync("git", ["diff", ...tokens.slice(1)], { cwd: sessionWorkspace, timeout: 10_000, maxBuffer: 500_000 });
      const text = [
        `GIT STATUS · ${sessionWorkspace}`,
        statusOut.trimEnd() || "(clean)",
        diffOut.trimEnd() ? `\nDIFF STAT\n${diffOut.trimEnd()}` : "",
        fullDiff.trimEnd() ? `\nDIFF\n${fullDiff.trimEnd()}` : "\nNo unstaged changes.",
      ].filter(Boolean).join("\n");
      ctx.onOutput(text);
    } catch (error) {
      throw new Error(`Unable to inspect git diff: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }
  if (command === "/root") {
    if (selectedSession) ctx.onSession(selectedSession.id);
    else ctx.setMessage("No active session; start chatting below or use /resume.");
    return;
  }
  if (command === "/clear" || (command === "/new" && tokens.length === 1)) {
    ctx.onAction({ type: "clear" });
    return;
  }
  if (["/back", "/active", "/expand", "/collapse", "/follow", "/history"].includes(command ?? "")) {
    ctx.onAction({ type: command!.slice(1) as "back" | "active" | "expand" | "collapse" | "follow" | "history" });
    return;
  }
  if (command === "/find") { ctx.onAction({ type: "find", query: tokens.slice(1).join(" ") }); return; }
  if (command === "/output") { ctx.onOutput(ctx.lastMessage); return; }
  if (command === "/route" && tokens.length === 1) {
    ctx.onOutput(selectedAgent ? routeDetails(selectedAgent) : "Open a session or agent to inspect its routing decision.");
    return;
  }

  // Settings & pickers
  if ((command === "/accounts" || command === "/default-model" || command === "/routing-models") && tokens.length === 1) {
    await ctx.openPicker(command.slice(1) as PickerKind);
    return;
  }
  if (command === "/credential") {
    const action = tokens[1];
    if (action === "delete" || action === "remove") {
      const target = tokens[2];
      if (!target || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(target)) {
        throw new Error("Usage: /credential delete <openai-api|anthropic-api|google-api|openrouter-api|typesafe-api>");
      }
      await client.rpc("auth.delete", { name: target });
      ctx.setModelCatalog(await client.models(selectedSession?.routingProfile ?? draft.routingProfile, true));
      ctx.setMessage(`Removed '${target}' from macOS Keychain`);
      await ctx.refresh();
      return;
    }
    const name = action;
    if (!name || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name)) {
      throw new Error("Usage: /credential <openai-api|anthropic-api|google-api|openrouter-api|typesafe-api> | delete <name>");
    }
    ctx.setSecretName(name);
    ctx.setMessage(`Paste the secret for '${name}' (hidden) · stored in macOS Keychain · empty Enter cancels`);
    return;
  }
  if (command === "/settings") { await ctx.openPicker("settings"); return; }

  // Session selection by prefix
  if (command === "/session") {
    const prefix = tokens[1];
    if (!prefix) throw new Error("Usage: /session <session-id>");
    const matches = snapshot.sessions.filter((session) => session.id.startsWith(prefix));
    if (matches.length !== 1) throw new Error(matches.length === 0 ? "Session not found" : "Session id prefix is ambiguous");
    ctx.onSession(matches[0]!.id);
    ctx.setMessage(`Selected session: ${matches[0]!.title}`);
    return;
  }

  // Workspace
  if (command === "/cwd") {
    const requested = trimmed.slice(command.length).trim();
    if (!requested) { ctx.setMessage(`Working directory: ${sessionWorkspace}`); return; }
    const expanded = requested === "~" ? os.homedir() : requested.startsWith("~/") ? path.join(os.homedir(), requested.slice(2)) : requested;
    const candidate = path.resolve(sessionWorkspace, expanded);
    let details;
    try { details = await stat(candidate); } catch { throw new Error(`Working directory does not exist: ${candidate}`); }
    if (!details.isDirectory()) throw new Error(`Working directory is not a directory: ${candidate}`);
    ctx.setSessionWorkspace(candidate);
    ctx.setMessage(`New sessions will use: ${candidate}`);
    return;
  }

  // Routing profile & models
  if (command === "/routing") {
    const requested = tokens[1];
    if (!requested) { await ctx.openPicker("routing"); return; }
    const result = await client.rpc<{ config: { profiles: Record<string, unknown> } }>("config.get");
    const available = Object.keys(result.config.profiles);
    if (!available.includes(requested)) throw new Error(`Unknown routing profile '${requested}'. Available: ${available.join(", ")}`);
    ctx.setDraft({ routingProfile: requested, rootRoute: "" });
    ctx.setModelCatalog(await client.models(requested));
    ctx.setMessage(`New sessions will use routing profile: ${requested}`);
    return;
  }
  if (command === "/models") { await ctx.openPicker("model", tokens.slice(1).join(" ")); return; }
  if (command === "/model") {
    const requested = tokens.slice(1).join(" ");
    if (!requested) { await ctx.openPicker("model"); return; }
    if (requested === "auto") {
      ctx.setDraft({ rootRoute: "", automaticRoute: true });
      ctx.setMessage("Automatic model routing selected");
      return;
    }
    const exact = modelCatalog.routes.filter((entry) => entry.route === requested || entry.model === requested);
    const fuzzy = exact.length ? exact : modelCatalog.routes.filter((entry) => entry.displayName.toLowerCase() === requested.toLowerCase());
    if (fuzzy.length !== 1) throw new Error(fuzzy.length === 0 ? `Model '${requested}' is not available` : `Model '${requested}' matches multiple routes; use /models ${requested}`);
    ctx.setDraft({ rootRoute: fuzzy[0]!.route, automaticRoute: false });
    ctx.setMessage(`Next submission will use ${fuzzy[0]!.displayName} via ${fuzzy[0]!.provider}/${fuzzy[0]!.runtime}`);
    return;
  }

  // Attachments
  if (command === "/attach") {
    const requested = trimmed.slice(command.length).trim();
    if (!requested) {
      ctx.setMessage(draft.pendingImages.length ? `Attached: ${draft.pendingImages.join(", ")}` : "No images attached");
      return;
    }
    const expanded = requested === "~" ? os.homedir() : requested.startsWith("~/") ? path.join(os.homedir(), requested.slice(2)) : requested;
    const candidate = path.resolve(sessionWorkspace, expanded);
    let details;
    try { details = await stat(candidate); } catch { throw new Error(`Image does not exist: ${candidate}`); }
    if (!details.isFile()) throw new Error(`Image is not a file: ${candidate}`);
    imageMediaType(candidate);
    if (!draft.pendingImages.includes(candidate)) ctx.setDraft({ pendingImages: [...draft.pendingImages, candidate] });
    ctx.setMessage(`Image ready for the next message: ${path.basename(candidate)}`);
    return;
  }
  if (command === "/detach") { ctx.setDraft({ pendingImages: [] }); ctx.setMessage("Image attachments cleared"); return; }

  // Skills & tools
  if (command === "/skills" && tokens.length === 1) { await ctx.openPicker("skills"); return; }
  if (command === "/use-skills" || (command === "/skills" && tokens.length > 1)) {
    const requested = tokens.slice(1).join(" ").split(",").map((name) => name.trim()).filter(Boolean);
    const available = await client.skills();
    if (requested.length === 0 || (requested.length === 1 && requested[0] === "none")) {
      ctx.setDraft({ sessionSkills: [] });
      ctx.setMessage("New sessions will not attach skills");
      return;
    }
    const missing = requested.filter((name) => !available.some((skill) => skill.name === name));
    if (missing.length > 0) throw new Error(`Unknown skill${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
    ctx.setDraft({
      sessionSkills: requested,
      ...(command === "/skills" ? { capabilityMode: "custom", capabilityOverrideActive: true } : {}),
    });
    ctx.setMessage(`Next submission will attach: ${requested.join(", ")}`);
    return;
  }
  if (command === "/tools") {
    const requested = tokens.slice(1).join(" ").split(",").map((name) => name.trim()).filter(Boolean);
    if (requested.length === 0) { await ctx.openPicker("tools"); return; }
    const catalog = await client.capabilities({ includeDisabled: false, limit: 500 });
    const missing = requested.filter((name) => !catalog.tools.some((tool) => tool.name === name));
    if (missing.length > 0) throw new Error(`Unknown or disabled tool${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
    ctx.setDraft({ sessionTools: [...new Set(requested)], capabilityMode: "custom", capabilityOverrideActive: true });
    ctx.setMessage(`Custom tools: ${[...new Set(requested)].join(", ")}`);
    return;
  }

  // Capabilities, approvals, reset, env
  if (composerCommand === "default" && tokens.length === 1) {
    ctx.setDraft({ capabilityMode: "default", capabilityOverrideActive: true, sessionTools: [], sessionSkills: [] });
    ctx.setMessage("Next submission will use default capabilities");
    return;
  }
  if (composerCommand === "all" && tokens.length === 1) {
    ctx.setDraft({ capabilityMode: "all", capabilityOverrideActive: true, sessionTools: [] });
    ctx.setMessage("Next submission may use all enabled capabilities lazily");
    return;
  }
  if (["safe", "ask", "dangerous"].includes(composerCommand ?? "") && tokens.length === 1) {
    const mode: ApprovalMode = composerCommand === "safe" ? "contained" : composerCommand === "ask" ? "strict" : "unrestricted";
    ctx.setDraft({ approvalMode: mode, approvalOverrideActive: true });
    ctx.setMessage(`Next submission will use ${composerCommand} access`);
    return;
  }
  if (composerCommand === "reset" && tokens.length === 1) {
    ctx.resetDraft();
    ctx.setMessage("Draft overrides reset; workspace retained");
    return;
  }
  if (command === "/approvals") {
    const requested = tokens[1];
    if (!requested) { ctx.setMessage(`Approval policy: ${draft.approvalMode}`); return; }
    if (!["strict", "contained", "unrestricted"].includes(requested)) throw new Error("Usage: /approvals strict|contained|unrestricted");
    ctx.setDraft({ approvalMode: requested as ApprovalMode, approvalOverrideActive: true });
    ctx.setMessage(`Next submission will use ${requested} approvals`);
    return;
  }
  if (command === "/secrets" || command === "/env") {
    const requested = tokens.slice(1).join(" ").split(/[\s,]+/).map((name) => name.trim()).filter(Boolean);
    if (requested.length === 0) { ctx.setMessage(draft.allowSecrets.length ? `Environment grants: ${draft.allowSecrets.join(", ")}` : "No environment variables granted"); return; }
    if (requested.length === 1 && requested[0] === "none") { ctx.setDraft({ allowSecrets: [] }); ctx.setMessage("Environment grants cleared"); return; }
    const invalid = requested.find((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
    if (invalid) throw new Error(`Invalid environment variable name '${invalid}'`);
    ctx.setDraft({ allowSecrets: [...new Set(requested)] });
    ctx.setMessage(`New sessions may access: ${[...new Set(requested)].join(", ")}`);
    return;
  }

  // Session deletion
  if (command === "/delete-session") {
    const prefix = tokens[1];
    if (!prefix) throw new Error("Usage: /delete-session <session-id> confirm");
    const matches = snapshot.sessions.filter((session) => session.id.startsWith(prefix));
    if (matches.length !== 1) throw new Error(matches.length === 0 ? "Session not found" : "Session id prefix is ambiguous");
    if (tokens[2] !== "confirm") throw new Error(`Deletion is permanent. Re-run: /delete-session ${matches[0]!.id.slice(0, 8)} confirm`);
    await client.deleteSession({ sessionId: matches[0]!.id });
    ctx.onAction({ type: "clear" });
    await ctx.refresh();
    return;
  }

  // Approvals
  if (command === "/approve" || command === "/deny") {
    const id = tokens[1] ?? snapshot.approvals.find((item) => item.status === "pending" && item.agentId === selectedAgent?.id)?.id;
    if (!id) throw new Error("No pending approval");
    const approval = snapshot.approvals.find((item) => item.id === id);
    if (approval?.kind === "input" && command === "/approve") throw new Error("Use /answer <approval-id> <json> for input requests");
    await client.resolveApproval(id, command === "/approve", approval?.kind === "plan");
    await ctx.refresh();
    return;
  }
  if (command === "/answer") {
    const id = tokens[1] ?? snapshot.approvals.find((item) => item.status === "pending" && item.kind === "input" && item.agentId === selectedAgent?.id)?.id;
    if (!id) throw new Error("Usage: /answer <approval-id> <json>");
    const offset = tokens[1] === id ? 2 : 1;
    const response = JSON.parse(tokens.slice(offset).join(" ") || "{}");
    await client.resolveApproval(id, true, false, response);
    await ctx.refresh();
    return;
  }

  // Agent controls
  if (["/pause", "/cancel", "/retry"].includes(command ?? "")) {
    const id = tokens[1] ?? selectedAgent?.id;
    if (!id) throw new Error("Agent id required");
    await client.commandAgent(id, { type: command!.slice(1) as "pause" | "cancel" | "retry" });
    await ctx.refresh();
    return;
  }
  if (command === "/message") {
    const id = selectedAgent?.id;
    const message = trimmed.slice(command.length).trim();
    if (!id || !message) throw new Error("Usage: /message <message to the selected agent>");
    await client.commandAgent(id, buildFollowup(draft, message, selectedAgent));
    ctx.resetDraft();
    await ctx.refresh();
    return;
  }
  if (command === "/steer") {
    const id = tokens[1];
    if (!id) throw new Error("Usage: /steer <agent-id> <message>");
    await client.commandAgent(id, buildFollowup(draft, tokens.slice(2).join(" "), snapshot.agents.find((agent) => agent.id === id)));
    ctx.resetDraft();
    await ctx.refresh();
    return;
  }
  if (command === "/fork") {
    const id = tokens[1];
    if (!id) throw new Error("Usage: /fork <agent-id> [route]");
    await client.commandAgent(id, { type: "fork", route: tokens[2] });
    await ctx.refresh();
    return;
  }
  if (command === "/reassign") {
    const id = tokens[1];
    const route = tokens[2];
    if (!id || !route) throw new Error("Usage: /reassign <agent-id> <route>");
    await client.commandAgent(id, { type: "reassign", route });
    await ctx.refresh();
    return;
  }
  if (command === "/merge") {
    const id = tokens[1] ?? selectedAgent?.id;
    if (!id) throw new Error("Usage: /merge <agent-id> [parent|session]");
    await client.commandAgent(id, { type: "merge", target: tokens[2] === "session" ? "session" : "parent" });
    await ctx.refresh();
    return;
  }
  if (command === "/cleanup") {
    const id = tokens[1] ?? selectedAgent?.id;
    if (!id) throw new Error("Usage: /cleanup <agent-id>");
    await client.commandAgent(id, { type: "cleanup_worktree" });
    await ctx.refresh();
    return;
  }

  // Settings commands (/auto-routing, /skill, /try, /mcp-add, /mcp-reconnect, /local-tool, /config, /eval-cancel)
  if (command) {
    const settingsResult = await runSettingsCommand(command, tokens.slice(1), {
      client,
      workspace: sessionWorkspace,
      routingProfile: selectedSession?.routingProfile ?? draft.routingProfile,
      models: modelCatalog,
      openSession: ctx.onSession,
    });
    if (settingsResult !== undefined) {
      ctx.setMessage(settingsResult);
      await ctx.refresh();
      return;
    }
  }

  // Discovery, workflows, workstyle, limits, evals, login
  if (command === "/providers") {
    const providers = await client.providers();
    ctx.setMessage(`${providers.accounts.map((account) => `${account.label}: ${account.authenticated ? "connected" : account.error ?? "disconnected"}`).join(" · ")} · ${providers.models.length} models`);
    await ctx.refresh();
    return;
  }
  if (command === "/mcp") {
    const servers = await client.mcpStatus() as Array<{ server: string; status: string; tools: number }>;
    ctx.setMessage(servers.length ? servers.map((server) => `${server.server}:${server.status}(${server.tools} tools)`).join(" · ") : "No MCP servers configured");
    await ctx.refresh();
    return;
  }
  if (command === "/workflows") {
    const workflows = await client.rpc<Array<{ id: string }>>("workflows.list");
    ctx.setMessage(workflows.length ? workflows.map((workflow) => workflow.id).join(", ") : "No workflows discovered");
    await ctx.refresh();
    return;
  }
  if (command === "/workflow") {
    const workflowId = tokens[1];
    if (!workflowId) { await ctx.openPicker("workflow"); return; }
    const args = JSON.parse(tokens.slice(2).join(" ") || "{}");
    const created = await client.startWorkflow({
      workflowId,
      args,
      workspace: sessionWorkspace,
      routingProfile: draft.routingProfile,
      routeOverrides: draft.rootRoute ? { root: draft.rootRoute } : {},
      profile: "general",
      capabilityMode: draft.capabilityMode,
      skills: draft.sessionSkills,
      tools: draft.sessionTools,
      approvalMode: draft.approvalMode,
      allowSecrets: draft.allowSecrets,
    });
    ctx.onSession(created.id);
    ctx.resetDraft();
    await ctx.refresh();
    return;
  }
  if (command === "/workstyle") {
    const requested = tokens[1];
    if (!requested) { await ctx.openPicker("workstyle"); return; }
    ctx.setDraft({ orchestration: workStyleOrchestration(requested) });
    ctx.setMessage(`Work style: ${requested}`);
    return;
  }
  if (command === "/limits") {
    const values = tokens.slice(1).map(Number);
    if (values.length !== 3 || values.some((value) => !Number.isInteger(value))) throw new Error("Usage: /limits <depth> <children-per-agent> <total-agents>");
    ctx.setDraft({ orchestration: { ...draft.orchestration, maxDepth: values[0]!, maxChildrenPerAgent: values[1]!, maxAgentsPerSession: values[2]! } });
    ctx.setMessage(`Agent limits: depth ${values[0]}, children ${values[1]}, total ${values[2]}`);
    return;
  }
  if (command === "/evals") {
    const suites = await client.evalSuites();
    ctx.setMessage(suites.length ? suites.map((suite) => `${suite.id} (${suite.cases.length} cases, rev ${suite.revision})`).join(" · ") : "No evaluation suites discovered");
    await ctx.refresh();
    return;
  }
  if (command === "/eval") {
    const suiteId = tokens[1];
    if (!suiteId) throw new Error("Usage: /eval <suite-id>");
    const run = await client.startEval({ suiteId, routeOverrides: draft.rootRoute ? { root: draft.rootRoute } : {} });
    ctx.setMessage(`Evaluation started: ${run.id.slice(0, 8)} · ${run.trialCount} trials${draft.rootRoute ? ` · ${draft.rootRoute}` : ""}`);
    await ctx.refresh();
    return;
  }
  if (command === "/eval-runs") {
    const runs = await client.evalRuns(tokens[1]);
    ctx.setMessage(runs.length ? runs.slice(0, 10).map((run) => `${run.id.slice(0, 8)}:${run.suiteId}:${run.status}:${Math.round(run.score * 100)}%`).join(" · ") : "No evaluation runs");
    await ctx.refresh();
    return;
  }
  if (command === "/eval-run") {
    const prefix = tokens[1];
    if (!prefix) throw new Error("Usage: /eval-run <run-id>");
    const matches = (await client.evalRuns()).filter((run) => run.id.startsWith(prefix));
    if (matches.length !== 1) throw new Error(matches.length === 0 ? "Evaluation run not found" : "Evaluation run id prefix is ambiguous");
    const detail = await client.evalRun(matches[0]!.id);
    ctx.setMessage(detail.trials.map((trial: EvalTrial) => `${trial.caseId}:${trial.status}:${Math.round(trial.score * 100)}%${trial.sessionId ? `:session=${trial.sessionId.slice(0, 8)}` : ""}`).join(" · "));
    await ctx.refresh();
    return;
  }
  if (command === "/login") {
    const provider = tokens[1];
    const result: { authUrl?: string; userCode?: string } = provider === "chatgpt" || provider === "codex"
      ? await client.rpc("provider.login.start", { provider: "openai", runtime: "codex", method: tokens[2] === "device-code" ? "device-code" : "browser" })
      : provider === "claude"
        ? await client.rpc<{ authUrl?: string }>("provider.login.start", { provider: "anthropic", runtime: "claude" })
        : provider === "gemini" || provider === "google"
          ? await client.rpc<{ authUrl?: string }>("provider.login.start", { provider: "google", runtime: "gemini" })
          : provider === "openrouter"
            ? await client.rpc<{ authUrl?: string }>("provider.login.start", { provider: "openrouter", runtime: "api", authName: tokens[2] ?? "openrouter-api" })
            : (() => { throw new Error("Usage: /login chatgpt [device-code] | claude | gemini | openrouter [auth-name] · API keys: /credential <openai-api|anthropic-api|google-api|openrouter-api|typesafe-api>"); })();
    ctx.setMessage(result.authUrl
      ? `Open this URL: ${result.authUrl}${result.userCode ? ` · Enter code: ${result.userCode}` : ""}`
      : provider === "claude"
        ? "Complete the official Claude Code login in the Terminal window"
        : provider === "gemini" || provider === "google"
          ? "Complete the official Gemini CLI Google sign-in in the Terminal window"
          : "Login started");
    await ctx.refresh();
    return;
  }
  if (command === "/logout") {
    const target = tokens[1];
    if (target === "chatgpt" || target === "codex") {
      await client.rpc("provider.logout", { provider: "openai", runtime: "codex" });
      ctx.setMessage("Signed out of ChatGPT");
    } else if (target === "claude") {
      await client.rpc("provider.logout", { provider: "anthropic", runtime: "claude" });
      ctx.setMessage("Signed out of Claude");
    } else if (target === "gemini" || target === "google") {
      await client.rpc("provider.logout", { provider: "google", runtime: "gemini" });
      ctx.setMessage("Signed out of Gemini");
    } else if (target && /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(target)) {
      await client.rpc("auth.delete", { name: target });
      ctx.setMessage(`Removed '${target}' from macOS Keychain`);
    } else {
      throw new Error("Usage: /logout chatgpt | claude | gemini | <credential-name>");
    }
    ctx.setModelCatalog(await client.models(selectedSession?.routingProfile ?? draft.routingProfile, true));
    await ctx.refresh();
    return;
  }

  // New session with explicit prefix (/new, /code, /plan, /research, /general, /auto, /yolo) OR follow-up OR new chat prompt
  let profile: TaskProfileRequest = draft.taskProfile;
  let prompt = trimmed;
  let invocationApprovalMode = draft.approvalMode;
  let yolo = false;
  if (command === "/new") {
    prompt = tokens.slice(1).join(" ");
  } else if (["auto", "plan", "code", "research", "general"].includes(composerCommand ?? "")) {
    profile = composerCommand as TaskProfileRequest;
    prompt = tokens.slice(1).join(" ");
  } else if (command === "/yolo") {
    yolo = true;
    invocationApprovalMode = "unrestricted";
    profile = tokens[1] && ["plan", "code", "research", "general"].includes(tokens[1]) ? tokens[1] as Exclude<TaskProfileRequest, "auto"> : "code";
    prompt = tokens.slice(profile === "code" && tokens[1] !== "code" ? 1 : 2).join(" ");
  } else if (command?.startsWith("/")) {
    throw new Error(`Unknown command '${command}'`);
  } else if (selectedAgent) {
    const guidingPastApproval = snapshot.approvals.some((approval) => approval.status === "pending" && approval.agentId === selectedAgent.id);
    await client.commandAgent(selectedAgent.id, buildFollowup(draft, trimmed, selectedAgent));
    ctx.resetDraft();
    await ctx.refresh();
    ctx.setMessage(guidingPastApproval ? "Guidance sent; pending request declined" : `Message sent to ${selectedAgent.role}`);
    return;
  }

  if (!prompt) throw new Error(`Usage: ${command} <task>`);
  const created = await client.createSession({
    prompt,
    profile,
    capabilityMode: draft.capabilityMode,
    routingProfile: draft.routingProfile,
    workspace: sessionWorkspace,
    routeOverrides: draft.rootRoute ? { root: draft.rootRoute } : {},
    skills: draft.sessionSkills,
    tools: draft.sessionTools,
    images: draft.pendingImages.map((imagePath) => ({ path: imagePath, mediaType: imageMediaType(imagePath) })),
    approvalMode: invocationApprovalMode,
    allowSecrets: draft.allowSecrets,
    yolo,
    orchestration: draft.orchestration,
  });
  ctx.onSession(created.id);
  ctx.resetDraft();
  await ctx.refresh();
}
