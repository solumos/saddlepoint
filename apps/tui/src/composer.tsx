import path from "node:path";
import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useApp, useInput, useStdin } from "ink";
import TextInput from "ink-text-input";
import type { HarnessClient } from "@saddlepoint/client";
import { composerCommandFragment } from "@saddlepoint/protocol";
import type { Agent, ModelRouteCatalog, Session, SkillSummary, Snapshot } from "@saddlepoint/protocol";
import { executeComposerInput, type PickerKind } from "./command-router.js";
import { suggestionWindow, tuiCommandMatches, type OverlayKind, type TuiCommandSuggestion, type ViewAction } from "./commands.js";
import { approvalModeBadge, createInitialDraft, nextApprovalMode, workStyleOrchestration, type ComposerDraft } from "./draft.js";
import { modelOptions, withModelOption, withModelPool, type ModelOption } from "./model-options.js";
import { ModelPicker } from "./model-picker.js";
import { routeSummary } from "./routing.js";
import { ACCOUNT_CONNECTIONS, type ConfigDocument } from "./settings.js";
import { compactUsage } from "./usage.js";
import { atMentionFragment, listWorkspaceFiles, replaceAtMention } from "./workspace-files.js";

type MentionSuggestion =
  | { kind: "skill"; id: string; label: string; description: string }
  | { kind: "file"; id: string; label: string; description: string };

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

function compactText(value: string, limit = 48): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}

