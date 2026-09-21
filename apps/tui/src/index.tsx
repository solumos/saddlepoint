#!/usr/bin/env node
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Text, render, useApp, useInput } from "ink";
import TextInput from "ink-text-input";
import { discoverDaemon, HarnessClient } from "@saddlepoint/client";
import {
  canonicalComposerCommand,
  composerCommandFragment,
  composerSkillMentionFragment,
  replaceComposerSkillMention,
} from "@saddlepoint/protocol";
import type { Agent, ApprovalMode, AvailableModelRoute, CapabilityMode, EvalTrial, ModelRouteCatalog, OrchestrationPolicy, SkillSummary, Snapshot, TaskProfileRequest } from "@saddlepoint/protocol";
import { buildTuiFollowupCommand, suggestionWindow, tuiCommandMatches, type TuiCommandSuggestion } from "./commands.js";

type PickerKind = "skills" | "tools" | "model" | "routing" | "workflow" | "workstyle";

interface PickerOption {
  id: string;
  label: string;
  description: string;
}

interface PickerState {
  kind: PickerKind;
  options: PickerOption[];
  selected: string[];
  query: string;
  index: number;
}

function statusColor(status: string): "green" | "yellow" | "red" | "gray" | "cyan" {
  if (["completed", "passed"].includes(status)) return "green";
  if (["failed", "error", "cancelled"].includes(status)) return "red";
  if (["waiting_approval", "waiting_tool", "paused"].includes(status)) return "yellow";
  if (status === "running") return "cyan";
  return "gray";
}

function imageMediaType(filePath: string): "image/png" | "image/jpeg" | "image/gif" | "image/webp" {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".gif") return "image/gif";
  if (extension === ".webp") return "image/webp";
  throw new Error("Images must be PNG, JPEG, GIF, or WebP files");
}

function compactText(value: string, limit = 48): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}

function AgentTree({ agents, rootId }: { agents: Agent[]; rootId: string | null }) {
  const children = useMemo(() => {
    const map = new Map<string | null, Agent[]>();
    for (const agent of agents) map.set(agent.parentId, [...(map.get(agent.parentId) ?? []), agent]);
    return map;
  }, [agents]);
  const renderAgent = (agent: Agent, depth: number): React.ReactNode => (
    <React.Fragment key={agent.id}>
      <Text>{"  ".repeat(depth)}<Text color={statusColor(agent.status)}>●</Text> {agent.role} <Text dimColor>{agent.routingPinned ? "Manual" : "Auto"} · {agent.routeSnapshot?.model ?? agent.route} · {agent.routeSnapshot?.reasoning ?? "default thinking"} · {agent.status} · {agent.id.slice(0, 8)}</Text></Text>
      {agent.routingDecision?.adjudication && <Text dimColor>{"  ".repeat(depth + 1)}{agent.routingDecision.adjudication.reason}{agent.routingDecision.adjudication.confidence !== undefined ? ` · confidence ${Math.round(agent.routingDecision.adjudication.confidence * 100)}%` : ""} · {agent.routingDecision.adjudication.durationMs} ms</Text>}
      {(children.get(agent.id) ?? []).map((child) => renderAgent(child, depth + 1))}
    </React.Fragment>
  );
  if (!rootId) return null;
  const root = agents.find((agent) => agent.id === rootId);
  return root ? renderAgent(root, 0) : null;
}