export function Composer({ client, snapshot, selectedSession, selectedAgent, initialWorkspace, initialModels, initialSkills, initialRoute = "", refresh, onSession, onOverlay, onAction, hint, onMenu, onOutput, active, maxMenuHeight }: {
  client: HarnessClient;
  snapshot: Snapshot;
  selectedSession?: Session;
  selectedAgent?: Agent;
  initialWorkspace: string;
  initialModels: ModelRouteCatalog;
  initialSkills: SkillSummary[];
  initialRoute?: string;
  refresh(): Promise<void>;
  onSession(id: string): void;
  onOverlay(overlay: OverlayKind | "decisions"): void;
  onAction(action: ViewAction): void;
  hint: string;
  onMenu(open: boolean): void;
  onOutput(text: string): void;
  active: boolean;
  maxMenuHeight: number;
}) {
  const { exit } = useApp();
  const [submitting, setSubmitting] = useState(false);
  const [input, setInput] = useState("");
  const [inputRevision, setInputRevision] = useState(0);
  const [message, setMessage] = useState("");
  const [sessionWorkspace, setSessionWorkspace] = useState(selectedSession?.workspace ?? initialWorkspace);
  const [draft, setDraftState] = useState<ComposerDraft>(() => createInitialDraft(initialRoute));
  const [modelCatalog, setModelCatalog] = useState(initialModels);
  const [skillCatalog, setSkillCatalog] = useState(initialSkills);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [picker, setPicker] = useState<PickerState>();
  const [modelPicker, setModelPicker] = useState<{ kind: "model" | "default-model" | "routing-models"; options: ModelOption[]; profileName: string; message: string; initialQuery?: string }>();
  const [secretName, setSecretName] = useState<string>();
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const lastCtrlD = useRef(0);
  const promptHistory = useRef<string[]>([]);
  const historyCursor = useRef<number>(-1);
  const historyDraft = useRef<string>("");

  useEffect(() => {
    let cancelled = false;
    void listWorkspaceFiles(sessionWorkspace).then((files) => { if (!cancelled) setWorkspaceFiles(files); });
    return () => { cancelled = true; };
  }, [sessionWorkspace]);

  // Ctrl+O toggles progress and Ctrl+D exits (x2); swallow them before ink-text-input can insert characters.
  const { stdin } = useStdin();
  const swallowNextChange = useRef(false);
  useEffect(() => {
    if (!active) return;
    const onData = (data: Buffer | string) => {
      const raw = String(data);
      if (raw === "\u000f" || raw === "\u0004") swallowNextChange.current = true;
    };
    stdin.on("data", onData);
    return () => { stdin.off("data", onData); };
  }, [stdin, active]);

  const setDraft = (patch: Partial<ComposerDraft>) => setDraftState((current) => ({ ...current, ...patch }));
  const resetDraft = () => { setDraftState(createInitialDraft()); setPicker(undefined); };
  const changeInput = (value: string) => {
    if (swallowNextChange.current) { swallowNextChange.current = false; setInputRevision((current) => current + 1); return; }
    historyCursor.current = -1;
    setInput(value);
  };
  const updateInteractiveInput = (update: React.SetStateAction<string>) => {
    historyCursor.current = -1;
    setInput(update);
    setInputRevision((current) => current + 1);
  };

  const composerContext = selectedSession?.rootAgentId ? "followup" : "task";
  const commandFragment = composerCommandFragment(input);
  const paletteCommands = commandFragment
    ? tuiCommandMatches(commandFragment.query, composerContext).filter((item) => !selectedAgent?.parentId || !item.shared || ["model", "attach", "reset"].includes(item.id))
    : [];
  const mentionFragment = commandFragment ? null : atMentionFragment(input);
  const mentionQuery = mentionFragment?.query.toLowerCase() ?? "";
  const mentionSuggestions: MentionSuggestion[] = mentionFragment
    ? [
      ...(!selectedAgent?.parentId
        ? skillCatalog
          .filter((skill) => skill.active && (!mentionQuery || `${skill.name} ${skill.description ?? ""}`.toLowerCase().includes(mentionQuery)))
          .sort((a, b) => {
            const rank = (s: SkillSummary) => s.source === "workspace" ? 0 : s.source === "builtin" ? 1 : s.source === "shared" ? 2 : 3;
            return rank(a) - rank(b) || a.name.localeCompare(b.name);
          })
          .slice(0, 6)
          .map((skill): MentionSuggestion => ({ kind: "skill", id: skill.name, label: skill.name, description: `skill · ${skill.description ?? skill.source}` }))
        : []),
      ...workspaceFiles
        .filter((file) => !mentionQuery || file.toLowerCase().includes(mentionQuery))
        .slice(0, 5)
        .map((file): MentionSuggestion => ({ kind: "file", id: file, label: file, description: "workspace file" })),
    ].slice(0, 8)
    : [];
  const pickerOptions = picker ? picker.options.filter((option) => {
    const needle = picker.query.trim().toLowerCase();
    return !needle || `${option.label} ${option.id} ${option.description}`.toLowerCase().includes(needle);
  }) : [];

  const menuSize = Math.max(3, Math.min(8, maxMenuHeight - 4));
  const paletteVisible = suggestionWindow(paletteCommands, paletteIndex, menuSize);
  const pickerVisible = suggestionWindow(pickerOptions, picker?.index ?? 0, menuSize);

  useEffect(() => setPaletteIndex(0), [commandFragment?.query, composerContext]);
  useEffect(() => setMentionIndex(0), [mentionFragment?.query]);

  const openPicker = async (kind: PickerKind, initialQuery = "") => {
    updateInteractiveInput("");
    setMessage(`Loading ${kind}…`);
    try {
      let options: PickerOption[] = [];
      let selected: string[] = [];
      let pickerMessage = "Enter selects · Esc cancels";
      if (kind === "skills") {
        const skills = await client.skills();
        setSkillCatalog(skills);
        options = skills.filter((skill) => skill.active).map((skill) => ({ id: skill.name, label: `@${skill.name}`, description: skill.description ?? `${skill.source} skill` }));
        selected = [...new Set([...(selectedSession?.selectedSkills ?? []), ...draft.sessionSkills])];
      } else if (kind === "tools") {
        const catalog = await client.capabilities({ includeDisabled: false, limit: 500 });
        options = catalog.tools.map((tool) => ({ id: tool.name, label: tool.name, description: `${tool.description} · ${tool.risk}` }));
        selected = [...new Set([...(selectedSession?.selectedTools ?? []), ...draft.sessionTools])];
      } else if (kind === "model" || kind === "default-model" || kind === "routing-models") {
        const profileName = selectedSession?.routingProfile ?? draft.routingProfile;
        const [catalog, { config, routing }] = await Promise.all([
          client.models(kind === "model" ? profileName : undefined, true),
          client.rpc<{ config: ConfigDocument; routing: { enabled: boolean } }>("config.get"),
        ]);
        setModelCatalog(catalog);
        const profile = config.profiles[profileName];
        const opts = modelOptions(catalog.routes, config, profileName);
        setPicker(undefined);
        setModelPicker({
          kind,
          profileName,
          initialQuery,
          options: kind === "model" && profile.automaticReasoning === false ? opts.filter((option) => option.enabled) : opts,
          message: kind === "routing-models"
            ? "Enabled choices for this profile · default must stay enabled"
            : routing.enabled && profile.automaticRouting !== false
              ? "Auto routing ON · saved default is the fallback"
              : "Auto routing OFF · saved default applies unless overridden",
        });
        return;
      } else if (kind === "routing") {
        const result = await client.rpc<{ config: { profiles: Record<string, { defaultRoute?: string }> } }>("config.get");
        options = Object.entries(result.config.profiles).map(([name, profile]) => ({ id: name, label: name, description: profile.defaultRoute ?? "Configured routing profile" }));
        selected = [draft.routingProfile];
      } else if (kind === "workflow") {
        const workflows = await client.rpc<Array<{ id: string; description?: string }>>("workflows.list");
        options = workflows.map((workflow) => ({ id: workflow.id, label: workflow.id, description: workflow.description ?? "Workflow" }));
      } else if (kind === "accounts") {
        const [providers, configState] = await Promise.all([
          client.providers(),
          client.rpc<{ routing?: { credentialConfigured?: boolean } }>("config.get").catch(() => ({ routing: undefined })),
        ]);
        options = ACCOUNT_CONNECTIONS.map((connection) => {
          if (connection.provider === "typesafe") {
            const connected = configState.routing?.credentialConfigured === true;
            return {
              id: connection.id,
              label: `${connection.name} · ${connected ? "connected" : "not connected"}`,
              description: `${connection.description} · Enter to ${connected ? "update key" : "set key"}`,
            };
          }
          const account = providers.accounts.find((item) => item.provider === connection.provider && item.runtime === connection.runtime);
          const connected = account?.authenticated === true;
          const actionHint = connection.credential
            ? (connected ? "update key" : "set key")
            : (connected ? "reconnect" : "connect");
          const statusDetail = connected
            ? account.label
            : (!connection.credential && account?.error ? `${connection.description} (${account.error})` : connection.description);
          return {
            id: connection.id,
            label: `${connection.name} · ${connected ? "connected" : "not connected"}`,
            description: `${statusDetail} · Enter to ${actionHint}`,
          };
        });
      } else if (kind === "settings") {
        const descriptions: Record<string, string> = {
          library: "Browse, mute/unmute sources, read & duplicate skills",
          "routing-models": "Enable providers, models and thinking levels", accounts: "Connect ChatGPT, Claude, Gemini, OpenRouter or API keys", "default-model": "Persist the default model", "auto-routing": "Automatic Jev routing on/off",
          credential: "Store or remove an API key in Keychain", skill: "Create, edit, duplicate, or delete skills", try: "Try a tool", "mcp-add": "Add an MCP server",
          mcp: "MCP connection status", "local-tool": "Scaffold a local MCP tool", config: "Edit the full configuration in $EDITOR",
        };
        options = (selectedAgent?.parentId ? ["model", "attach"] : ["model", "skills", "tools", "routing", "workstyle", "cwd", "approvals", ...Object.keys(descriptions)]).map((id) => ({ id, label: id, description: descriptions[id] ?? `Configure ${id}` }));
      } else {
        options = [
          { id: "automatic", label: "Automatic", description: "Let Saddlepoint choose planning and delegation." },
          { id: "solo", label: "Solo", description: "Keep work on Root without delegation." },
          { id: "thorough", label: "Thorough", description: "Always plan, review, and allow delegation." },
        ];
      }
      setPicker({ kind, options, selected, query: "", index: 0 });
      setMessage(kind === "skills" || kind === "tools" ? "Space toggles · Enter applies · Esc cancels" : pickerMessage);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const saveModelPicker = async (selection: ModelOption | string[] | undefined) => {
    if (!modelPicker) return;
    const { kind, profileName, options } = modelPicker;
    if (kind === "model" && !selection) {
      setDraft({ rootRoute: "", automaticRoute: true });
      setModelPicker(undefined);
      setMessage("Next submission will use automatic routing");
      return;
    }
    const { config } = await client.rpc<{ config: ConfigDocument }>("config.get");
    if (Array.isArray(selection)) {
      await client.rpc("config.update", { config: withModelPool(config, profileName, options, selection) });
      setMessage(`Saved routing models for '${profileName}'`);
    } else if (selection) {
      const saved = withModelOption(config, selection);
      const profile = saved.config.profiles[profileName];
      const allowed = profile.allowedRoutes ?? [];
      const nextProfile = {
        ...profile,
        ...(kind === "default-model" ? { defaultRoute: saved.routeName } : {}),
        allowedRoutes: allowed.length && !allowed.includes(saved.routeName) ? [...allowed, saved.routeName] : allowed,
      };
      if (kind === "default-model" || saved.config !== config || nextProfile.allowedRoutes !== allowed) {
        await client.rpc("config.update", { config: { ...saved.config, profiles: { ...saved.config.profiles, [profileName]: nextProfile } } });
      }
      if (kind === "model") setDraft({ rootRoute: saved.routeName, automaticRoute: false });
      setMessage(`${kind === "model" ? "Next submission" : "Saved default"}: ${selection.entry.displayName} · ${selection.definition.reasoning ?? "provider default"}`);
    }
    setModelPicker(undefined);
  };

  const submit = async (value: string) => {
    if (secretName && active && !submitting) {
      const name = secretName;
      setSecretName(undefined); setInput("");
      if (!value) { setMessage("Credential entry cancelled"); return; }
      setSubmitting(true);
      try {
        await client.rpc("auth.set", { name, value });
        const profileName = selectedSession?.routingProfile ?? draft.routingProfile;
        setModelCatalog(await client.models(profileName, true));
        await refresh();
        setMessage(`Stored '${name}' in macOS Keychain and refreshed models`);
      }
      catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
      finally { setSubmitting(false); }
      return;
    }
    if (!active || submitting || !value.trim()) return;
    const trimmed = value.trim();
    if (promptHistory.current.at(-1) !== trimmed) {
      promptHistory.current = [...promptHistory.current.slice(-99), trimmed];
    }
    historyCursor.current = -1;
    historyDraft.current = "";
    setSubmitting(true);
    setInput("");
    setMessage("");
    try {
      await executeComposerInput(value, {
        client,
        snapshot,
        selectedSession,
        selectedAgent,
        sessionWorkspace,
        draft,
        modelCatalog,
        lastMessage: message,
        setDraft,
        resetDraft,
        setSessionWorkspace,
        setModelCatalog,
        setMessage,
        setSecretName,
        openPicker,
        onSession,
        onOverlay,
        onAction,
        onOutput,
        refresh,
        exit,
      });
    } catch (error) {
      setInput(value);
      setMessage(error instanceof Error ? error.message : String(error));
    } finally { setSubmitting(false); }
  };

  const acceptPicker = () => {
    if (!picker) return;
    if (picker.kind === "skills") {
      setDraft({ sessionSkills: picker.selected, capabilityMode: "custom", capabilityOverrideActive: true });
      setMessage(`Custom skills: ${picker.selected.length ? picker.selected.join(", ") : "none"}`);
    } else if (picker.kind === "tools") {
      setDraft({ sessionTools: picker.selected, capabilityMode: "custom", capabilityOverrideActive: true });
      setMessage(`Custom tools: ${picker.selected.length ? picker.selected.join(", ") : "none"}`);
    } else {
      const option = pickerOptions[picker.index] ?? pickerOptions[0];
      if (!option) { setMessage(`No matching ${picker.kind}`); return; }
      if (picker.kind === "accounts") {
        setPicker(undefined);
        // Key-only providers have no login flow; store the credential instead.
        const connection = ACCOUNT_CONNECTIONS.find((item) => item.id === option.id);
        const credential = connection && "credential" in connection ? connection.credential : undefined;
        void submit(credential ? `/credential ${credential}` : `/login ${option.id}`);
        return;
      }
      if (picker.kind === "routing") {
        setDraft({ routingProfile: option.id, rootRoute: "" });
        setMessage(`Next task will use routing profile ${option.id}`);
        void client.models(option.id).then(setModelCatalog, (error) => setMessage(error instanceof Error ? error.message : String(error)));
      } else if (picker.kind === "workflow") {
        updateInteractiveInput(`/workflow ${option.id} `);
        setMessage("Add optional JSON arguments, then press Enter");
      } else if (picker.kind === "settings") {
        setPicker(undefined);
        if (option.id === "library") { onOverlay("library"); return; }
        if (["model", "skills", "tools", "routing", "workstyle", "accounts", "default-model", "routing-models"].includes(option.id)) { void openPicker(option.id as PickerKind); return; }
        if (["auto-routing", "mcp", "config"].includes(option.id)) { void submit(`/${option.id}`); return; }
        updateInteractiveInput(`/${option.id} `);
        setMessage(option.id === "approvals" ? "Enter strict, contained, or unrestricted" : option.id === "cwd" ? "Enter a path" : `Complete /${option.id} and press Enter`);
        return;
      } else {
        try { setDraft({ orchestration: workStyleOrchestration(option.id) }); setMessage(`Work style: ${option.id}`); }
        catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
      }
    }
    setPicker(undefined);
  };

  const applyPaletteCommand = (suggestion: TuiCommandSuggestion) => {
    const command = suggestion.id;
    updateInteractiveInput("");
    if (["resume", "tasks", "sessions"].includes(command)) {
      if (command === "resume" && selectedAgent?.status === "paused") { void submit("/resume"); return; }
      onOverlay("resume");
      return;
    }
    if (command === "agents") { onOverlay("agents"); return; }
    if (command === "library") { onOverlay("library"); return; }
    if (command === "help") { onOverlay("help"); return; }
    if (command === "decisions") { onOverlay("decisions"); return; }
    if (command === "root") {
      if (selectedSession) onSession(selectedSession.id);
      else setMessage("No active session; start chatting below or use /resume.");
      return;
    }
    if (command === "clear" || command === "new") { onAction({ type: "clear" }); return; }
    if (command === "output") { onOutput(message); return; }
    if (["back", "active", "expand", "collapse", "follow", "history"].includes(command)) {
      onAction({ type: command as "back" | "active" | "expand" | "collapse" | "follow" | "history" });
      return;
    }
    if (["route", "usage", "diff", "providers", "mcp", "workflows", "evals", "eval-runs", "auto-routing", "config", "exit", "quit"].includes(command)) {
      void submit(`/${command}`);
      return;
    }
    if (command === "accounts" || command === "default-model" || command === "routing-models" || command === "settings") {
      void openPicker(command);
      return;
    }
    if (["auto", "general", "code", "research", "plan"].includes(command)) {
      setDraft({ taskProfile: command as ComposerDraft["taskProfile"] });
      setMessage(`Next task profile: ${command}`);
      return;
    }
    if (command === "default") {
      setDraft({ capabilityMode: "default", capabilityOverrideActive: true, sessionTools: [], sessionSkills: [] });
      setMessage("Next submission will use default capabilities");
      return;
    }
    if (command === "all") {
      setDraft({ capabilityMode: "all", capabilityOverrideActive: true, sessionTools: [] });
      setMessage("Next submission may use all enabled capabilities lazily");
      return;
    }
    if (["safe", "ask", "dangerous"].includes(command)) {
      setDraft({ approvalMode: command === "safe" ? "contained" : command === "ask" ? "strict" : "unrestricted", approvalOverrideActive: true });
      setMessage(`Next submission will use ${command} access`);
      return;
    }
    if (["tools", "skills", "model", "routing", "workflow", "workstyle"].includes(command)) {
      void openPicker(command as PickerKind);
      return;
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

  const insertMention = () => {
    const item = mentionSuggestions[mentionIndex] ?? mentionSuggestions[0];
    if (!mentionFragment || !item) return;
    updateInteractiveInput(replaceAtMention(input, mentionFragment, item.label));
    if (item.kind === "skill") {
      if (!draft.sessionSkills.includes(item.id)) setDraft({ sessionSkills: [...draft.sessionSkills, item.id] });
      setMessage(`Attached @${item.label} skill to the next submission`);
    } else {
      setMessage(`Referenced @${item.label}`);
    }
  };

  const interactiveInput = Boolean(modelPicker || picker || (commandFragment && paletteCommands.length > 0) || mentionSuggestions.length > 0);

  // Composer shortcuts when not inside a picker/palette: Up/Down history, Shift+Tab approval mode, Ctrl+D x2 exit.
  useInput((character, key) => {
    if ((key.upArrow || key.downArrow) && !secretName) {
      const list = promptHistory.current;
      if (!list.length) return;
      if (key.upArrow) {
        if (historyCursor.current === -1) {
          historyDraft.current = input;
          historyCursor.current = list.length - 1;
        } else if (historyCursor.current > 0) {
          historyCursor.current -= 1;
        }
        setInput(list[historyCursor.current] ?? "");
        setInputRevision((current) => current + 1);
      } else if (historyCursor.current >= 0) {
        if (historyCursor.current < list.length - 1) {
          historyCursor.current += 1;
          setInput(list[historyCursor.current] ?? "");
        } else {
          historyCursor.current = -1;
          setInput(historyDraft.current);
        }
        setInputRevision((current) => current + 1);
      }
      return;
    }
    if (key.tab && key.shift && !secretName) {
      if (selectedAgent?.parentId) {
        setMessage("Approval mode is configured on Root; subagents retain inherited authority.");
        return;
      }
      const currentMode = draft.approvalOverrideActive ? draft.approvalMode : selectedSession?.permission.approvalMode ?? draft.approvalMode;
      const next = nextApprovalMode(currentMode);
      setDraft({ approvalMode: next, approvalOverrideActive: true });
      setMessage(`Approval mode: ${approvalModeBadge(next).label} (${next})`);
      return;
    }
    if (key.ctrl && character === "d") {
      const now = Date.now();
      if (now - lastCtrlD.current < 2000) { exit(); return; }
      lastCtrlD.current = now;
      setMessage("Press Ctrl+D again to exit");
    }
  }, { isActive: active && !interactiveInput && !submitting });

  // Interactive picker / slash palette / @skill autocomplete input handling.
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
      if (key.return || key.tab) { insertMention(); return; }
      if (key.escape) { updateInteractiveInput((current) => `${current.slice(0, mentionFragment.start)}${current.slice(mentionFragment.end)}`); return; }
      if (key.backspace || key.delete) { updateInteractiveInput((current) => current.slice(0, -1)); return; }
      if (!key.ctrl && !key.meta && printable) updateInteractiveInput((current) => `${current}${printable}`);
    }
  }, { isActive: active && interactiveInput && !submitting && !modelPicker });

  useEffect(() => { if (active) onMenu(interactiveInput); }, [active, interactiveInput, onMenu]);

  if (modelPicker) {
    return (
      <ModelPicker
        {...modelPicker}
        active={active}
        height={Math.max(10, Math.min(18, maxMenuHeight))}
        onSelect={saveModelPicker}
        onSave={saveModelPicker}
        onCancel={() => { setModelPicker(undefined); setMessage("Picker cancelled"); }}
      />
    );
  }

  const effectiveApproval = selectedAgent?.parentId
    ? selectedAgent.permission.approvalMode
    : draft.approvalOverrideActive ? draft.approvalMode : selectedSession?.permission.approvalMode ?? draft.approvalMode;
  const badge = approvalModeBadge(effectiveApproval);
  const target = secretName ? `secret for ${secretName}` : selectedAgent ? `to ${selectedAgent.role}` : "new chat";
  const dirLabel = path.basename(sessionWorkspace) || sessionWorkspace;

  return (
    <Box flexDirection="column" marginTop={1}>
      {picker && (
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
          <Text wrap="truncate-end" bold color="cyan">{picker.kind.toUpperCase()} <Text dimColor>search: {picker.query || "all"}</Text></Text>
          {pickerVisible.items.slice(0, menuSize).map((option, offset) => {
            const index = pickerVisible.start + offset;
            const current = index === picker.index;
            const checked = picker.selected.includes(option.id);
            return (
              <Text wrap="truncate-end" key={`${picker.kind}-${option.id || "default"}`} color={current ? "cyan" : undefined}>
                {current ? "›" : " "} {picker.kind === "skills" || picker.kind === "tools" ? checked ? "[x]" : "[ ]" : picker.selected.includes(option.id) ? "●" : "○"} {option.label} <Text dimColor>· {compactText(option.description)}</Text>
              </Text>
            );
          })}
          {pickerOptions.length === 0 && <Text dimColor>No matches</Text>}
          <Text wrap="truncate-end" dimColor>{picker.kind === "skills" || picker.kind === "tools" ? "↑↓ navigate · Space toggle · Enter apply · Esc cancel" : "↑↓ navigate · type to search · Enter select · Esc cancel"}</Text>
        </Box>
      )}
      {!picker && commandFragment && paletteCommands.length > 0 && (
        <Box flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1}>
          <Text wrap="truncate-end" bold color="magenta">COMMANDS <Text dimColor>{paletteCommands.length} matches</Text></Text>
          {paletteVisible.items.slice(0, menuSize).map((command, offset) => {
            const index = paletteVisible.start + offset;
            return (
              <Text wrap="truncate-end" key={`${command.shared ? "shared" : "tui"}-${command.id}`} color={index === paletteIndex ? "magenta" : undefined}>
                {index === paletteIndex ? "›" : " "} /{command.id} <Text dimColor>· {compactText(command.description)}</Text>
              </Text>
            );
          })}
          <Text wrap="truncate-end" dimColor>↑↓ navigate · Enter/Tab apply · Esc close</Text>
        </Box>
      )}
      {!picker && !commandFragment && mentionSuggestions.length > 0 && (
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
          <Text wrap="truncate-end" bold color="cyan">MENTIONS <Text dimColor>@skill · @file</Text></Text>
          {mentionSuggestions.slice(0, menuSize).map((item, index) => (
            <Text wrap="truncate-end" key={`${item.kind}-${item.id}`} color={index === mentionIndex ? "cyan" : undefined}>
              {index === mentionIndex ? "›" : " "} @{item.label} <Text dimColor>· {compactText(item.description)}</Text>
            </Text>
          ))}
          <Text wrap="truncate-end" dimColor>↑↓ navigate · Enter/Tab insert · Esc close</Text>
        </Box>
      )}
      {(submitting || message) && (
        <Text wrap="wrap" color={message.includes("Error") || message.includes("failed") ? "red" : "gray"}>
          {submitting ? "Sending…" : message}
        </Text>
      )}
      <Box borderStyle="round" borderColor={badge.color === "yellow" ? "yellow" : active ? "gray" : "blackBright"} paddingX={1} minHeight={3} width="100%">
        <Box flexShrink={0}><Text color="magenta">{secretName ? "• " : "› "}</Text></Box>
        <Box flexGrow={1} flexShrink={1}>
          <TextInput
            key={inputRevision}
            focus={active && !interactiveInput && !submitting}
            value={input}
            placeholder={secretName ? `Paste the value for ${secretName} · Enter saves · empty cancels` : selectedAgent ? `Message ${selectedAgent.role}…` : "Ask anything, or /resume a session…"}
            mask={secretName ? "•" : undefined}
            onChange={changeInput}
            onSubmit={(value) => void submit(value)}
          />
        </Box>
      </Box>
      <Box justifyContent="space-between" width="100%" gap={2}>
        <Box flexShrink={1}>
          <Text dimColor wrap="truncate-end">
            {target} · {dirLabel} · {selectedAgent
              ? `${routeSummary(selectedAgent)} · /route${compactUsage(selectedAgent.usage) ? ` · ${compactUsage(selectedAgent.usage)}` : ""}${draft.rootRoute || draft.automaticRoute ? ` · Next: ${draft.rootRoute || "Auto"}` : ""}`
              : draft.rootRoute || draft.automaticRoute ? `Next: ${draft.rootRoute || "Auto"}` : "Default routing"}
            {draft.pendingImages.length ? ` · ${draft.pendingImages.length} images` : ""}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text dimColor wrap="truncate-end">
            <Text color={badge.color} bold={badge.color === "yellow"}>{badge.label}</Text>
            {" · "}{hint}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