function App({ client, initial, initialWorkspace, initialModels, initialSkills }: { client: HarnessClient; initial: Snapshot; initialWorkspace: string; initialModels: ModelRouteCatalog; initialSkills: SkillSummary[] }) {
  const { exit } = useApp();
  const [snapshot, setSnapshot] = useState(initial);
  const [input, setInput] = useState("");
  const [inputRevision, setInputRevision] = useState(0);
  const [message, setMessage] = useState("Connected");
  const [sessionWorkspace, setSessionWorkspace] = useState(initialWorkspace);
  const [taskProfile, setTaskProfile] = useState<TaskProfileRequest>("auto");
  const [routingProfile, setRoutingProfile] = useState("default");
  const [rootRoute, setRootRoute] = useState("");
  const [automaticRoute, setAutomaticRoute] = useState(false);
  const [modelCatalog, setModelCatalog] = useState(initialModels);
  const [modelResults, setModelResults] = useState<AvailableModelRoute[]>([]);
  const [sessionSkills, setSessionSkills] = useState<string[]>([]);
  const [skillCatalog, setSkillCatalog] = useState(initialSkills);
  const [sessionTools, setSessionTools] = useState<string[]>([]);
  const [capabilityMode, setCapabilityMode] = useState<CapabilityMode>("default");
  const [capabilityOverrideActive, setCapabilityOverrideActive] = useState(false);
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("contained");
  const [approvalOverrideActive, setApprovalOverrideActive] = useState(false);
  const [allowSecrets, setAllowSecrets] = useState<string[]>([]);
  const [pendingImages, setPendingImages] = useState<string[]>([]);
  const defaultOrchestration: OrchestrationPolicy = { planning: "auto", evaluation: "auto", delegation: "auto", maxDepth: 3, maxChildrenPerAgent: 4, maxAgentsPerSession: 32 };
  const [orchestration, setOrchestration] = useState<OrchestrationPolicy>(defaultOrchestration);
  const [picker, setPicker] = useState<PickerState>();
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [selectedSessionId, setSelectedSessionId] = useState<string | undefined>(initial.sessions.find((session) => session.origin.kind !== "evaluation")?.id);
  const selectedSession = snapshot.sessions.find((session) => session.id === selectedSessionId) ?? snapshot.sessions[0];
  const refresh = useCallback(async () => setSnapshot(await client.snapshot()), [client]);
  const updateInteractiveInput = (update: React.SetStateAction<string>) => {
    setInput(update);
    setInputRevision((current) => current + 1);
  };

  const resetDraft = () => {
    setTaskProfile("auto"); setRoutingProfile("default"); setRootRoute(""); setAutomaticRoute(false); setSessionSkills([]); setSessionTools([]); setCapabilityMode("default"); setCapabilityOverrideActive(false);
    setApprovalMode("contained"); setApprovalOverrideActive(false); setAllowSecrets([]); setPendingImages([]); setOrchestration(defaultOrchestration); setModelResults([]); setPicker(undefined);
  };

  useEffect(() => client.subscribe(snapshot.lastSequence, () => void refresh(), (state) => setMessage(`Events: ${state}`)), [client, refresh]);

  const composerContext = selectedSession?.rootAgentId ? "followup" : "task";
  const commandFragment = composerCommandFragment(input);
  const paletteCommands = commandFragment ? tuiCommandMatches(commandFragment.query, composerContext) : [];
  const mentionFragment = commandFragment ? null : composerSkillMentionFragment(input);
  const mentionSuggestions = mentionFragment ? skillCatalog
    .filter((skill) => skill.active && (!mentionFragment.query || `${skill.name} ${skill.description ?? ""}`.toLowerCase().includes(mentionFragment.query)))
    .slice(0, 8) : [];
  const pickerOptions = picker ? picker.options.filter((option) => {
    const needle = picker.query.trim().toLowerCase();
    return !needle || `${option.label} ${option.id} ${option.description}`.toLowerCase().includes(needle);
  }) : [];
  const paletteVisible = suggestionWindow(paletteCommands, paletteIndex);
  const pickerVisible = suggestionWindow(pickerOptions, picker?.index ?? 0);

  useEffect(() => setPaletteIndex(0), [commandFragment?.query, composerContext]);
  useEffect(() => setMentionIndex(0), [mentionFragment?.query]);

  const openPicker = async (kind: PickerKind) => {
    updateInteractiveInput("");
    setMessage(`Loading ${kind}…`);
    try {
      let options: PickerOption[] = [];
      let selected: string[] = [];
      if (kind === "skills") {
        const skills = await client.skills();
        setSkillCatalog(skills);
        options = skills.filter((skill) => skill.active).map((skill) => ({ id: skill.name, label: `@${skill.name}`, description: skill.description ?? `${skill.source} skill` }));
        selected = [...new Set([...(selectedSession?.selectedSkills ?? []), ...sessionSkills])];
      } else if (kind === "tools") {
        const catalog = await client.capabilities({ includeDisabled: false, limit: 500 });
        options = catalog.tools.map((tool) => ({ id: tool.name, label: tool.name, description: `${tool.description} · ${tool.risk}` }));
        selected = [...new Set([...(selectedSession?.selectedTools ?? []), ...sessionTools])];
      } else if (kind === "model") {
        const activeRoutingProfile = selectedSession?.routingProfile ?? routingProfile;
        const catalog = await client.models(activeRoutingProfile, true);
        setModelCatalog(catalog);
        options = [{ id: "", label: "Auto · Jev", description: "Select a model and thinking level for each message" }, ...catalog.routes.map((route) => ({ id: route.route, label: route.displayName, description: `${route.provider}/${route.runtime} · ${route.route}` }))];
        selected = [rootRoute];
      } else if (kind === "routing") {
        const result = await client.rpc<{ config: { profiles: Record<string, { defaultRoute?: string }> } }>("config.get");
        options = Object.entries(result.config.profiles).map(([name, profile]) => ({ id: name, label: name, description: profile.defaultRoute ?? "Configured routing profile" }));
        selected = [routingProfile];
      } else if (kind === "workflow") {
        const workflows = await client.rpc<Array<{ id: string; description?: string }>>("workflows.list");
        options = workflows.map((workflow) => ({ id: workflow.id, label: workflow.id, description: workflow.description ?? "Workflow" }));
      } else {
        options = [
          { id: "automatic", label: "Automatic", description: "Let Saddlepoint choose planning and delegation." },
          { id: "solo", label: "Solo", description: "Keep work on Root without delegation." },
          { id: "thorough", label: "Thorough", description: "Always plan, review, and allow delegation." },
        ];
      }
      setPicker({ kind, options, selected, query: "", index: 0 });
      setMessage(kind === "skills" || kind === "tools" ? "Space toggles · Enter applies · Esc cancels" : "Enter selects · Esc cancels");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const applyWorkStyle = (requested: string) => {
    if (requested === "automatic") setOrchestration(defaultOrchestration);
    else if (requested === "solo") setOrchestration({ ...defaultOrchestration, delegation: "disabled", maxDepth: 0, maxChildrenPerAgent: 0, maxAgentsPerSession: 1 });
    else if (requested === "thorough") setOrchestration({ ...defaultOrchestration, planning: "always", evaluation: "always", delegation: "allowed" });
    else throw new Error("Usage: /workstyle automatic|solo|thorough");
    setMessage(`Work style: ${requested}`);
  };

  const acceptPicker = () => {
    if (!picker) return;
    if (picker.kind === "skills") {
      setSessionSkills(picker.selected); setCapabilityMode("custom"); setCapabilityOverrideActive(true);
      setMessage(`Custom skills: ${picker.selected.length ? picker.selected.join(", ") : "none"}`);
    } else if (picker.kind === "tools") {
      setSessionTools(picker.selected); setCapabilityMode("custom"); setCapabilityOverrideActive(true);
      setMessage(`Custom tools: ${picker.selected.length ? picker.selected.join(", ") : "none"}`);
    } else {
      const option = pickerOptions[picker.index] ?? pickerOptions[0];
      if (!option) { setMessage(`No matching ${picker.kind}`); return; }
      if (picker.kind === "model") { setRootRoute(option.id); setAutomaticRoute(!option.id); setMessage(option.id ? `Next submission will use ${option.label}` : "Next submission will use automatic routing"); }
      else if (picker.kind === "routing") {
        setRoutingProfile(option.id); setRootRoute(""); setMessage(`Next task will use routing profile ${option.id}`);
        void client.models(option.id).then(setModelCatalog, (error) => setMessage(error instanceof Error ? error.message : String(error)));
      } else if (picker.kind === "workflow") { updateInteractiveInput(`/workflow ${option.id} `); setMessage("Add optional JSON arguments, then press Enter"); }
      else applyWorkStyle(option.id);
    }
    setPicker(undefined);
  };

  const followupCommand = (followupMessage: string) => buildTuiFollowupCommand(followupMessage, {
    images: pendingImages.map((imagePath) => ({ path: imagePath, mediaType: imageMediaType(imagePath) })),
    route: rootRoute || (automaticRoute ? null : undefined),
    capabilityMode: capabilityOverrideActive ? capabilityMode : undefined,
    tools: sessionTools,
    skills: sessionSkills,
    approvalMode: approvalOverrideActive ? approvalMode : undefined,
  });

  const submit = async (value: string) => {
    setInput("");
    setModelResults([]);
    const trimmed = value.trim();
    if (!trimmed) return;
    if (trimmed === "/quit" || trimmed === "/q") { exit(); return; }
    try {
      const tokens = trimmed.split(/\s+/);
      const command = tokens[0];
      const composerCommand = command ? canonicalComposerCommand(command) : undefined;
      if (["auto", "general", "code", "research", "plan"].includes(composerCommand ?? "") && tokens.length === 1) {
        setTaskProfile(composerCommand as TaskProfileRequest);
        setMessage(`Next task profile: ${composerCommand}`);
        return;
      } else if (command === "/sessions") {
        const sessions = snapshot.sessions.filter((session) => session.origin.kind !== "evaluation");
        setMessage(sessions.length
          ? sessions.map((session) => `${session.id.slice(0, 8)}:${session.title}`).join(" · ")
          : "No sessions yet");
        return;
      } else if (command === "/session") {
        const prefix = tokens[1];
        if (!prefix) throw new Error("Usage: /session <session-id>");
        const matches = snapshot.sessions.filter((session) => session.id.startsWith(prefix));
        if (matches.length !== 1) throw new Error(matches.length === 0 ? "Session not found" : "Session id prefix is ambiguous");
        setSelectedSessionId(matches[0]!.id);
        setMessage(`Selected session: ${matches[0]!.title}`);
        return;
      } else if (command === "/cwd") {
        const requested = trimmed.slice(command.length).trim();
        if (!requested) { setMessage(`Working directory: ${sessionWorkspace}`); return; }
        const expanded = requested === "~" ? os.homedir() : requested.startsWith("~/") ? path.join(os.homedir(), requested.slice(2)) : requested;
        const candidate = path.resolve(sessionWorkspace, expanded);
        let details;
        try { details = await stat(candidate); } catch { throw new Error(`Working directory does not exist: ${candidate}`); }
        if (!details.isDirectory()) throw new Error(`Working directory is not a directory: ${candidate}`);
        setSessionWorkspace(candidate);
        setMessage(`New sessions will use: ${candidate}`);
        return;
      } else if (command === "/routing") {
        const requested = tokens[1];
        if (!requested) { await openPicker("routing"); return; }
        const result = await client.rpc<{ config: { profiles: Record<string, unknown> } }>("config.get");
        const available = Object.keys(result.config.profiles);
        if (!available.includes(requested)) throw new Error(`Unknown routing profile '${requested}'. Available: ${available.join(", ")}`);
        setRoutingProfile(requested);
        setRootRoute("");
        setModelCatalog(await client.models(requested));
        setMessage(`New sessions will use routing profile: ${requested}`);
        return;
      } else if (command === "/models") {
        const query = tokens.slice(1).join(" ").toLowerCase();
        const catalog = await client.models(routingProfile, true);
        const matches = catalog.routes.filter((entry) => !query || `${entry.displayName} ${entry.model} ${entry.provider} ${entry.runtime} ${entry.route}`.toLowerCase().includes(query));
        setModelCatalog(catalog);
        setModelResults(matches.slice(0, 20));
        setMessage(`${matches.length} model${matches.length === 1 ? "" : "s"}${matches.length > 20 ? " · showing 20" : ""}`);
        return;
      } else if (command === "/model") {
        const requested = tokens.slice(1).join(" ");
        if (!requested) {
          await openPicker("model");
          return;
        }
        if (requested === "auto") { setRootRoute(""); setAutomaticRoute(true); setMessage("Automatic model routing selected"); return; }
        const exact = modelCatalog.routes.filter((entry) => entry.route === requested || entry.model === requested);
        const fuzzy = exact.length ? exact : modelCatalog.routes.filter((entry) => entry.displayName.toLowerCase() === requested.toLowerCase());
        if (fuzzy.length !== 1) throw new Error(fuzzy.length === 0 ? `Model '${requested}' is not available` : `Model '${requested}' matches multiple routes; use /models ${requested}`);
        setRootRoute(fuzzy[0]!.route); setAutomaticRoute(false);
        setMessage(`New sessions will use ${fuzzy[0]!.displayName} via ${fuzzy[0]!.provider}/${fuzzy[0]!.runtime}`);
        return;
      } else if (command === "/attach") {
        const requested = trimmed.slice(command.length).trim();
        if (!requested) {
          setMessage(pendingImages.length ? `Attached: ${pendingImages.join(", ")}` : "No images attached");
          return;
        }
        const expanded = requested === "~" ? os.homedir() : requested.startsWith("~/") ? path.join(os.homedir(), requested.slice(2)) : requested;
        const candidate = path.resolve(sessionWorkspace, expanded);
        let details;
        try { details = await stat(candidate); } catch { throw new Error(`Image does not exist: ${candidate}`); }
        if (!details.isFile()) throw new Error(`Image is not a file: ${candidate}`);
        imageMediaType(candidate);
        setPendingImages((current) => current.includes(candidate) ? current : [...current, candidate]);
        setMessage(`Image ready for the next message: ${path.basename(candidate)}`);
        return;
      } else if (command === "/detach") {
        setPendingImages([]);
        setMessage("Image attachments cleared");
        return;
      } else if (command === "/skills" && tokens.length === 1) {
        await openPicker("skills"); return;
      } else if (command === "/use-skills" || (command === "/skills" && tokens.length > 1)) {
        const requested = tokens.slice(1).join(" ").split(",").map((name) => name.trim()).filter(Boolean);
        const available = await client.skills();
        if (requested.length === 0 || (requested.length === 1 && requested[0] === "none")) {
          setSessionSkills([]);
          setMessage("New sessions will not attach skills");
          return;
        }
        const missing = requested.filter((name) => !available.some((skill) => skill.name === name));
        if (missing.length > 0) throw new Error(`Unknown skill${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
        setSessionSkills(requested);
        if (command === "/skills") { setCapabilityMode("custom"); setCapabilityOverrideActive(true); }
        setMessage(`Next submission will attach: ${requested.join(", ")}`);
        return;
      } else if (command === "/tools") {
        const requested = tokens.slice(1).join(" ").split(",").map((name) => name.trim()).filter(Boolean);
        if (requested.length === 0) { await openPicker("tools"); return; }
        const catalog = await client.capabilities({ includeDisabled: false, limit: 500 });
        const missing = requested.filter((name) => !catalog.tools.some((tool) => tool.name === name));
        if (missing.length > 0) throw new Error(`Unknown or disabled tool${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`);
        setSessionTools([...new Set(requested)]); setCapabilityMode("custom"); setCapabilityOverrideActive(true);
        setMessage(`Custom tools: ${[...new Set(requested)].join(", ")}`);
        return;
      } else if (composerCommand === "default" && tokens.length === 1) {
        setCapabilityMode("default"); setCapabilityOverrideActive(true); setSessionTools([]); setSessionSkills([]); setMessage("Next submission will use default capabilities"); return;
      } else if (composerCommand === "all" && tokens.length === 1) {
        setCapabilityMode("all"); setCapabilityOverrideActive(true); setSessionTools([]); setMessage("Next submission may use all enabled capabilities lazily"); return;
      } else if (["safe", "ask", "dangerous"].includes(composerCommand ?? "") && tokens.length === 1) {
        const mode = composerCommand === "safe" ? "contained" : composerCommand === "ask" ? "strict" : "unrestricted";
        setApprovalMode(mode); setApprovalOverrideActive(true); setMessage(`Next submission will use ${composerCommand} access`); return;
      } else if (composerCommand === "reset" && tokens.length === 1) {
        resetDraft(); setMessage("Draft overrides reset; workspace retained"); return;
      } else if (command === "/approvals") {
        const requested = tokens[1];
        if (!requested) { setMessage(`Approval policy: ${approvalMode}`); return; }
        if (!["strict", "contained", "unrestricted"].includes(requested)) throw new Error("Usage: /approvals strict|contained|unrestricted");
        setApprovalMode(requested as ApprovalMode);
        setApprovalOverrideActive(true);
        setMessage(`Next submission will use ${requested} approvals`);
        return;
      } else if (command === "/secrets" || command === "/env") {
        const requested = tokens.slice(1).join(" ").split(/[\s,]+/).map((name) => name.trim()).filter(Boolean);
        if (requested.length === 0) { setMessage(allowSecrets.length ? `Environment grants: ${allowSecrets.join(", ")}` : "No environment variables granted"); return; }
        if (requested.length === 1 && requested[0] === "none") {
          setAllowSecrets([]);
          setMessage("Environment grants cleared");
          return;
        }
        const invalid = requested.find((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
        if (invalid) throw new Error(`Invalid environment variable name '${invalid}'`);
        setAllowSecrets([...new Set(requested)]);
        setMessage(`New sessions may access: ${[...new Set(requested)].join(", ")}`);
        return;
      } else if (command === "/delete-session") {
        const prefix = tokens[1];
        if (!prefix) throw new Error("Usage: /delete-session <session-id> confirm");
        const matches = snapshot.sessions.filter((session) => session.id.startsWith(prefix));
        if (matches.length !== 1) throw new Error(matches.length === 0 ? "Session not found" : "Session id prefix is ambiguous");
        if (tokens[2] !== "confirm") throw new Error(`Deletion is permanent. Re-run: /delete-session ${matches[0]!.id.slice(0, 8)} confirm`);
        await client.deleteSession({ sessionId: matches[0]!.id });
      } else if (command === "/approve" || command === "/deny") {
        const id = tokens[1] ?? snapshot.approvals.find((item) => item.status === "pending" && item.sessionId === selectedSession?.id)?.id;
        if (!id) throw new Error("No pending approval");
        const approval = snapshot.approvals.find((item) => item.id === id);
        if (approval?.kind === "input" && command === "/approve") throw new Error("Use /answer <approval-id> <json> for input requests");
        await client.resolveApproval(id, command === "/approve", approval?.kind === "plan");
      } else if (command === "/answer") {
        const id = tokens[1] ?? snapshot.approvals.find((item) => item.status === "pending" && item.kind === "input" && item.sessionId === selectedSession?.id)?.id;
        if (!id) throw new Error("Usage: /answer <approval-id> <json>");
        const offset = tokens[1] === id ? 2 : 1;
        const response = JSON.parse(tokens.slice(offset).join(" ") || "{}");
        await client.resolveApproval(id, true, false, response);
      } else if (["/pause", "/resume", "/cancel", "/retry"].includes(command ?? "")) {
        const id = tokens[1] ?? selectedSession?.rootAgentId;
        if (!id) throw new Error("Agent id required");
        await client.commandAgent(id, { type: command!.slice(1) as "pause" | "resume" | "cancel" | "retry" });
      } else if (command === "/message") {
        const id = selectedSession?.rootAgentId;
        const message = trimmed.slice(command.length).trim();
        if (!id || !message) throw new Error("Usage: /message <message to the current root agent>");
        await client.commandAgent(id, followupCommand(message));
        resetDraft();
      } else if (command === "/steer") {
        const id = tokens[1];
        if (!id) throw new Error("Usage: /steer <agent-id> <message>");
        await client.commandAgent(id, followupCommand(tokens.slice(2).join(" ")));
        resetDraft();
      } else if (command === "/fork") {
        const id = tokens[1];
        if (!id) throw new Error("Usage: /fork <agent-id> [route]");
        await client.commandAgent(id, { type: "fork", route: tokens[2] });
      } else if (command === "/reassign") {
        const id = tokens[1];
        const route = tokens[2];
        if (!id || !route) throw new Error("Usage: /reassign <agent-id> <route>");
        await client.commandAgent(id, { type: "reassign", route });
      } else if (command === "/merge") {
        const id = tokens[1] ?? selectedSession?.rootAgentId;
        if (!id) throw new Error("Usage: /merge <agent-id> [parent|session]");
        await client.commandAgent(id, { type: "merge", target: tokens[2] === "session" ? "session" : "parent" });
      } else if (command === "/cleanup") {
        const id = tokens[1] ?? selectedSession?.rootAgentId;
        if (!id) throw new Error("Usage: /cleanup <agent-id>");
        await client.commandAgent(id, { type: "cleanup_worktree" });
      } else if (command === "/providers") {
        const providers = await client.providers();
        setMessage(`${providers.accounts.map((account) => `${account.label}: ${account.authenticated ? "connected" : account.error ?? "disconnected"}`).join(" · ")} · ${providers.models.length} models`);
      } else if (command === "/skills") {
        const skills = await client.skills();
        setMessage(skills.length ? skills.map((skill) => skill.name).join(", ") : "No skills discovered");
      } else if (command === "/mcp") {
        const servers = await client.mcpStatus() as Array<{ server: string; status: string; tools: number }>;
        setMessage(servers.length ? servers.map((server) => `${server.server}:${server.status}(${server.tools} tools)`).join(" · ") : "No MCP servers configured");
      } else if (command === "/workflows") {
        const workflows = await client.rpc<Array<{ id: string }>>("workflows.list");
        setMessage(workflows.length ? workflows.map((workflow) => workflow.id).join(", ") : "No workflows discovered");
      } else if (command === "/workflow") {
        const workflowId = tokens[1];
        if (!workflowId) { await openPicker("workflow"); return; }
        const args = JSON.parse(tokens.slice(2).join(" ") || "{}");
        const created = await client.startWorkflow({ workflowId, args, workspace: sessionWorkspace, routingProfile, routeOverrides: rootRoute ? { root: rootRoute } : {}, profile: "general", capabilityMode, skills: sessionSkills, tools: sessionTools, approvalMode, allowSecrets });
        setSelectedSessionId(created.id);
        resetDraft();
      } else if (command === "/workstyle") {
        const requested = tokens[1];
        if (!requested) { await openPicker("workstyle"); return; }
        applyWorkStyle(requested); return;
      } else if (command === "/limits") {
        const values = tokens.slice(1).map(Number);
        if (values.length !== 3 || values.some((value) => !Number.isInteger(value))) throw new Error("Usage: /limits <depth> <children-per-agent> <total-agents>");
        setOrchestration((current) => ({ ...current, maxDepth: values[0]!, maxChildrenPerAgent: values[1]!, maxAgentsPerSession: values[2]! }));
        setMessage(`Agent limits: depth ${values[0]}, children ${values[1]}, total ${values[2]}`); return;
      } else if (command === "/evals") {
        const suites = await client.evalSuites();
        setMessage(suites.length ? suites.map((suite) => `${suite.id} (${suite.cases.length} cases, rev ${suite.revision})`).join(" · ") : "No evaluation suites discovered");
      } else if (command === "/eval") {
        const suiteId = tokens[1];
        if (!suiteId) throw new Error("Usage: /eval <suite-id>");
        const run = await client.startEval({ suiteId, routeOverrides: rootRoute ? { root: rootRoute } : {} });
        setMessage(`Evaluation started: ${run.id.slice(0, 8)} · ${run.trialCount} trials${rootRoute ? ` · ${rootRoute}` : ""}`);
      } else if (command === "/eval-runs") {
        const runs = await client.evalRuns(tokens[1]);
        setMessage(runs.length ? runs.slice(0, 10).map((run) => `${run.id.slice(0, 8)}:${run.suiteId}:${run.status}:${Math.round(run.score * 100)}%`).join(" · ") : "No evaluation runs");
      } else if (command === "/eval-run") {
        const prefix = tokens[1];
        if (!prefix) throw new Error("Usage: /eval-run <run-id>");
        const matches = (await client.evalRuns()).filter((run) => run.id.startsWith(prefix));
        if (matches.length !== 1) throw new Error(matches.length === 0 ? "Evaluation run not found" : "Evaluation run id prefix is ambiguous");
        const detail = await client.evalRun(matches[0]!.id);
        setMessage(detail.trials.map((trial: EvalTrial) => `${trial.caseId}:${trial.status}:${Math.round(trial.score * 100)}%${trial.sessionId ? `:session=${trial.sessionId.slice(0, 8)}` : ""}`).join(" · "));
      } else if (command === "/login") {
        const provider = tokens[1];
        const result = provider === "codex"
          ? await client.rpc<{ authUrl?: string; userCode?: string }>("provider.login.start", { provider: "openai", runtime: "codex", method: tokens[2] === "device" ? "device-code" : "browser" })
          : provider === "claude"
            ? await client.rpc<{ authUrl?: string; userCode?: string }>("provider.login.start", { provider: "anthropic", runtime: "claude" })
            : provider === "openrouter"
              ? await client.rpc<{ authUrl?: string; userCode?: string }>("provider.login.start", { provider: "openrouter", runtime: "api", authName: tokens[2] ?? "openrouter-api" })
              : (() => { throw new Error("Usage: /login codex [device] | claude | openrouter [auth-name]"); })();
        setMessage(result.authUrl
          ? `Open this URL: ${result.authUrl}${result.userCode ? ` · code ${result.userCode}` : ""}`
          : provider === "claude" ? "Complete the official Claude Code login in the Terminal window" : "Login started");
      } else {
        let profile: TaskProfileRequest = taskProfile;
        let prompt = trimmed;
        let invocationApprovalMode = approvalMode;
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
        } else if (selectedSession?.rootAgentId) {
          const guidingPastApproval = snapshot.approvals.some((approval) => approval.status === "pending" && approval.sessionId === selectedSession.id);
          await client.commandAgent(selectedSession.rootAgentId, followupCommand(trimmed));
          resetDraft();
          await refresh();
          setMessage(guidingPastApproval ? "Guidance sent; pending request declined" : "Message sent to Root");
          return;
        }
        if (!prompt) throw new Error(`Usage: ${command} <task>`);
        const created = await client.createSession({ prompt, profile, capabilityMode, routingProfile, workspace: sessionWorkspace, routeOverrides: rootRoute ? { root: rootRoute } : {}, skills: sessionSkills, tools: sessionTools, images: pendingImages.map((imagePath) => ({ path: imagePath, mediaType: imageMediaType(imagePath) })), approvalMode: invocationApprovalMode, allowSecrets, yolo, orchestration });
        setSelectedSessionId(created.id);
        resetDraft();
      }
      await refresh();
      setMessage("Command accepted");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const applyPaletteCommand = (suggestion: TuiCommandSuggestion) => {
    const command = suggestion.id;
    updateInteractiveInput("");
    if (["auto", "general", "code", "research", "plan"].includes(command)) {
      setTaskProfile(command as TaskProfileRequest); setMessage(`Next task profile: ${command}`); return;
    }
    if (command === "default") {
      setCapabilityMode("default"); setCapabilityOverrideActive(true); setSessionTools([]); setSessionSkills([]); setMessage("Next submission will use default capabilities"); return;
    }
    if (command === "all") {
      setCapabilityMode("all"); setCapabilityOverrideActive(true); setSessionTools([]); setMessage("Next submission may use all enabled capabilities lazily"); return;
    }
    if (["safe", "ask", "dangerous"].includes(command)) {
      setApprovalMode(command === "safe" ? "contained" : command === "ask" ? "strict" : "unrestricted");
      setApprovalOverrideActive(true); setMessage(`Next submission will use ${command} access`); return;
    }
    if (["tools", "skills", "model", "routing", "workflow", "workstyle"].includes(command)) {
      void openPicker(command as PickerKind); return;
    }
    if (command === "reset") { resetDraft(); setMessage("Draft overrides reset; workspace retained"); return; }
    if (["attach", "env", "limits"].includes(command)) {
      updateInteractiveInput(`/${command} `);
      setMessage(command === "attach" ? "Enter an image path" : command === "env" ? "Enter environment variable names" : "Enter depth, children-per-agent, and total-agents");
      return;
    }
    updateInteractiveInput(`/${command} `);
    setMessage(`Complete /${command} and press Enter`);
  };

  const insertSkillMention = () => {
    const skill = mentionSuggestions[mentionIndex] ?? mentionSuggestions[0];
    if (!mentionFragment || !skill) return;
    const replacement = replaceComposerSkillMention(input, mentionFragment, skill.name);
    updateInteractiveInput(replacement.text);
    setSessionSkills((current) => current.includes(skill.name) ? current : [...current, skill.name]);
    setMessage(`Attached @${skill.name} to the next submission`);
  };

  const interactiveInput = Boolean(picker || (commandFragment && paletteCommands.length > 0) || mentionSuggestions.length > 0);
  useInput((character, key) => {
    const printable = character.replace(/[\u0000-\u001f\u007f]/g, "");
    if (picker) {
      if (key.upArrow || key.downArrow) {
        if (pickerOptions.length === 0) return;
        setPicker((current) => current ? { ...current, index: (current.index + (key.downArrow ? 1 : -1) + pickerOptions.length) % pickerOptions.length } : current);
        return;
      }
      if (key.escape) { setPicker(undefined); setMessage("Picker cancelled"); return; }
      if (key.return) { acceptPicker(); return; }
      if (character === " " && (picker.kind === "skills" || picker.kind === "tools")) {
        const option = pickerOptions[picker.index] ?? pickerOptions[0];
        if (!option) return;
        setPicker((current) => current ? { ...current, selected: current.selected.includes(option.id) ? current.selected.filter((id) => id !== option.id) : [...current.selected, option.id] } : current);
        return;
      }
      if (key.backspace || key.delete) {
        setPicker((current) => current ? { ...current, query: current.query.slice(0, -1), index: 0 } : current);
        return;
      }
      if (!key.ctrl && !key.meta && !key.tab && printable) setPicker((current) => current ? { ...current, query: `${current.query}${printable}`, index: 0 } : current);
      return;
    }
    if (commandFragment && paletteCommands.length > 0) {
      if (key.upArrow || key.downArrow) {
        setPaletteIndex((current) => (current + (key.downArrow ? 1 : -1) + paletteCommands.length) % paletteCommands.length);
        return;
      }
      if (key.return || key.tab) { applyPaletteCommand(paletteCommands[paletteIndex] ?? paletteCommands[0]!); return; }
      if (key.escape) { updateInteractiveInput((current) => current.slice(0, commandFragment.start)); return; }
      if (key.backspace || key.delete) { updateInteractiveInput((current) => current.slice(0, -1)); return; }
      if (!key.ctrl && !key.meta && printable) updateInteractiveInput((current) => `${current}${printable}`);
      return;
    }
    if (mentionFragment && mentionSuggestions.length > 0) {
      if (key.upArrow || key.downArrow) {
        setMentionIndex((current) => (current + (key.downArrow ? 1 : -1) + mentionSuggestions.length) % mentionSuggestions.length);
        return;
      }
      if (key.return || key.tab) { insertSkillMention(); return; }
      if (key.escape) { updateInteractiveInput((current) => `${current.slice(0, mentionFragment.start)}${current.slice(mentionFragment.end)}`); return; }
      if (key.backspace || key.delete) { updateInteractiveInput((current) => current.slice(0, -1)); return; }
      if (!key.ctrl && !key.meta && printable) updateInteractiveInput((current) => `${current}${printable}`);
    }
  }, { isActive: interactiveInput });

  const sessionAgents = selectedSession ? snapshot.agents.filter((agent) => agent.sessionId === selectedSession.id) : [];
  const selectedRoot = sessionAgents.find((agent) => agent.id === selectedSession?.rootAgentId);
  const rootOutput = selectedRoot?.output
    ? `${selectedRoot.output.length > 1200 ? "…" : ""}${selectedRoot.output.slice(-1200)}`
    : "";
  const pending = snapshot.approvals.filter((item) => item.status === "pending" && item.sessionId === selectedSession?.id);
  return (
    <Box flexDirection="column" paddingX={1}>
      <Box justifyContent="space-between"><Text bold color="magenta">SADDLEPOINT</Text><Text dimColor>{message}</Text></Box>
      <Text dimColor>{snapshot.sessions.filter((session) => session.origin.kind !== "evaluation").length} sessions · draft: {taskProfile}/{capabilityMode}/{approvalMode} · {routingProfile} · {rootRoute ? modelCatalog.routes.find((entry) => entry.route === rootRoute)?.displayName ?? rootRoute : "Auto · Jev"} · {sessionWorkspace}{sessionSkills.length ? ` · ${sessionSkills.length} skills` : ""}{sessionTools.length ? ` · ${sessionTools.length} tools` : ""}{allowSecrets.length ? ` · ${allowSecrets.length} env grant${allowSecrets.length === 1 ? "" : "s"}` : ""}{pendingImages.length ? ` · ${pendingImages.length} image${pendingImages.length === 1 ? "" : "s"} ready` : ""}</Text>
      <Box marginTop={1} flexDirection="column">
        {selectedSession ? <>
          <Text bold>{selectedSession.title} <Text color={statusColor(selectedSession.status)}>({selectedSession.status})</Text> <Text dimColor>{selectedSession.id.slice(0, 8)}</Text></Text>
          <Text dimColor>{selectedSession.profile} · {selectedSession.usage.inputTokens + selectedSession.usage.outputTokens} tokens · ${selectedSession.usage.costUsd.toFixed(4)}</Text>
          <AgentTree agents={sessionAgents} rootId={selectedSession.rootAgentId} />
        </> : <Text dimColor>No sessions yet.</Text>}
      </Box>
      {pending.length > 0 && <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
        <Text color="yellow" bold>{pending.length} decision{pending.length === 1 ? "" : "s"} needed</Text>
        {pending.slice(0, 3).map((approval) => <Text key={approval.id}>{approval.id.slice(0, 8)} · {approval.title}</Text>)}
        <Text dimColor>/approve [id] · /deny [id] · or send guidance below</Text>
      </Box>}
      {modelResults.length > 0 && <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1}>
        <Text bold color="magenta">MODELS</Text>
        {modelResults.map((entry) => <Text key={entry.route}>{entry.displayName} <Text dimColor>{entry.provider}/{entry.runtime} · {entry.route}</Text></Text>)}
      </Box>}
      {rootOutput && <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1}><Text bold color="magenta">ROOT</Text><Text>{rootOutput}</Text></Box>}
      {picker && <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
        <Text bold color="cyan">{picker.kind.toUpperCase()} <Text dimColor>search: {picker.query || "all"}</Text></Text>
        {pickerVisible.items.map((option, offset) => {
          const index = pickerVisible.start + offset;
          const current = index === picker.index;
          const checked = picker.selected.includes(option.id);
          return <Text key={`${picker.kind}-${option.id || "default"}`} color={current ? "cyan" : undefined}>{current ? "›" : " "} {picker.kind === "skills" || picker.kind === "tools" ? checked ? "[x]" : "[ ]" : picker.selected.includes(option.id) ? "●" : "○"} {option.label} <Text dimColor>· {compactText(option.description)}</Text></Text>;
        })}
        {pickerOptions.length === 0 && <Text dimColor>No matches</Text>}
        <Text dimColor>{picker.kind === "skills" || picker.kind === "tools" ? "↑↓ navigate · Space toggle · Enter apply · Esc cancel" : "↑↓ navigate · type to search · Enter select · Esc cancel"}</Text>
      </Box>}
      {!picker && commandFragment && paletteCommands.length > 0 && <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1}>
        <Text bold color="magenta">COMMANDS <Text dimColor>{paletteCommands.length} matches</Text></Text>
        {paletteVisible.items.map((command, offset) => {
          const index = paletteVisible.start + offset;
          return <Text key={`${command.shared ? "shared" : "tui"}-${command.id}`} color={index === paletteIndex ? "magenta" : undefined}>{index === paletteIndex ? "›" : " "} /{command.id} <Text dimColor>· {compactText(command.description)}</Text></Text>;
        })}
        <Text dimColor>↑↓ navigate · Enter/Tab apply · Esc close</Text>
      </Box>}
      {!picker && !commandFragment && mentionSuggestions.length > 0 && <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
        <Text bold color="cyan">SKILLS</Text>
        {mentionSuggestions.map((skill, index) => <Text key={skill.path} color={index === mentionIndex ? "cyan" : undefined}>{index === mentionIndex ? "›" : " "} @{skill.name} <Text dimColor>· {compactText(skill.description ?? `${skill.source} skill`)}</Text></Text>)}
        <Text dimColor>↑↓ navigate · Enter/Tab insert · Esc close</Text>
      </Box>}
      <Box marginTop={1}><Text color="magenta">{selectedSession ? pending.length ? "Guidance › " : "Message Root › " : "New session › "}</Text><TextInput key={inputRevision} focus={!interactiveInput} value={input} onChange={setInput} onSubmit={(value) => void submit(value)} /></Box>
      <Text dimColor>{selectedSession ? "Start another session with /new, /auto, /plan, /code, or /research." : "Type a task to start an Auto session."}</Text>
      <Text dimColor>Type / for commands · @ for skills · overrides reset after the next submission</Text>
    </Box>
  );
}

try {
  const args = process.argv.slice(2);
  const workspaceIndex = args.indexOf("--workspace");
  const workspace = path.resolve(workspaceIndex >= 0
    ? args[workspaceIndex + 1] ?? process.cwd()
    : process.env.SADDLEPOINT_WORKSPACE ?? process.env.INIT_CWD ?? process.cwd());
  const client = new HarnessClient(await discoverDaemon(workspace));
  const [initial, initialModels, initialSkills] = await Promise.all([client.snapshot(), client.models("default"), client.skills().catch(() => [])]);
  render(<App client={client} initial={initial} initialWorkspace={workspace} initialModels={initialModels} initialSkills={initialSkills} />);
} catch (error) {
  process.stderr.write(`Unable to connect to Saddlepoint daemon: ${error instanceof Error ? error.message : String(error)}\nRun 'pnpm dev:daemon' first.\n`);
  process.exitCode = 1;
}
