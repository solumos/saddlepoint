import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { composerCommandFragment, composerCommandMatches, composerSkillMentionFragment, removeComposerCommandFragment, replaceComposerSkillMention, resolveTaskProfile } from "@saddlepoint/protocol";
import type { Agent, Approval, ApprovalMode, AvailableModelRoute, CapabilityCatalog, CapabilityMode, EvalRun, EvalSuite, EvalTrial, HarnessEvent, LocalMcpToolScaffoldResult, McpConnectionSummary, ModelRouteCatalog, OrchestrationPolicy, ProviderSnapshot, Session, SkillDocument, SkillSummary, Snapshot, TaskProfileRequest, ToolSummary } from "@saddlepoint/protocol";
import "./styles.css";
import { agentConversation, agentHierarchy, conversationGroups, type ConversationEntry } from "@saddlepoint/client/conversation";

const terminal = new Set(["completed", "failed", "cancelled"]);
type HarnessOptions = {
  routes: Record<string, unknown>;
  profiles: Record<string, { defaultRoute: string; allowedRoutes: string[]; allowDiscoveredModels?: boolean }>;
  models: AvailableModelRoute[];
  orchestration?: OrchestrationPolicy;
};

function StatusDot({ status }: { status: string }) {
  return <span className={`status status-${status}`} title={status} />;
}

function changesProviderCatalog(event: HarnessEvent): boolean {
  if (event.kind !== "system.notice" || event.payload.output !== undefined) return false;
  return typeof event.payload.provider === "string" || typeof event.payload.auth === "string";
}

function MarkdownContent({ text }: { text: string }) {
  return <ReactMarkdown
    remarkPlugins={[remarkGfm]}
    components={{
      a: ({ href, children }) => {
        const external = Boolean(href && /^https?:\/\//i.test(href));
        return <a href={external ? href : undefined} onClick={(event) => {
          event.preventDefault();
          if (external && href) void window.saddlepoint.openExternal(href);
        }}>{children}</a>;
      },
      img: ({ alt, src }) => <span className="markdown-image">Image: {alt || src || "attachment"}</span>,
    }}
  >{text}</ReactMarkdown>;
}

function SessionList({ snapshot, selected, onSelect, onNew, onEvaluations, onSettings }: { snapshot: Snapshot; selected?: string | null; onSelect(id: string): void; onNew(): void; onEvaluations(): void; onSettings(): void }) {
  const [query, setQuery] = useState("");
  const sessions = snapshot.sessions.filter((session) => session.origin.kind !== "evaluation" && session.title.toLowerCase().includes(query.toLowerCase()));
  return <aside className="session-list panel">
    <div className="brand"><span className="brand-mark">S</span><strong>Saddlepoint</strong></div>
    <div className="session-list-heading"><button className="new-session-button" onClick={onNew}>＋ New task</button></div>
    <input className="session-search" type="search" aria-label="Search tasks" placeholder="Search tasks" value={query} onChange={(event) => setQuery(event.target.value)} />
    <div className="sessions">
      {sessions.map((session) => <button key={session.id} className={`session-row ${selected === session.id ? "selected" : ""}`} onClick={() => onSelect(session.id)}>
        <StatusDot status={session.status} /><span><strong title={session.title}>{session.title}</strong><small>{new Date(session.createdAt).toLocaleDateString([], { month: "short", day: "numeric" })} · {session.status.replaceAll("_", " ")}</small></span>
      </button>)}
      {sessions.length === 0 && <div className="empty">{query ? "No matching tasks." : "Your tasks will appear here."}</div>}
    </div>
    <nav className="sidebar-footer" aria-label="Workspace"><button onClick={onSettings}>Settings</button><button onClick={onEvaluations}>Evaluations</button></nav>
  </aside>;
}

type LoadedEvalSuite = EvalSuite & { path: string; digest: string };

function Modal({ label, close, children }: { label: string; close(): void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="modal-backdrop" aria-label={label} onCancel={(event) => { event.preventDefault(); close(); }}>{children}</dialog>;
}

function Evaluations({ models, close, openSession }: { models: AvailableModelRoute[]; close(): void; openSession(id: string): void }) {
  const [suites, setSuites] = useState<LoadedEvalSuite[]>([]);
  const [runs, setRuns] = useState<EvalRun[]>([]);
  const [selectedSuiteId, setSelectedSuiteId] = useState("");
  const [selectedRunId, setSelectedRunId] = useState("");
  const [trials, setTrials] = useState<EvalTrial[]>([]);
  const [model, setModel] = useState("");
  const [status, setStatus] = useState("Loading evaluations…");
  const refresh = async () => {
    const [nextSuites, nextRuns] = await Promise.all([
      window.saddlepoint.rpc<LoadedEvalSuite[]>("evals.list"),
      window.saddlepoint.rpc<EvalRun[]>("eval.runs"),
    ]);
    setSuites(nextSuites);
    setRuns(nextRuns);
    setSelectedSuiteId((current) => current || nextSuites[0]?.id || "");
    setSelectedRunId((current) => current || nextRuns[0]?.id || "");
    setStatus("");
  };
  useEffect(() => {
    void refresh().catch((error) => setStatus(error instanceof Error ? error.message : String(error)));
    const timer = window.setInterval(() => void refresh().catch(() => undefined), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!selectedRunId) { setTrials([]); return; }
    void window.saddlepoint.rpc<{ run: EvalRun | null; trials: EvalTrial[] }>("eval.get", { evalRunId: selectedRunId })
      .then((detail) => setTrials(detail.trials), (error) => setStatus(error instanceof Error ? error.message : String(error)));
  }, [selectedRunId, runs.find((run) => run.id === selectedRunId)?.updatedAt]);
  const selectedSuite = suites.find((suite) => suite.id === selectedSuiteId);
  const suiteRuns = runs.filter((run) => run.suiteId === selectedSuiteId);
  const selectedRun = runs.find((run) => run.id === selectedRunId);
  const start = async () => {
    if (!selectedSuite) return;
    try {
      const run = await window.saddlepoint.rpc<EvalRun>("eval.start", {
        suiteId: selectedSuite.id,
        routeOverrides: model ? { root: model } : {},
      });
      setSelectedRunId(run.id);
      setStatus("Evaluation started.");
      await refresh();
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const cancel = async () => {
    if (!selectedRun) return;
    await window.saddlepoint.rpc("eval.cancel", { evalRunId: selectedRun.id });
    await refresh();
  };
  return <Modal label="Evaluations" close={close}><section className="settings-modal eval-modal">
    <header><h2>Evaluations</h2><div className="header-actions"><button onClick={close}>Close</button></div></header>
    <div className="eval-grid">
      <aside className="eval-suites"><div className="section-title">SUITES <span>{suites.length}</span></div>{suites.map((suite) => <button key={suite.id} className={selectedSuiteId === suite.id ? "selected" : ""} onClick={() => { setSelectedSuiteId(suite.id); setSelectedRunId(runs.find((run) => run.suiteId === suite.id)?.id ?? ""); }}><strong>{suite.id}</strong><small>{suite.cases.length} cases · rev {suite.revision}</small></button>)}{suites.length === 0 && <div className="empty">Add YAML suites under evals/.</div>}</aside>
      <section className="eval-runs">
        <div className="eval-launch"><div><strong>{selectedSuite?.id ?? "Select a suite"}</strong><small>{selectedSuite?.description}</small></div><label>Model<select value={model} onChange={(event) => setModel(event.target.value)}><option value="">Suite defaults</option>{models.map((entry) => <option key={entry.route} value={entry.route}>{entry.displayName} · {entry.provider}</option>)}</select></label><button className="primary" disabled={!selectedSuite} onClick={() => void start()}>Run suite</button></div>
        <div className="section-title">RUNS <span>{suiteRuns.length}</span></div>
        <div className="eval-run-list">{suiteRuns.map((run) => <button key={run.id} className={selectedRunId === run.id ? "selected" : ""} onClick={() => setSelectedRunId(run.id)}><StatusDot status={run.status} /><span><strong>{Math.round(run.score * 100)}% · {run.status}</strong><small>{run.passedCount}/{run.trialCount} passed · {new Date(run.createdAt).toLocaleString()}</small></span></button>)}{suiteRuns.length === 0 && <div className="empty">No runs for this suite.</div>}</div>
      </section>
      <section className="eval-detail">
        <header><div><span className="section-title">RESULT</span>{selectedRun && <strong>{Math.round(selectedRun.score * 100)}%</strong>}</div>{selectedRun && ["queued", "running"].includes(selectedRun.status) && <button onClick={() => void cancel()}>Cancel</button>}</header>
        {selectedRun ? <>{selectedRun.error && <div className="error-box">{selectedRun.error}</div>}<div className="eval-summary"><span><small>PASSED</small><strong>{selectedRun.passedCount}</strong></span><span><small>FAILED</small><strong>{selectedRun.failedCount}</strong></span><span><small>ERRORS</small><strong>{selectedRun.errorCount}</strong></span><span><small>TOKENS</small><strong>{selectedRun.usage.inputTokens + selectedRun.usage.outputTokens}</strong></span></div><div className="eval-trials">{trials.map((trial) => <article key={trial.id}><header><span><StatusDot status={trial.status} /><strong>{trial.caseId}</strong></span><small>{Math.round(trial.score * 100)}%</small></header>{trial.error && <p>{trial.error}</p>}<div>{trial.graderResults.map((grader) => <span key={`${grader.type}-${grader.name}`} className={grader.passed ? "passed" : "failed"}>{grader.passed ? "✓" : "×"} {grader.name}</span>)}</div>{trial.sessionId && <button onClick={() => { openSession(trial.sessionId!); close(); }}>Open session</button>}</article>)}</div><details className="harness-versions"><summary>Harness versions</summary><pre>{JSON.stringify(selectedRun.harness, null, 2)}</pre></details></> : <div className="empty center">Select a run.</div>}
      </section>
    </div>
    {status && <footer className="settings-status">{status}</footer>}
  </section></Modal>;
}

const emptyCapabilityCatalog: CapabilityCatalog = {
  skills: [], skillIssues: [], tools: [], mcpConnections: [], totalTools: 0, offset: 0, nextToolOffset: null, generatedAt: "",
};

type InputProperty = { type?: string; description?: string; enum?: unknown[]; default?: unknown };

function ToolTrialForm({ tool, workspace, close, report }: { tool: ToolSummary; workspace: string; close(): void; report(message: string): void }) {
  const schema = tool.inputSchema as { properties?: Record<string, InputProperty>; required?: string[] };
  const properties = Object.entries(schema.properties ?? {});
  const required = new Set(schema.required ?? []);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(properties.map(([name, property]) => [name, property.default === undefined ? "" : typeof property.default === "string" ? property.default : JSON.stringify(property.default)])));
  const [rawJson, setRawJson] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const start = async () => {
    setRunning(true); setError("");
    try {
      let input: Record<string, unknown> = {};
      if (rawJson.trim()) input = JSON.parse(rawJson) as Record<string, unknown>;
      else for (const [name, property] of properties) {
        const value = values[name] ?? "";
        if (!value.trim() && !required.has(name)) continue;
        if (!value.trim() && required.has(name)) throw new Error(`'${name}' is required`);
        input[name] = property.type === "boolean"
          ? value === "true"
          : property.type === "number" || property.type === "integer"
            ? Number(value)
            : property.type === "object" || property.type === "array"
              ? JSON.parse(value)
              : value;
      }
      const session = await window.saddlepoint.rpc<Session>("tools.try", { tool: tool.name, input, workspace, approvalMode: "strict" });
      report(`Started a durable trial task for ${tool.name}. Open “${session.title}” to review approvals and results.`);
      close();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setRunning(false); }
  };
  return <section className="guided-form tool-trial-form"><header><div><strong>Try {tool.name}</strong><small>The trial uses the normal task trace and approval policy; risky effects are never called directly from Settings.</small></div><button onClick={close}>Cancel</button></header>
    {properties.length > 0 ? <div className="schema-fields">{properties.map(([name, property]) => <label key={name}>{name}{required.has(name) && <em>required</em>}{property.enum ? <select value={values[name] ?? ""} onChange={(event) => setValues({ ...values, [name]: event.target.value })}><option value="">Choose…</option>{property.enum.map((option) => <option key={String(option)} value={String(option)}>{String(option)}</option>)}</select> : property.type === "boolean" ? <select value={values[name] ?? ""} onChange={(event) => setValues({ ...values, [name]: event.target.value })}><option value="">Choose…</option><option value="true">True</option><option value="false">False</option></select> : property.type === "object" || property.type === "array" ? <textarea value={values[name] ?? ""} onChange={(event) => setValues({ ...values, [name]: event.target.value })} placeholder={property.type === "array" ? "[]" : "{}"} /> : <input type={property.type === "number" || property.type === "integer" ? "number" : "text"} value={values[name] ?? ""} onChange={(event) => setValues({ ...values, [name]: event.target.value })} />}{property.description && <small>{property.description}</small>}</label>)}</div> : <p>This tool has no declared input fields.</p>}
    <details className="raw-input-override"><summary>Use raw JSON instead</summary><textarea value={rawJson} onChange={(event) => setRawJson(event.target.value)} spellCheck={false} placeholder="Leave blank to use the fields above" /></details>
    <div className="guided-form-actions"><button className="primary" disabled={running} onClick={() => void start()}>{running ? "Starting…" : "Start trial task"}</button><span className={`capability-badge risk-${tool.risk}`}>{tool.risk.replaceAll("_", " ")}</span></div>
    {error && <small className="inline-error">{error}</small>}
  </section>;
}

function Settings({ close, configChanged, workspace }: { close(): void; configChanged(): void; workspace: string }) {
  const [tab, setTab] = useState<"accounts" | "capabilities" | "configuration">("accounts");
  const [config, setConfig] = useState("");
  const [configObject, setConfigObject] = useState<Record<string, unknown>>();
  const [routingStatus, setRoutingStatus] = useState<{ enabled: boolean; model: string; credentialConfigured: boolean }>();
  const [configPath, setConfigPath] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CapabilityCatalog>(emptyCapabilityCatalog);
  const [query, setQuery] = useState("");
  const [providers, setProviders] = useState<ProviderSnapshot>();
  const [authName, setAuthName] = useState("openai-api");
  const [secret, setSecret] = useState("");
  const [status, setStatus] = useState("Loading settings…");
  const [showSkillForm, setShowSkillForm] = useState(false);
  const [skillDraft, setSkillDraft] = useState({ name: "", description: "", instructions: "" });
  const [showMcpForm, setShowMcpForm] = useState(false);
  const [mcpDraft, setMcpDraft] = useState({ name: "", transport: "stdio", command: "", args: "", url: "" });
  const [showLocalToolForm, setShowLocalToolForm] = useState(false);
  const [localToolDraft, setLocalToolDraft] = useState({ slug: "", toolName: "", description: "" });
  const [trialTool, setTrialTool] = useState<ToolSummary>();
  const [editingSkill, setEditingSkill] = useState<SkillDocument>();
  const [skillContent, setSkillContent] = useState("");

  const loadCapabilities = async (search = "") => {
    const next = await window.saddlepoint.rpc<CapabilityCatalog>("capabilities.catalog", { query: search, includeDisabled: true, limit: 500 });
    setCatalog(next);
  };
  useEffect(() => {
    void Promise.all([
      window.saddlepoint.rpc<{ config: Record<string, unknown>; path: string | null; routing: { enabled: boolean; model: string; credentialConfigured: boolean } }>("config.get").then((result) => {
        setConfigObject(result.config); setConfig(JSON.stringify(result.config, null, 2)); setConfigPath(result.path); setRoutingStatus(result.routing);
      }),
      loadCapabilities(),
      window.saddlepoint.rpc<ProviderSnapshot>("providers.status").then(setProviders),
    ]).then(() => setStatus(""), (error) => setStatus(error instanceof Error ? error.message : String(error)));
    return window.saddlepoint.onEvent((event) => {
      if (!changesProviderCatalog(event)) return;
      if (event.payload.message) setStatus(String(event.payload.message));
      void window.saddlepoint.rpc<ProviderSnapshot>("providers.status").then(setProviders, (error) => setStatus(error instanceof Error ? error.message : String(error)));
    });
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => void loadCapabilities(query).catch((error) => setStatus(error instanceof Error ? error.message : String(error))), 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  const persistConfig = async (next: Record<string, unknown>, message: string) => {
    const result = await window.saddlepoint.rpc<{ config: Record<string, unknown>; path: string }>("config.update", { config: next });
    setConfigObject(result.config);
    setConfig(JSON.stringify(result.config, null, 2));
    setConfigPath(result.path);
    setStatus(message);
    configChanged();
    await loadCapabilities(query);
  };
  const saveConfig = async () => {
    try {
      const parsed = JSON.parse(config) as Record<string, unknown>;
      await persistConfig(parsed, "Configuration saved and capabilities reloaded.");
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const login = async (provider: string, runtime: string, credentialName?: string) => {
    try {
      const result = await window.saddlepoint.rpc<{ authUrl?: string }>("provider.login.start", { provider, runtime, authName: credentialName });
      if (result.authUrl) await window.saddlepoint.openExternal(result.authUrl);
      setStatus(runtime === "claude" ? "Complete the official Claude Code login in the Terminal window." : "Connection started in your browser.");
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const saveCredential = async () => {
    if (!authName || !secret) { setStatus("Credential name and value are required."); return; }
    if (!window.confirm(`Store '${authName}' in macOS Keychain? Routes can reference the name, but the secret is never written to config.`)) return;
    try {
      await window.saddlepoint.rpc("auth.set", { name: authName, value: secret });
      setSecret("");
      setStatus(`Stored '${authName}' in macOS Keychain.`);
      const result = await window.saddlepoint.rpc<{ routing: NonNullable<typeof routingStatus> }>("config.get");
      setRoutingStatus(result.routing);
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const createSkill = async () => {
    try {
      const name = skillDraft.name.trim();
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      if (!slug) throw new Error("Add a skill name using letters, numbers, or hyphens");
      if (!skillDraft.description.trim()) throw new Error("Add a short discovery description");
      if (!skillDraft.instructions.trim()) throw new Error("Add the reusable skill instructions");
      const content = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(skillDraft.description.trim())}\n---\n\n${skillDraft.instructions.trim()}\n`;
      const result = await window.saddlepoint.rpc<SkillDocument>("skills.create", { slug, content });
      setStatus(`Created ${result.path}; it is available immediately.`);
      await loadCapabilities(query);
      configChanged();
      setSkillDraft({ name: "", description: "", instructions: "" });
      setShowSkillForm(false);
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const openSkill = async (skill: SkillSummary) => {
    try {
      const document = await window.saddlepoint.rpc<SkillDocument>("skills.read", { path: skill.path });
      setEditingSkill(document); setSkillContent(document.content); setStatus("");
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const saveSkill = async () => {
    if (!editingSkill?.slug) return;
    try {
      const validation = await window.saddlepoint.rpc<{ valid: boolean; issues: Array<{ error: string }> }>("skills.validate", { slug: editingSkill.slug, content: skillContent });
      if (!validation.valid) throw new Error(validation.issues.map((issue) => issue.error).join("; "));
      const document = await window.saddlepoint.rpc<SkillDocument>("skills.update", { slug: editingSkill.slug, content: skillContent, expectedDigest: editingSkill.digest });
      setEditingSkill(document); setSkillContent(document.content); setStatus(`Saved @${document.name} and reloaded skills.`);
      await loadCapabilities(query); configChanged();
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const duplicateSkill = async (skill: SkillSummary) => {
    const suggestion = `${skill.slug ?? skill.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-copy`;
    const slug = window.prompt("New skill slug", suggestion)?.trim();
    if (!slug) return;
    try {
      const document = await window.saddlepoint.rpc<SkillDocument>("skills.duplicate", { sourcePath: skill.path, slug, expectedDigest: skill.digest });
      setStatus(`Created @${document.name} as ${slug}.`); await loadCapabilities(query); configChanged();
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const deleteSkill = async (skill: SkillSummary) => {
    if (!skill.slug || !window.confirm(`Delete workspace skill @${skill.name}?`)) return;
    try {
      await window.saddlepoint.rpc("skills.delete", { slug: skill.slug, expectedDigest: skill.digest });
      if (editingSkill?.path === skill.path) setEditingSkill(undefined);
      setStatus(`Deleted @${skill.name}.`); await loadCapabilities(query); configChanged();
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const addMcpServer = async () => {
    if (!configObject) return;
    try {
      const name = mcpDraft.name.trim();
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{1,63}$/.test(name)) throw new Error("Server names must be 2–64 letters, numbers, hyphens, or underscores");
      const server = mcpDraft.transport === "stdio"
        ? { transport: "stdio", command: mcpDraft.command.trim(), args: mcpDraft.args.split("\n").map((item) => item.trim()).filter(Boolean), env: {}, enabled: true, reconnect: true }
        : { transport: mcpDraft.transport, url: new URL(mcpDraft.url).toString(), headers: {}, enabled: true, reconnect: true };
      if (mcpDraft.transport === "stdio" && !mcpDraft.command.trim()) throw new Error("Add the executable used to start this MCP server");
      const currentServers = (configObject.mcpServers ?? {}) as Record<string, unknown>;
      if (currentServers[name]) throw new Error(`An MCP server named '${name}' already exists`);
      await persistConfig({ ...configObject, mcpServers: { ...currentServers, [name]: server } }, `Added MCP server '${name}'.`);
      setMcpDraft({ name: "", transport: "stdio", command: "", args: "", url: "" });
      setShowMcpForm(false);
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const reconnect = async (connection: McpConnectionSummary) => {
    try {
      setStatus(`Reconnecting ${connection.server}…`);
      await window.saddlepoint.rpc("mcp.reconnect", { server: connection.server });
      await loadCapabilities(query);
      setStatus(`${connection.server} reconnected.`);
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const createLocalTool = async () => {
    try {
      const scaffold = await window.saddlepoint.rpc<LocalMcpToolScaffoldResult>("mcp.local.scaffold", localToolDraft);
      setLocalToolDraft({ slug: "", toolName: "", description: "" }); setShowLocalToolForm(false);
      setStatus(`Created ${scaffold.entrypoint} and connected '${scaffold.serverName}'.`);
      await loadCapabilities(query); configChanged();
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
  };
  const connections = [
    { name: "ChatGPT", provider: "openai", runtime: "codex", description: "ChatGPT subscription" },
    { name: "Claude", provider: "anthropic", runtime: "claude", description: "Claude subscription" },
    { name: "OpenRouter", provider: "openrouter", runtime: "api", authName: "openrouter-api", description: "API models" },
  ];
  return <Modal label="Settings" close={close}><section className="settings-modal capabilities-settings">
    <header><h2>Settings</h2><div className="header-actions"><button onClick={() => void window.saddlepoint.chooseWorkspace()}>Workspace…</button><button onClick={close}>Close</button></div></header>
    <nav className="settings-tabs" aria-label="Settings sections">
      <button className={tab === "accounts" ? "selected" : ""} onClick={() => setTab("accounts")}>Accounts</button>
      <button className={tab === "capabilities" ? "selected" : ""} onClick={() => setTab("capabilities")}>Skills & tools</button>
      <button className={tab === "configuration" ? "selected" : ""} onClick={() => setTab("configuration")}>Advanced</button>
    </nav>
    {tab === "accounts" && <div className="settings-page accounts-page">
      <div className="settings-page-heading"><div><h3>Model providers</h3><p>Connect the accounts Saddlepoint can use.</p></div><span>{providers?.models.length ?? 0} models available</span></div>
      <div className="connection-cards">{connections.map((connection) => {
        const account = providers?.accounts.find((item) => item.provider === connection.provider && item.runtime === connection.runtime);
        return <article key={connection.name}><header><h4>{connection.name}</h4><small><StatusDot status={account?.authenticated ? "completed" : "idle"} /> {account?.authenticated ? "Connected" : "Not connected"}</small></header><p>{account?.authenticated ? account.label : connection.description}</p><button onClick={() => void login(connection.provider, connection.runtime, connection.authName)}>{account?.authenticated ? "Reconnect" : "Connect"} {connection.name}</button></article>;
      })}</div>
      <section className="credential-form routing-settings"><div><h4>Automatic routing</h4><p>{routingStatus?.credentialConfigured ? "Jev connected." : "Connect Jev to choose a model for each task."} Subscription models are preferred when adequate.</p></div><label><input type="checkbox" checked={(configObject?.adjudication as { enabled?: boolean } | undefined)?.enabled !== false} onChange={(event) => { if (configObject) void persistConfig({ ...configObject, adjudication: { ...(configObject.adjudication as Record<string, unknown> ?? {}), enabled: event.target.checked } }, "Automatic routing updated.").catch((error) => setStatus(String(error))); }} />Automatic routing</label><button onClick={() => { setAuthName(String((configObject?.adjudication as { auth?: string } | undefined)?.auth ?? "typesafe-api")); document.getElementById("api-credentials")?.setAttribute("open", ""); }}>{routingStatus?.credentialConfigured ? "Update Jev key" : "Connect Jev"}</button></section>
      {providers?.accounts.filter((account) => !connections.some((item) => item.provider === account.provider && item.runtime === account.runtime)).map((account) => <p key={account.id}><StatusDot status={account.authenticated ? "completed" : "idle"} /> {account.label} · {account.authenticated ? "Connected" : "Not connected"}</p>)}
      <details id="api-credentials" className="credential-details"><summary>API credentials</summary><section className="credential-form"><div><h4>Store a credential</h4><p>Secrets stay in macOS Keychain; configuration stores only this name.</p></div><label>Name<input value={authName} onChange={(event) => setAuthName(event.target.value)} placeholder="openai-api" /></label><label>API key or token<input type="password" value={secret} onChange={(event) => setSecret(event.target.value)} placeholder="Stored in Keychain" /></label><button onClick={() => void saveCredential()}>Store credential</button></section></details>
    </div>}
    {tab === "capabilities" && <div className="settings-page capabilities-page">
      <div className="capabilities-toolbar"><div><h3>Skills and tools</h3><p>Skills add reusable instructions. Tools perform bounded actions and can come from Saddlepoint or MCP.</p></div><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search skills, tools, and MCP…" /></div>
      <div className="capability-actions"><button className="primary" onClick={() => setShowSkillForm((current) => !current)}>＋ Create skill</button><button onClick={() => setShowLocalToolForm((current) => !current)}>＋ Create local tool</button><button onClick={() => setShowMcpForm((current) => !current)}>＋ Connect MCP provider</button><button onClick={() => void window.saddlepoint.revealSkills()}>Reveal skills folder</button></div>
      {showSkillForm && <section className="guided-form"><header><div><strong>New workspace skill</strong><small>Creates a managed .saddlepoint/skills/&lt;name&gt;/SKILL.md document.</small></div><button onClick={() => setShowSkillForm(false)}>Cancel</button></header><div className="guided-form-grid"><label>Name<input value={skillDraft.name} onChange={(event) => setSkillDraft({ ...skillDraft, name: event.target.value })} placeholder="release-checklist" /></label><label>Description<input value={skillDraft.description} onChange={(event) => setSkillDraft({ ...skillDraft, description: event.target.value })} placeholder="Use when preparing a release" /></label></div><label>Instructions<textarea value={skillDraft.instructions} onChange={(event) => setSkillDraft({ ...skillDraft, instructions: event.target.value })} placeholder="Explain the repeatable process, constraints, and expected result…" /></label><button className="primary" onClick={() => void createSkill()}>Create skill</button></section>}
      {showLocalToolForm && <section className="guided-form"><header><div><strong>New local MCP tool</strong><small>Scaffolds an editable standard MCP server under .saddlepoint/tools and registers it.</small></div><button onClick={() => setShowLocalToolForm(false)}>Cancel</button></header><div className="guided-form-grid"><label>Provider slug<input value={localToolDraft.slug} onChange={(event) => setLocalToolDraft({ ...localToolDraft, slug: event.target.value })} placeholder="text-tools" /></label><label>Tool name<input value={localToolDraft.toolName} onChange={(event) => setLocalToolDraft({ ...localToolDraft, toolName: event.target.value })} placeholder="transform_text" /></label></div><label>Description<input value={localToolDraft.description} onChange={(event) => setLocalToolDraft({ ...localToolDraft, description: event.target.value })} placeholder="Transform text using a local implementation" /></label><button className="primary" onClick={() => void createLocalTool()}>Create and connect</button></section>}
      {showMcpForm && <section className="guided-form"><header><div><strong>New MCP provider</strong><small>Connect a tool provider through a local command or remote endpoint.</small></div><button onClick={() => setShowMcpForm(false)}>Cancel</button></header><div className="guided-form-grid"><label>Server name<input value={mcpDraft.name} onChange={(event) => setMcpDraft({ ...mcpDraft, name: event.target.value })} placeholder="github-tools" /></label><label>Connection<select value={mcpDraft.transport} onChange={(event) => setMcpDraft({ ...mcpDraft, transport: event.target.value })}><option value="stdio">Local command (stdio)</option><option value="streamable-http">Remote (Streamable HTTP)</option><option value="sse">Remote (legacy SSE)</option></select></label></div>{mcpDraft.transport === "stdio" ? <div className="guided-form-grid"><label>Command<input value={mcpDraft.command} onChange={(event) => setMcpDraft({ ...mcpDraft, command: event.target.value })} placeholder="npx" /></label><label>Arguments, one per line<textarea value={mcpDraft.args} onChange={(event) => setMcpDraft({ ...mcpDraft, args: event.target.value })} placeholder={'-y\n@provider/mcp-server'} /></label></div> : <label>Server URL<input value={mcpDraft.url} onChange={(event) => setMcpDraft({ ...mcpDraft, url: event.target.value })} placeholder="https://mcp.example.com/mcp" /></label>}<small>Add headers, environment references, or client-credential OAuth in Configuration after creating the provider.</small><button className="primary" onClick={() => void addMcpServer()}>Add and connect</button></section>}
      {editingSkill && <section className="guided-form skill-editor"><header><div><strong>Edit @{editingSkill.name}</strong><small>{editingSkill.path} · digest {editingSkill.digest.slice(0, 8)}</small></div><button onClick={() => setEditingSkill(undefined)}>Close</button></header><label>SKILL.md<textarea value={skillContent} onChange={(event) => setSkillContent(event.target.value)} spellCheck={false} /></label><div className="guided-form-actions"><button className="primary" onClick={() => void saveSkill()}>Validate and save</button><button onClick={() => void duplicateSkill(editingSkill)}>Duplicate</button><button className="danger-button" onClick={() => void deleteSkill(editingSkill)}>Delete</button></div></section>}
      {trialTool && <ToolTrialForm key={trialTool.name} tool={trialTool} workspace={workspace} close={() => setTrialTool(undefined)} report={setStatus} />}
      {catalog.skillIssues.length > 0 && <div className="capability-issues"><strong>{catalog.skillIssues.length} skill {catalog.skillIssues.length === 1 ? "issue" : "issues"}</strong>{catalog.skillIssues.map((issue) => <small key={issue.path}>{issue.path}: {issue.error}</small>)}</div>}
      <div className="capability-columns">
        <section><header><div><strong>Skills</strong><small>{catalog.skills.length} found</small></div></header><div className="capability-list">{catalog.skills.map((skill) => <article key={skill.path}><header><strong>@{skill.name}</strong><span className="capability-badge">{skill.source}</span></header><p>{skill.description ?? "No discovery description"}</p><footer><span>{skill.editable ? "Workspace managed" : "Read-only source"}</span><span className="capability-row-actions">{skill.editable && <button onClick={() => void openSkill(skill)}>Edit</button>}<button onClick={() => void duplicateSkill(skill)}>Duplicate</button></span></footer></article>)}{catalog.skills.length === 0 && <div className="empty">No matching skills.</div>}</div></section>
        <section><header><div><strong>Tools</strong><small>{catalog.totalTools} matching</small></div></header><div className="capability-list tool-list">{catalog.tools.map((tool) => <article key={tool.name} className={!tool.enabled ? "disabled" : ""}><header><strong>{tool.name}</strong><span className={`capability-badge risk-${tool.risk}`}>{tool.risk.replaceAll("_", " ")}</span></header><p>{tool.description}</p><footer><span>{tool.source === "mcp" ? `MCP · ${tool.mcpServer}` : "Saddlepoint built-in"}</span><span className="capability-row-actions"><button disabled={!tool.enabled} onClick={() => setTrialTool(tool)}>Try</button><details><summary>Schema</summary><pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre></details></span></footer></article>)}{catalog.tools.length === 0 && <div className="empty">No matching tools.</div>}</div></section>
      </div>
      <section className="mcp-section"><header><div><strong>MCP providers</strong><small>{catalog.mcpConnections.length} configured</small></div></header><div className="mcp-list">{catalog.mcpConnections.map((connection) => <article key={connection.server}><header><span><StatusDot status={connection.status === "connected" ? "completed" : connection.status === "connecting" ? "running" : "failed"} /><strong>{connection.server}</strong></span><span className="capability-badge">{connection.transport}</span></header><p>{connection.status}{connection.serverInfo ? ` · ${connection.serverInfo.name} ${connection.serverInfo.version}` : ""}</p><footer><span>{connection.catalog.tools} tools · {connection.catalog.resources} resources · {connection.catalog.prompts} prompts</span>{connection.enabled && <button onClick={() => void reconnect(connection)}>Reconnect</button>}</footer>{connection.error && <small className="inline-error">{connection.error}</small>}</article>)}{catalog.mcpConnections.length === 0 && <div className="empty">No MCP providers configured. Add one to make its tools discoverable.</div>}</div></section>
    </div>}
    {tab === "configuration" && <div className="config-editor settings-page"><div className="settings-page-heading"><div><h3>Advanced configuration</h3><p>Model routes, budgets, and custom policies. Changes are validated before saving.</p></div></div><textarea spellCheck={false} value={config} onChange={(event) => setConfig(event.target.value)} /><div className="settings-footer"><small>{configPath ?? "saddlepoint.yaml will be created on save"}</small><button className="primary" onClick={() => void saveConfig()}>Save and reload</button></div></div>}
    {status && <footer className="settings-status">{status}</footer>}
  </section></Modal>;
}

type ProviderWorker = {
  id: string;
  parentAgentId: string;
  parentExternalId: string;
  label: string;
  task: string;
  model: string;
  status: string;
  message: string;
  latest: string;
  updatedAt: string;
};

function orchestrationWorkers(events: HarnessEvent[]): ProviderWorker[] {
  const workers = new Map<string, ProviderWorker>();
  for (const event of events) {
    if (event.kind !== "agent.activity" || !event.agentId) continue;
    const activity = event.payload.activity as Record<string, any> | undefined;
    if (activity?.kind !== "subagent") continue;
    const workerIds = Array.isArray(activity.workerExternalIds) ? activity.workerExternalIds.map(String) : [];
    const states = activity.workers && typeof activity.workers === "object" ? activity.workers as Record<string, { status?: string; message?: string | null; label?: string | null }> : {};
    const operation = String(activity.operation ?? "update");
    for (const workerId of [...new Set([...workerIds, ...Object.keys(states)])]) {
      const previous = workers.get(workerId);
      const state = states[workerId];
      const status = String(state?.status ?? previous?.status ?? (activity.phase === "failed" ? "errored" : "running"));
      workers.set(workerId, {
        id: workerId,
        parentAgentId: event.agentId,
        parentExternalId: String(activity.parentExternalId ?? previous?.parentExternalId ?? ""),
        label: String(state?.label ?? previous?.label ?? "Provider worker"),
        task: String(activity.task ?? previous?.task ?? "Delegated provider task"),
        model: String(activity.model ?? previous?.model ?? "provider default"),
        status,
        message: String(state?.message ?? previous?.message ?? ""),
        latest: ["completed", "idle", "shutdown"].includes(status) ? "Finished" : ["failed", "errored", "notFound"].includes(status) ? "Failed" : operation === "spawnAgent" ? "Started" : operation === "sendInput" ? "Received guidance" : operation === "resumeAgent" ? "Resumed" : operation === "closeAgent" ? "Closed" : "Checked status",
        updatedAt: event.createdAt,
      });
    }
  }
  return [...workers.values()];
}

function visibleWorkerStatus(status: string): string {
  if (status === "pendingInit") return "queued";
  if (status === "errored" || status === "notFound") return "failed";
  if (status === "interrupted" || status === "shutdown") return "cancelled";
  return status;
}

function ProviderWorkerCard({ worker, workers }: { worker: ProviderWorker; workers: ProviderWorker[] }) {
  const children = workers.filter((candidate) => candidate.parentExternalId === worker.id);
  const status = visibleWorkerStatus(worker.status);
  return <div className="provider-worker-branch">
    <article className="provider-worker-card">
      <header><span><StatusDot status={status} /><strong>{worker.label.replaceAll("_", " ")}</strong></span><small>{status}</small></header>
      <p>{worker.task}</p>
      <footer><span>{worker.model}</span><span>{worker.latest} · {new Date(worker.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></footer>
      {worker.message && <details><summary>Result</summary><pre>{worker.message}</pre></details>}
    </article>
    {children.length > 0 && <div className="provider-worker-children">{children.map((child) => <ProviderWorkerCard key={child.id} worker={child} workers={workers} />)}</div>}
  </div>;
}

function AgentWorkCard({ agent, agents, workers, selected, onSelect }: { agent: Agent; agents: Agent[]; workers: ProviderWorker[]; selected?: string; onSelect(id: string): void }) {
  const children = agents.filter((item) => item.parentId === agent.id);
  const agentWorkers = workers.filter((worker) => worker.parentAgentId === agent.id);
  const workerIds = new Set(agentWorkers.map((worker) => worker.id));
  const rootWorkers = agentWorkers.filter((worker) => !workerIds.has(worker.parentExternalId));
  return <li className="agent-work-branch">
    <button className={`agent-work-card ${selected === agent.id ? "selected" : ""}`} aria-current={selected === agent.id ? "true" : undefined} onClick={() => onSelect(agent.id)}>
      <header><span><StatusDot status={agent.status} /><strong>{agent.role}</strong></span><small>{agent.status}</small></header>
      <p>{agent.task}</p>
      <footer><span>{agent.routingPinned ? "Manual" : "Auto"} · {agent.routeSnapshot?.model ?? agent.route} · {agent.routeSnapshot?.reasoning ?? "default thinking"}</span><span>{agent.taskList.length > 0 ? `${agent.taskList.filter((task) => task.status === "completed" || task.status === "skipped").length}/${agent.taskList.length} tasks` : `${agent.usage.inputTokens + agent.usage.outputTokens} tokens`}</span></footer>
    </button>
    {(children.length > 0 || rootWorkers.length > 0) && <ul className="agent-work-children">
      {children.map((child) => <AgentWorkCard key={child.id} agent={child} agents={agents} workers={workers} selected={selected} onSelect={onSelect} />)}
      {rootWorkers.map((worker) => <li key={worker.id}><ProviderWorkerCard worker={worker} workers={agentWorkers} /></li>)}
    </ul>}
  </li>;
}

function ApprovalCard({ approval, agents, selectAgent, resolve }: { approval: Approval; agents: Agent[]; selectAgent(id: string): void; resolve(id: string, approved: boolean, plan: boolean, response?: unknown, alwaysApprove?: boolean): void }) {
  const questions = Array.isArray(approval.detail.questions) ? approval.detail.questions as Array<Record<string, any>> : [];
  const requestedBy = approval.detail.requestedBy && typeof approval.detail.requestedBy === "object" ? approval.detail.requestedBy as Record<string, unknown> : {};
  const requesterId = typeof requestedBy.agentId === "string" ? requestedBy.agentId : approval.agentId;
  const requester = agents.find((agent) => agent.id === requesterId);
  const requesterRole = requester?.role ?? String(requestedBy.role ?? "Agent");
  const reason = String(approval.detail.reason ?? requestedBy.task ?? "This Agent needs your decision before it can continue.");
  const risk = String(approval.detail.risk ?? approval.kind).replaceAll("_", " ");
  const command = typeof approval.detail.command === "string"
    ? approval.detail.command
    : approval.detail.input && typeof approval.detail.input === "object" && typeof (approval.detail.input as Record<string, unknown>).command === "string"
      ? String((approval.detail.input as Record<string, unknown>).command)
      : null;
  const effect = command
    ? `Command: ${command}`
    : typeof approval.detail.name === "string"
      ? `Tool: ${approval.detail.name}`
      : typeof approval.detail.path === "string"
        ? `Path: ${approval.detail.path}`
        : typeof approval.detail.url === "string"
          ? `External target: ${approval.detail.url}`
          : null;
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [json, setJson] = useState("{}");
  const answer = (question: Record<string, any>, value: string) => {
    const next = { ...answers, [String(question.question ?? question.id)]: value };
    if (question.id) next[String(question.id)] = value;
    setAnswers(next);
  };
  const submitInput = () => {
    let response: unknown = { answers };
    if (questions.length === 0) {
      try { response = JSON.parse(json); } catch { return; }
    }
    resolve(approval.id, true, false, response);
  };
  return <div className={`approval-card ${approval.kind === "input" ? "input-card" : ""}`}><div><div className="approval-heading"><strong>{approval.title}</strong><span className={`capability-badge risk-${String(approval.detail.risk ?? approval.kind)}`}>{risk}</span></div><button className="approval-requester" onClick={() => requesterId && selectAgent(requesterId)}><StatusDot status={requester?.status ?? "queued"} /><span>Requested by <strong>{requesterRole}</strong>{requester && <small>{requester.status} · {requester.route}</small>}</span></button>
    <p className="approval-reason">{reason}</p>{effect && <code className="approval-effect">{effect}</code>}
    {approval.kind !== "input" && <details><summary>Technical details</summary><pre>{JSON.stringify(approval.detail, null, 2)}</pre></details>}
    {approval.kind === "input" && <div className="input-questions">{questions.length ? questions.map((question) => <label key={String(question.id ?? question.question)}>{String(question.question ?? question.header ?? "Response")}{Array.isArray(question.options) ? <select value={answers[String(question.question ?? question.id)] ?? ""} onChange={(event) => answer(question, event.target.value)}><option value="">Choose…</option>{question.options.map((option: any) => <option key={String(option.label)} value={String(option.label)}>{String(option.label)}</option>)}</select> : <input value={answers[String(question.question ?? question.id)] ?? ""} onChange={(event) => answer(question, event.target.value)} />}</label>) : <textarea value={json} onChange={(event) => setJson(event.target.value)} spellCheck={false} />}</div>}
  </div><div className="approval-actions"><button onClick={() => resolve(approval.id, false, approval.kind === "plan")}>Deny</button><button className="primary" onClick={approval.kind === "input" ? submitInput : () => resolve(approval.id, true, approval.kind === "plan")}>{approval.kind === "input" ? "Submit" : "Approve once"}</button>{approval.kind !== "input" && approval.kind !== "plan" && <button className="always-approve" onClick={() => resolve(approval.id, true, false, undefined, true)}>Always approve for this task<small>Ordinary prompts only; gates remain</small></button>}</div></div>;
}

function AgentDetail({ agent, agents, events, select, command, speak, isRoot }: { agent: Agent; agents: Agent[]; events: HarnessEvent[]; select(id: string): void; command(type: string, extra?: object): void; speak(text: string): void; isRoot: boolean }) {
  const parent = agent.parentId ? agents.find((candidate) => candidate.id === agent.parentId) : undefined;
  const children = agents.filter((candidate) => candidate.parentId === agent.id);
  const activity = events.filter((event) => event.agentId === agent.id && event.kind !== "agent.delta").slice(-10).reverse();
  const currentTask = agent.taskList.find((task) => task.status === "in_progress");
  const durationMs = Math.max(0, new Date(agent.updatedAt).getTime() - new Date(agent.createdAt).getTime());
  const duration = durationMs < 60_000 ? `${Math.round(durationMs / 1_000)}s` : `${Math.round(durationMs / 60_000)}m`;
  const access = agent.permission.approvalMode === "unrestricted" || agent.permission.yolo
    ? "Always approve (YOLO)"
    : agent.permission.approvalMode === "contained"
      ? "Contained"
      : "Ask every time";
  const eventSummary = (event: HarnessEvent) => {
    if (event.kind === "agent.route") {
      const decision = event.payload.decision as Agent["routingDecision"];
      return `${decision?.selected ?? agent.route} · ${decision?.reasoning ?? "default thinking"} · ${decision?.adjudication?.reason ?? decision?.source ?? ""}`;
    }
    const detail = event.payload.activity && typeof event.payload.activity === "object" ? event.payload.activity as Record<string, unknown> : event.payload;
    const value = detail.message ?? detail.title ?? detail.name ?? detail.status ?? detail.error ?? event.kind.replaceAll(".", " ");
    return String(value).slice(0, 220);
  };
  return <section className="agent-detail">
    <header><strong>{agent.role}</strong><small><StatusDot status={agent.status} /> {agent.status} · attempt {agent.attempt}</small></header>
    {(parent || children.length > 0) && <div className="agent-lineage">{parent ? <button onClick={() => select(parent.id)}>↑ {parent.role}</button> : <span>Root Agent</span>}<span>→</span><strong>{agent.role}</strong>{children.length > 0 && <span>→</span>}{children.map((child) => <button key={child.id} onClick={() => select(child.id)}>↓ {child.role}</button>)}</div>}
    <details className="agent-assignment" open={!isRoot}><summary>Assignment</summary><p>{agent.task}</p>{currentTask && <strong>Now: {currentTask.step}</strong>}</details>
    {agent.skills.length > 0 && <div className="running-skills"><small>ACTIVE SKILLS</small>{agent.skills.map((skill) => <span key={skill}>@{skill}</span>)}</div>}
    <div className="control-bar">
      {terminal.has(agent.status)
        ? <button onClick={() => command("retry")}>Retry</button>
        : <>{agent.status === "paused" ? <button onClick={() => command("resume")}>Resume</button> : <button onClick={() => command("pause")}>Pause</button>}<button onClick={() => command("cancel")}>Cancel</button></>}
      <details className="more-actions"><summary>More</summary><div>
        <button onClick={() => { const route = prompt("Fork onto route (blank reuses the current route, or its configured replacement)", ""); if (route !== null) command("fork", route.trim() ? { route: route.trim() } : {}); }}>Fork</button>
        <button onClick={() => { const route = prompt("New route", agent.route); if (route) command("reassign", { route }); }}>Reassign</button>
        {agent.worktree?.isolated && agent.worktree.status !== "removed" && <button onClick={() => command("merge", { target: "parent" })}>Merge worktree</button>}
        {agent.worktree?.status === "merged" && <button onClick={() => command("cleanup_worktree")}>Clean worktree</button>}
      </div></details>
    </div>
    <details className="agent-metadata"><summary>Model & usage</summary><div className="agent-facts"><span><small>MODEL</small><strong title={agent.route}>{agent.routeSnapshot?.model ?? agent.route} · {agent.routeSnapshot?.reasoning ?? "default thinking"}</strong></span><span><small>TOKENS</small><strong>{(agent.usage.inputTokens + agent.usage.outputTokens).toLocaleString()}</strong></span><span><small>ELAPSED</small><strong>{duration}</strong></span><span><small>ACCESS</small><strong>{access}</strong></span><span><small>WORKSPACE</small><strong title={agent.workspace}>{agent.workspace.split("/").pop()}</strong></span><span><small>BUDGET</small><strong>{agent.budget.maxTokens ? `${agent.budget.maxTokens.toLocaleString()} tokens` : "No token cap"}</strong></span></div></details>
    {agent.taskList.length > 0 && <details className="agent-task-list" open={Boolean(currentTask)}><summary><strong>Steps</strong><small>{agent.taskList.filter((task) => task.status === "completed" || task.status === "skipped").length}/{agent.taskList.length} done</small></summary><ol>{agent.taskList.map((task) => <li key={task.id} className={`task-${task.status}`}><span>{task.status === "completed" ? "✓" : task.status === "skipped" ? "–" : task.status === "in_progress" ? "▶" : "○"}</span><div><strong>{task.step}</strong><small>{task.status.replaceAll("_", " ")}{task.note ? ` · ${task.note}` : ""}</small></div></li>)}</ol></details>}
    <details className="agent-metadata"><summary>Permissions & workspace</summary><dl><dt>Worktree</dt><dd>{agent.worktree?.status ?? "Shared workspace"}{agent.worktree?.branch ? ` · ${agent.worktree.branch}` : ""}</dd><dt>Tools</dt><dd>{agent.permission.tools.length} allowed</dd><dt>Write roots</dt><dd>{agent.permission.writePaths.join(", ") || "None"}</dd><dt>Network</dt><dd>{agent.permission.networkHosts.join(", ") || "None"}</dd></dl></details>
    {agent.routingDecision?.adjudication && <details className="agent-activity"><summary>Routing decision</summary><p>{agent.routingDecision.adjudication.reason}</p><p>{agent.routingDecision.adjudication.model} · {agent.routingDecision.adjudication.durationMs} ms{agent.routingDecision.adjudication.confidence !== undefined ? ` · ${Math.round(agent.routingDecision.adjudication.confidence * 100)}% selection confidence` : ""}{agent.routingDecision.adjudication.intelligence !== undefined ? ` · reasoning demand ${agent.routingDecision.adjudication.intelligence.toFixed(1)}/3` : ""}</p><pre>{JSON.stringify(agent.routingDecision.adjudication, null, 2)}</pre></details>}
    {(agent.pendingInputs?.length ?? 0) > 0 && <p>{agent.pendingInputs!.length} message(s) queued for the next turn.</p>}
    {activity.length > 0 && <details className="agent-activity"><summary>Recent activity · {activity.length}</summary><ol>{activity.map((event) => <li key={event.id}><time>{new Date(event.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time><span><strong>{event.kind.replaceAll(".", " ")}</strong><small>{eventSummary(event)}</small></span></li>)}</ol></details>}
    {agent.output && !isRoot && <details className="agent-result" open={!isRoot && terminal.has(agent.status)}><summary>Result</summary><div><button className="text-button" onClick={() => speak(agent.output!)}>Read aloud</button><pre>{agent.output}</pre></div></details>}
    {agent.error && <div className="error-box">{agent.error}</div>}
  </section>;
}

function OrchestrationPanel({ agents, root, selected, events, select, command, speak, close }: {
  agents: Agent[];
  root?: Agent;
  selected?: Agent;
  events: HarnessEvent[];
  select(id: string): void;
  command(type: string, extra?: object): void;
  speak(text: string): void;
  close(): void;
}) {
  const workers = orchestrationWorkers(events);
  const activeAgents = agents.filter((agent) => ["queued", "running", "waiting_tool", "waiting_approval", "paused"].includes(agent.status)).length;
  return <aside id="agent-inspector" className="orchestration-panel panel" aria-label="Agent inspector">
    <header className="orchestration-header"><h2>Agents</h2><div className="orchestration-counts"><span>{agents.length} total{workers.length > 0 && ` · ${workers.length} provider workers`}</span>{activeAgents > 0 && <strong>{activeAgents} active</strong>}</div><button className="icon-button" aria-label="Close agent inspector" onClick={close}>×</button></header>
    <nav className="work-map" aria-label="Agent hierarchy"><ul className="agent-tree">
      {agents.filter((agent) => !agent.parentId || !agents.some((parent) => parent.id === agent.parentId)).map((agent) => <AgentWorkCard key={agent.logicalId} agent={agent} agents={agents} workers={workers} selected={selected?.id} onSelect={select} />)}
    </ul>{agents.length === 0 && <div className="empty center">Agents will appear here.</div>}</nav>
    {selected && <AgentDetail agent={selected} agents={agents} events={events} select={select} isRoot={selected.id === root?.id} command={command} speak={speak} />}
  </aside>;
}

type WorkStyle = "automatic" | "solo" | "thorough" | "custom";
type ComposerPicker = "tools" | "skills" | "model" | "routing" | "workflow" | "workstyle" | "limits" | "env";

const workStyles: Array<{ id: WorkStyle; name: string; description: string }> = [
  { id: "automatic", name: "Automatic", description: "Adapt planning, review, and delegation to the task." },
  { id: "solo", name: "Solo", description: "Use one agent without delegation." },
  { id: "thorough", name: "Thorough", description: "Always plan and verify; allow useful delegation." },
  { id: "custom", name: "Custom", description: "Use the exact policy and limits below." },
];

function modelLabel(model: AvailableModelRoute | undefined, fallback: string): string {
  const effort = model?.routingMetadata?.defaultReasoning;
  return `${model?.displayName ?? fallback}${effort ? ` · ${effort}` : ""}`;
}

function matchesModel(model: AvailableModelRoute, query: string): boolean {
  const text = `${modelLabel(model, model.model)} ${model.model} ${model.provider} ${model.runtime} ${model.source === "configured" ? model.route : ""}`.toLowerCase();
  return !model.hidden && query.split(/\s+/).every((word) => text.includes(word));
}

function ComposerToolbar({ model, approval, chooseModel, setApproval, children }: {
  model: string;
  approval: ApprovalMode;
  chooseModel(): void;
  setApproval?(value: ApprovalMode): void;
  children: React.ReactNode;
}) {
  return <div className="composer-toolbar">
    <button className="model-chip" title={model} aria-label={`Model: ${model}`} onClick={chooseModel}>{model} <span>⌄</span></button>
    {setApproval ? <select aria-label="Approval policy" title="Permission changes apply when you send" className={approval === "unrestricted" ? "unrestricted-access" : ""} value={approval} onChange={(event) => setApproval(event.target.value as ApprovalMode)}>
      <option value="contained">Contained access</option><option value="strict">Ask every time</option><option value="unrestricted">Always approve</option>
    </select> : <span className="inherited-access" title="Subagents retain their assigned permissions">{approval === "unrestricted" ? "Always approve" : approval === "strict" ? "Ask every time" : "Contained access"}</span>}
    <details className="composer-more"><summary>Options</summary><div onClick={(event) => { if ((event.target as HTMLElement).closest("button")) event.currentTarget.parentElement?.removeAttribute("open"); }}>{children}</div></details>
  </div>;
}

function NewTaskComposer({ workspace, workflows, options, capabilities, submit, startWorkflow }: {
  workspace: string;
  workflows: Array<{ id: string; description?: string }>;
  options: HarnessOptions;
  capabilities: CapabilityCatalog;
  submit(input: { prompt: string; profile: TaskProfileRequest; capabilityMode: CapabilityMode; routingProfile: string; rootRoute?: string; skills: string[]; tools: string[]; approvalMode: ApprovalMode; allowSecrets: string[]; images: string[]; workspace: string; orchestration: OrchestrationPolicy }): Promise<void>;
  startWorkflow(id: string, args: unknown, profile: Exclude<TaskProfileRequest, "auto">, capabilityMode: CapabilityMode, routingProfile: string, rootRoute: string | undefined, skills: string[], tools: string[], approvalMode: ApprovalMode, allowSecrets: string[], workspace: string): Promise<void>;
}) {
  const defaults = options.orchestration ?? { planning: "auto", evaluation: "auto", delegation: "auto", maxDepth: 3, maxChildrenPerAgent: 4, maxAgentsPerSession: 32 };
  const profileNames = Object.keys(options.profiles);
  const defaultRouting = profileNames.includes("default") ? "default" : profileNames[0] ?? "";
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [taskPrompt, setTaskPrompt] = useState("");
  const [cursor, setCursor] = useState(0);
  const [profile, setProfile] = useState<TaskProfileRequest>("auto");
  const [capabilityMode, setCapabilityMode] = useState<CapabilityMode>("default");
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("contained");
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [selectedTools, setSelectedTools] = useState<string[]>([]);
  const [routingProfile, setRoutingProfile] = useState(defaultRouting);
  const [rootRoute, setRootRoute] = useState("");
  const [workStyle, setWorkStyle] = useState<WorkStyle>("automatic");
  const [planning, setPlanning] = useState<OrchestrationPolicy["planning"]>(defaults.planning);
  const [evaluation, setEvaluation] = useState<OrchestrationPolicy["evaluation"]>(defaults.evaluation);
  const [delegation, setDelegation] = useState<OrchestrationPolicy["delegation"]>(defaults.delegation);
  const [maxDepth, setMaxDepth] = useState(defaults.maxDepth);
  const [maxChildren, setMaxChildren] = useState(defaults.maxChildrenPerAgent);
  const [maxAgents, setMaxAgents] = useState(defaults.maxAgentsPerSession);
  const [secretGrants, setSecretGrants] = useState("");
  const [images, setImages] = useState<string[]>([]);
  const [workflow, setWorkflow] = useState("");
  const [workflowArgs, setWorkflowArgs] = useState("{}");
  const [picker, setPicker] = useState<ComposerPicker>();
  const [pickerQuery, setPickerQuery] = useState("");
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [listening, setListening] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState("");
  const [sessionWorkspace, setSessionWorkspace] = useState(workspace);

  useEffect(() => setSessionWorkspace((current) => current || workspace), [workspace]);
  useEffect(() => {
    if (!options.profiles[routingProfile]) setRoutingProfile(defaultRouting);
  }, [defaultRouting, options.profiles, routingProfile]);
  useEffect(() => {
    if (workStyle !== "automatic") return;
    setPlanning(defaults.planning); setEvaluation(defaults.evaluation); setDelegation(defaults.delegation);
    setMaxDepth(defaults.maxDepth); setMaxChildren(defaults.maxChildrenPerAgent); setMaxAgents(defaults.maxAgentsPerSession);
  }, [options.orchestration]);

  const selectedProfile = options.profiles[routingProfile];
  const availableModels = options.models.filter((model) => !selectedProfile?.allowedRoutes.length
    || selectedProfile.allowedRoutes.includes(model.route)
    || selectedProfile.allowedRoutes.includes(model.templateRoute)
    || (selectedProfile.allowDiscoveredModels !== false && model.templateRoute.startsWith("provider/")));
  useEffect(() => { if (rootRoute && !availableModels.some((model) => model.route === rootRoute)) setRootRoute(""); }, [rootRoute, availableModels.map((model) => model.route).join("|")]);
  const selectedModel = availableModels.find((model) => model.route === rootRoute);
  const commandFragment = composerCommandFragment(taskPrompt, cursor);
  const paletteCommands = commandFragment ? composerCommandMatches(commandFragment.query) : [];
  useEffect(() => setPaletteIndex(0), [commandFragment?.query]);
  const mentionFragment = commandFragment ? null : composerSkillMentionFragment(taskPrompt, cursor);
  const mentionSuggestions = mentionFragment ? capabilities.skills
    .filter((skill) => skill.active && (!mentionFragment.query || `${skill.name} ${skill.description ?? ""}`.toLowerCase().includes(mentionFragment.query))).slice(0, 6) : [];
  useEffect(() => setMentionIndex(0), [mentionFragment?.query]);
  const previewProfile = resolveTaskProfile(taskPrompt, profile).profile;
  const selectedWorkflow = workflows.find((item) => item.id === workflow);
  const needle = pickerQuery.trim().toLowerCase();
  const matchingTools = capabilities.tools.filter((tool) => tool.enabled && (!needle || `${tool.name} ${tool.description} ${tool.source}`.toLowerCase().includes(needle)));
  const matchingSkills = capabilities.skills.filter((skill) => skill.active && (!needle || `${skill.name} ${skill.description ?? ""} ${skill.source}`.toLowerCase().includes(needle)));
  const matchingModels = availableModels.filter((model) => matchesModel(model, needle));
  const matchingRoutingProfiles = profileNames.filter((name) => !needle || `${name} ${options.profiles[name]?.defaultRoute ?? ""}`.toLowerCase().includes(needle));
  const matchingWorkflows = workflows.filter((item) => !needle || `${item.id} ${item.description ?? ""}`.toLowerCase().includes(needle));

  const focusPrompt = (position?: number) => window.setTimeout(() => {
    promptRef.current?.focus();
    if (position !== undefined) promptRef.current?.setSelectionRange(position, position);
  }, 0);
  const clearOverrides = () => {
    setProfile("auto"); setCapabilityMode("default"); setApprovalMode("contained");
    setSelectedSkills([]); setSelectedTools([]); setRoutingProfile(defaultRouting); setRootRoute("");
    setWorkStyle("automatic"); setPlanning(defaults.planning); setEvaluation(defaults.evaluation); setDelegation(defaults.delegation);
    setMaxDepth(defaults.maxDepth); setMaxChildren(defaults.maxChildrenPerAgent); setMaxAgents(defaults.maxAgentsPerSession);
    setSecretGrants(""); setImages([]); setWorkflow(""); setWorkflowArgs("{}"); setPicker(undefined); setPickerQuery("");
  };
  const chooseWorkStyle = (style: WorkStyle) => {
    setWorkStyle(style);
    if (style === "automatic") {
      setPlanning(defaults.planning); setEvaluation(defaults.evaluation); setDelegation(defaults.delegation);
      setMaxDepth(defaults.maxDepth); setMaxChildren(defaults.maxChildrenPerAgent); setMaxAgents(defaults.maxAgentsPerSession);
    } else if (style === "solo") {
      setPlanning("auto"); setEvaluation("auto"); setDelegation("disabled"); setMaxDepth(0); setMaxChildren(0); setMaxAgents(1);
    } else if (style === "thorough") {
      setPlanning("always"); setEvaluation("always"); setDelegation("allowed");
      setMaxDepth(Math.max(3, defaults.maxDepth)); setMaxChildren(Math.max(4, defaults.maxChildrenPerAgent)); setMaxAgents(Math.max(32, defaults.maxAgentsPerSession));
    }
  };
  const attach = async () => {
    setError("");
    try {
      const chosen = await window.saddlepoint.chooseImages();
      setImages((current) => [...new Set([...current, ...chosen])]);
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const applyCommand = (command: string) => {
    if (!commandFragment) return;
    const nextPrompt = removeComposerCommandFragment(taskPrompt, commandFragment);
    setTaskPrompt(nextPrompt); setCursor(Math.min(commandFragment.start, nextPrompt.length)); setPickerQuery("");
    if (["auto", "general", "code", "research", "plan"].includes(command)) setProfile(command as TaskProfileRequest);
    else if (command === "default") { setCapabilityMode("default"); setSelectedTools([]); setSelectedSkills([]); }
    else if (command === "all") { setCapabilityMode("all"); setSelectedTools([]); }
    else if (command === "safe") setApprovalMode("contained");
    else if (command === "ask") setApprovalMode("strict");
    else if (command === "dangerous") setApprovalMode("unrestricted");
    else if (["tools", "skills", "model", "routing", "workflow", "workstyle", "limits", "env"].includes(command)) setPicker(command as ComposerPicker);
    else if (command === "attach") void attach();
    else if (command === "reset") clearOverrides();
    focusPrompt(Math.min(commandFragment.start, nextPrompt.length));
  };
  const insertSkillMention = (skill: SkillSummary) => {
    if (!mentionFragment) return;
    const replacement = replaceComposerSkillMention(taskPrompt, mentionFragment, skill.name);
    setTaskPrompt(replacement.text); setCursor(replacement.cursor);
    setSelectedSkills((current) => current.includes(skill.name) ? current : [...current, skill.name]);
    focusPrompt(replacement.cursor);
  };
  const removeSkill = (name: string) => {
    setSelectedSkills((current) => current.filter((item) => item !== name));
    setTaskPrompt((current) => current.replace(new RegExp(`(^|\\s)@${name.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}\\b`, "gi"), "$1").replace(/ {2,}/g, " "));
  };
  const chooseDirectory = async () => {
    setError("");
    try { const selected = await window.saddlepoint.chooseDirectory(sessionWorkspace || workspace); if (selected) setSessionWorkspace(selected); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const dictate = async () => {
    setListening(true); setError("");
    try {
      const text = await window.saddlepoint.dictate();
      if (!text) throw new Error("Dictation ended without recognized speech.");
      setTaskPrompt((current) => `${current}${current ? " " : ""}${text}`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setListening(false); }
  };
  const launch = async () => {
    if (launching) return;
    setError("");
    if (!sessionWorkspace) { setError("Choose a workspace before starting."); return; }
    if (!routingProfile) { setError("Configure at least one routing profile before starting."); return; }
    const allowSecrets = [...new Set(secretGrants.split(/[\s,]+/).map((name) => name.trim()).filter(Boolean))];
    const invalidSecret = allowSecrets.find((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
    if (invalidSecret) { setError(`Environment grant '${invalidSecret}' is not a valid variable name.`); return; }
    if (!workflow && !taskPrompt.trim()) { setError("Describe what Saddlepoint should accomplish."); return; }
    setLaunching(true);
    try {
      if (workflow) {
        let args: unknown;
        try { args = JSON.parse(workflowArgs); } catch { throw new Error("Workflow arguments must be valid JSON."); }
        await startWorkflow(workflow, args, previewProfile, capabilityMode, routingProfile, rootRoute || undefined, selectedSkills, selectedTools, approvalMode, allowSecrets, sessionWorkspace);
      } else {
        await submit({ prompt: taskPrompt, profile, capabilityMode, routingProfile, rootRoute: rootRoute || undefined, skills: selectedSkills, tools: selectedTools, approvalMode, allowSecrets, images, workspace: sessionWorkspace, orchestration: { planning, evaluation, delegation, maxDepth, maxChildrenPerAgent: maxChildren, maxAgentsPerSession: maxAgents } });
      }
      setTaskPrompt(""); setCursor(0); clearOverrides();
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setLaunching(false); }
  };

  const pickerPanel = picker && <div className="composer-picker" onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setPicker(undefined); focusPrompt(); } }}>
    <header><div><strong>{picker === "env" ? "Environment grants" : picker === "limits" ? "Agent limits" : `Choose ${picker}`}</strong><small>{picker === "tools" || picker === "skills" ? "Choose what this task can use." : "Applies to this task."}</small></div><button onClick={() => { setPicker(undefined); setPickerQuery(""); focusPrompt(); }}>Done</button></header>
    {["tools", "skills", "model", "routing", "workflow"].includes(picker) && <input autoFocus type="search" value={pickerQuery} onChange={(event) => setPickerQuery(event.target.value)} placeholder={`Search ${picker}…`} />}
    {picker === "tools" && <div className="composer-picker-list">{matchingTools.map((tool) => <label key={tool.name}><input type="checkbox" checked={selectedTools.includes(tool.name)} onChange={() => { setCapabilityMode("custom"); setSelectedTools((current) => current.includes(tool.name) ? current.filter((item) => item !== tool.name) : [...current, tool.name]); }} /><span><strong>{tool.name}</strong><small>{tool.description}</small></span></label>)}</div>}
    {picker === "skills" && <div className="composer-picker-list">{matchingSkills.map((skill) => <label key={skill.path}><input type="checkbox" checked={selectedSkills.includes(skill.name)} onChange={() => { setCapabilityMode("custom"); setSelectedSkills((current) => current.includes(skill.name) ? current.filter((item) => item !== skill.name) : [...current, skill.name]); }} /><span><strong>@{skill.name}</strong><small>{skill.description ?? skill.source}</small></span></label>)}</div>}
    {picker === "model" && <div className="composer-picker-list"><button className={!rootRoute ? "selected" : ""} onClick={() => { setRootRoute(""); setPicker(undefined); }}>Auto · Jev <small>Fallback: {selectedProfile?.defaultRoute}</small></button>{matchingModels.map((model) => <button key={model.route} title={model.route} className={rootRoute === model.route ? "selected" : ""} onClick={() => { setRootRoute(model.route); setPicker(undefined); }}><strong>{modelLabel(model, model.route)}</strong><small>{model.provider} · {model.runtime === "api" ? "API" : model.runtime}{model.source === "configured" ? ` · ${model.route}` : ""}</small></button>)}</div>}
    {picker === "routing" && <div className="composer-picker-list">{matchingRoutingProfiles.map((name) => <button key={name} className={routingProfile === name ? "selected" : ""} onClick={() => { setRoutingProfile(name); setRootRoute(""); setPicker(undefined); }}><strong>{name}</strong><small>{options.profiles[name]?.defaultRoute}</small></button>)}</div>}
    {picker === "workflow" && <div className="composer-picker-list">{matchingWorkflows.map((item) => <button key={item.id} onClick={() => { setWorkflow(item.id); setWorkflowArgs("{}"); setPicker(undefined); }}><strong>{item.id}</strong><small>{item.description ?? "Workflow"}</small></button>)}{matchingWorkflows.length === 0 && <small className="empty">No matching workflows.</small>}</div>}
    {picker === "workstyle" && <div className="composer-picker-list">{workStyles.map((style) => <button key={style.id} className={workStyle === style.id ? "selected" : ""} onClick={() => { chooseWorkStyle(style.id); if (style.id !== "custom") setPicker(undefined); }}><strong>{style.name}</strong><small>{style.description}</small></button>)}</div>}
    {picker === "limits" && <div className="composer-fields"><label>Depth<input type="number" min={0} max={16} value={maxDepth} onChange={(event) => { setMaxDepth(Number(event.target.value)); setWorkStyle("custom"); }} /></label><label>Children per agent<input type="number" min={0} max={64} value={maxChildren} onChange={(event) => { setMaxChildren(Number(event.target.value)); setWorkStyle("custom"); }} /></label><label>Total agents<input type="number" min={1} max={256} value={maxAgents} onChange={(event) => { setMaxAgents(Number(event.target.value)); setWorkStyle("custom"); }} /></label></div>}
    {picker === "env" && <div className="composer-fields single"><label>Variable names<input autoFocus value={secretGrants} onChange={(event) => setSecretGrants(event.target.value)} placeholder="GH_TOKEN, DATABASE_URL" /><small>Values stay outside prompts and events.</small></label></div>}
  </div>;

  return <div className="composer new-task-composer composer-first">
    <div className="composer-topline"><button className="workspace-chip" title={sessionWorkspace} onClick={() => void chooseDirectory()}>⌂ {sessionWorkspace.split("/").filter(Boolean).at(-1) ?? "Workspace"}</button><div className="override-chips">
      {profile !== "auto" && <span>Profile · {profile}<button onClick={() => setProfile("auto")}>×</button></span>}
      {capabilityMode !== "default" && <span>Capabilities · {capabilityMode}<button onClick={() => { setCapabilityMode("default"); setSelectedTools([]); }}>×</button></span>}
      {selectedSkills.map((name) => <span key={`skill-${name}`}>@{name}<button onClick={() => removeSkill(name)}>×</button></span>)}
      {selectedTools.map((name) => <span key={`tool-${name}`}>{name}<button onClick={() => setSelectedTools((current) => current.filter((item) => item !== name))}>×</button></span>)}
      {routingProfile !== defaultRouting && <span>Routing · {routingProfile}<button onClick={() => { setRoutingProfile(defaultRouting); setRootRoute(""); }}>×</button></span>}
      {workStyle !== "automatic" && <span>Work style · {workStyle}<button onClick={() => chooseWorkStyle("automatic")}>×</button></span>}
      {secretGrants.trim() && <span>Environment · {secretGrants.split(/[\s,]+/).filter(Boolean).length}<button onClick={() => setSecretGrants("")}>×</button></span>}
      {workflow && <span>Workflow · {workflow}<button onClick={() => { setWorkflow(""); setWorkflowArgs("{}"); }}>×</button></span>}
    </div></div>
    <div className="task-prompt-wrap">
      {images.length > 0 && <div className="attachments">{images.map((image) => <span key={image}>▧ {image.split("/").pop()} <button onClick={() => setImages((current) => current.filter((item) => item !== image))}>×</button></span>)}</div>}
      <textarea aria-label="Task" ref={promptRef} autoFocus value={taskPrompt} onChange={(event) => { setTaskPrompt(event.target.value); setCursor(event.target.selectionStart); }} onSelect={(event) => setCursor(event.currentTarget.selectionStart)} placeholder="What would you like to do?" onKeyDown={(event) => {
        if (commandFragment && paletteCommands.length > 0 && event.key === "ArrowDown") { event.preventDefault(); setPaletteIndex((current) => (current + 1) % paletteCommands.length); return; }
        if (commandFragment && paletteCommands.length > 0 && event.key === "ArrowUp") { event.preventDefault(); setPaletteIndex((current) => (current - 1 + paletteCommands.length) % paletteCommands.length); return; }
        if (commandFragment && paletteCommands.length > 0 && event.key === "Enter" && !event.metaKey && !event.ctrlKey) { event.preventDefault(); applyCommand(paletteCommands[paletteIndex]?.id ?? paletteCommands[0]!.id); return; }
        if (mentionSuggestions.length > 0 && event.key === "ArrowDown") { event.preventDefault(); setMentionIndex((current) => (current + 1) % mentionSuggestions.length); return; }
        if (mentionSuggestions.length > 0 && event.key === "ArrowUp") { event.preventDefault(); setMentionIndex((current) => (current - 1 + mentionSuggestions.length) % mentionSuggestions.length); return; }
        if (mentionSuggestions.length > 0 && event.key === "Enter" && !event.metaKey && !event.ctrlKey) { event.preventDefault(); insertSkillMention(mentionSuggestions[mentionIndex] ?? mentionSuggestions[0]!); return; }
        if (event.key === "Escape") { setPicker(undefined); if (commandFragment) setTaskPrompt(removeComposerCommandFragment(taskPrompt, commandFragment)); return; }
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void launch(); }
      }} />
      {commandFragment && <div className="command-palette">{paletteCommands.length > 0 ? ["Profile", "Capabilities", "Access", "Execution"].map((group) => {
        const commands = paletteCommands.filter((command) => command.group === group);
        return commands.length > 0 && <section key={group}><small>{group}</small>{commands.map((command) => <button key={command.id} className={paletteCommands[paletteIndex]?.id === command.id ? "selected" : ""} onMouseDown={(event) => event.preventDefault()} onClick={() => applyCommand(command.id)}><strong>/{command.id}</strong><span>{command.description}</span></button>)}</section>;
      }) : <div className="empty">No matching command. The text will remain part of your prompt.</div>}</div>}
      {mentionSuggestions.length > 0 && <div className="skill-mentions">{mentionSuggestions.map((skill, index) => <button key={skill.path} className={mentionIndex === index ? "selected" : ""} onMouseDown={(event) => event.preventDefault()} onClick={() => insertSkillMention(skill)}><strong>@{skill.name}</strong><small>{skill.description ?? "Reusable workspace instructions"}</small></button>)}</div>}
      {pickerPanel}
      {workflow && <div className="workflow-arguments"><header><strong>{workflow}</strong><small>{selectedWorkflow?.description}</small></header><label>Arguments (JSON)<textarea spellCheck={false} value={workflowArgs} onChange={(event) => setWorkflowArgs(event.target.value)} /></label></div>}
      <div className="composer-footer"><ComposerToolbar model={rootRoute ? modelLabel(selectedModel, rootRoute) : "Auto · Jev"} approval={approvalMode} chooseModel={() => { setPickerQuery(""); setPicker("model"); }} setApproval={setApprovalMode}>
        <button onClick={() => void attach()}>Attach image</button><button onClick={() => void dictate()} disabled={listening}>{listening ? "Listening…" : "Dictate"}</button>
        {(["skills", "tools", "workstyle", "workflow", "routing", "limits", "env"] as const).map((item) => <button key={item} onClick={() => { setPickerQuery(""); setPicker(item); }}>{({ skills: "Skills", tools: "Tools", workstyle: "Work style", workflow: "Workflow", routing: "Routing profile", limits: "Agent limits", env: "Environment grants" })[item]}</button>)}
        <label>Task mode<select value={profile} onChange={(event) => setProfile(event.target.value as TaskProfileRequest)}>{["auto", "general", "code", "research", "plan"].map((value) => <option key={value} value={value}>{value === "auto" ? "Automatic" : value}</option>)}</select></label>
        <button onClick={clearOverrides}>Reset options</button>
      </ComposerToolbar><button className="send" disabled={launching || (!workflow && !taskPrompt.trim())} onClick={() => void launch()}>{launching ? "Starting…" : "Start task"} <kbd>⌘↵</kbd></button></div>
    </div>
    {error && <small className="composer-error">{error}</small>}
  </div>;
}

interface FollowupDraft {
  message: string;
  images: string[];
  route?: string | null;
  capabilityMode?: CapabilityMode;
  tools?: string[];
  skills?: string[];
  approvalMode?: ApprovalMode;
}

function Conversation({ session, agent, isRoot, active, agents, events, approvals, capabilities, models, profiles, send, selectAgent, resolve }: {
  session: Session;
  agent?: Agent;
  isRoot: boolean;
  active: boolean;
  agents: Agent[];
  events: HarnessEvent[];
  approvals: Approval[];
  capabilities: CapabilityCatalog;
  models: AvailableModelRoute[];
  profiles: HarnessOptions["profiles"];
  send(draft: FollowupDraft): Promise<void>;
  selectAgent(id: string): void;
  resolve(id: string, approved: boolean, plan: boolean, response?: unknown, alwaysApprove?: boolean): void;
}) {
  const [message, setMessage] = useState("");
  const [images, setImages] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [picker, setPicker] = useState<"tools" | "skills" | "model">();
  const [pickerQuery, setPickerQuery] = useState("");
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [capabilityMode, setCapabilityMode] = useState<CapabilityMode>();
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>();
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [selectedTools, setSelectedTools] = useState<string[]>([]);
  const [route, setRoute] = useState<string | null | undefined>();
  const thread = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const commandFragment = composerCommandFragment(message, cursor);
  const paletteCommands = commandFragment ? composerCommandMatches(commandFragment.query, "followup").filter((command) => isRoot || ["model", "attach", "reset"].includes(command.id)) : [];
  const mentionFragment = commandFragment || !isRoot ? null : composerSkillMentionFragment(message, cursor);
  const mentionSuggestions = mentionFragment ? capabilities.skills
    .filter((skill) => skill.active && (!mentionFragment.query || `${skill.name} ${skill.description ?? ""}`.toLowerCase().includes(mentionFragment.query)))
    .slice(0, 6) : [];
  const selectedProfile = profiles[session.routingProfile];
  const availableModels = models.filter((model) => model.route === agent?.route
    || !selectedProfile?.allowedRoutes.length
    || selectedProfile.allowedRoutes.includes(model.route)
    || selectedProfile.allowedRoutes.includes(model.templateRoute)
    || (selectedProfile.allowDiscoveredModels !== false && model.templateRoute.startsWith("provider/")));
  const needle = pickerQuery.trim().toLowerCase();
  const matchingTools = capabilities.tools.filter((tool) => tool.enabled && (!needle || `${tool.name} ${tool.description} ${tool.source}`.toLowerCase().includes(needle)));
  const matchingSkills = capabilities.skills.filter((skill) => skill.active && (!needle || `${skill.name} ${skill.description ?? ""} ${skill.source}`.toLowerCase().includes(needle)));
  const matchingModels = availableModels.filter((model) => matchesModel(model, needle));
  useEffect(() => setPaletteIndex(0), [commandFragment?.query]);
  useEffect(() => setMentionIndex(0), [mentionFragment?.query]);
  const focusInput = (position?: number) => window.setTimeout(() => {
    input.current?.focus();
    if (position !== undefined) input.current?.setSelectionRange(position, position);
  }, 0);
  const attach = async () => {
    setError("");
    try {
      const chosen = await window.saddlepoint.chooseImages();
      setImages((current) => [...new Set([...current, ...chosen])]);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const clearOverrides = () => {
    setCapabilityMode(undefined); setApprovalMode(undefined); setSelectedSkills([]); setSelectedTools([]); setRoute(undefined);
    setImages([]); setPicker(undefined); setPickerQuery("");
  };
  const applyCommand = (command: string) => {
    if (!commandFragment) return;
    const nextMessage = removeComposerCommandFragment(message, commandFragment);
    const nextCursor = Math.min(commandFragment.start, nextMessage.length);
    setMessage(nextMessage); setCursor(nextCursor); setPickerQuery("");
    if (command === "default") { setCapabilityMode("default"); setSelectedTools([]); setSelectedSkills([]); }
    else if (command === "all") { setCapabilityMode("all"); setSelectedTools([]); }
    else if (command === "tools" || command === "skills") {
      setCapabilityMode("custom");
      setSelectedTools(session.selectedTools);
      setSelectedSkills(session.selectedSkills);
      setPicker(command);
    } else if (command === "safe") setApprovalMode("contained");
    else if (command === "ask") setApprovalMode("strict");
    else if (command === "dangerous") setApprovalMode("unrestricted");
    else if (command === "model") setPicker("model");
    else if (command === "attach") void attach();
    else if (command === "reset") clearOverrides();
    focusInput(nextCursor);
  };
  const insertSkillMention = (skill: SkillSummary) => {
    if (!mentionFragment) return;
    const replacement = replaceComposerSkillMention(message, mentionFragment, skill.name);
    setMessage(replacement.text); setCursor(replacement.cursor);
    setSelectedSkills((current) => current.includes(skill.name) ? current : [...current, skill.name]);
    focusInput(replacement.cursor);
  };
  const removeSkill = (name: string) => {
    setSelectedSkills((current) => current.filter((item) => item !== name));
    setMessage((current) => current.replace(new RegExp(`(^|\\s)@${name.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}\\b`, "gi"), "$1").replace(/ {2,}/g, " "));
  };
  const entries = agent ? agentConversation(session, agent, agents, events) : [];
  const submitMessage = async () => {
    const value = message.trim();
    if ((!value && images.length === 0) || !agent || sending) return;
    setSending(true);
    setError("");
    try {
      await send({
        message: value,
        images,
        ...(route !== undefined ? { route } : {}),
        ...(capabilityMode ? { capabilityMode } : {}),
        ...(capabilityMode === "custom" || capabilityMode === "default" ? { tools: selectedTools, skills: selectedSkills } : selectedSkills.length > 0 ? { skills: selectedSkills } : {}),
        ...(approvalMode ? { approvalMode } : {}),
      });
      setMessage("");
      setCursor(0);
      clearOverrides();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setSending(false); }
  };
  const groups = conversationGroups(entries);
  const hiddenCount = showAll ? 0 : Math.max(0, groups.length - 24);
  const visibleGroups = groups.slice(hiddenCount);
  const renderEntry = (entry: ConversationEntry) => <div key={entry.id} className={`conversation-message ${entry.role}`}>
    <strong>{entry.role === "user" ? "You" : entry.role === "assistant" ? isRoot ? "Saddlepoint" : agent?.role ?? "Agent" : "System"}</strong>
    <div className={`conversation-content ${entry.role === "assistant" ? "markdown" : "plain"}`}>
      {entry.role === "assistant" ? <MarkdownContent text={entry.text} /> : entry.text}
    </div>
  </div>;
  const tailLength = entries.at(-1)?.text.length ?? 0;
  useEffect(() => {
    const element = thread.current;
    if (active && element && stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [active, entries.length, tailLength, approvals.length]);
  const pickerPanel = picker && <div className="composer-picker conversation-picker" onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setPicker(undefined); focusInput(); } }}>
    <header><div><strong>Choose {picker}</strong><small>{picker === "model" ? "Applies when you send your next message." : "Selections update this conversation when sent."}</small></div><button onClick={() => { setPicker(undefined); setPickerQuery(""); focusInput(); }}>Done</button></header>
    <input autoFocus type="search" value={pickerQuery} onChange={(event) => setPickerQuery(event.target.value)} placeholder={`Search ${picker}…`} />
    {picker === "tools" && <div className="composer-picker-list">{matchingTools.map((tool) => <label key={tool.name}><input type="checkbox" checked={selectedTools.includes(tool.name)} onChange={() => setSelectedTools((current) => current.includes(tool.name) ? current.filter((item) => item !== tool.name) : [...current, tool.name])} /><span><strong>{tool.name}</strong><small>{tool.description}</small></span></label>)}</div>}
    {picker === "skills" && <div className="composer-picker-list">{matchingSkills.map((skill) => <label key={skill.path}><input type="checkbox" checked={selectedSkills.includes(skill.name)} onChange={() => setSelectedSkills((current) => current.includes(skill.name) ? current.filter((item) => item !== skill.name) : [...current, skill.name])} /><span><strong>@{skill.name}</strong><small>{skill.description ?? skill.source}</small></span></label>)}</div>}
    {picker === "model" && <div className="composer-picker-list"><button className={route === null ? "selected" : ""} onClick={() => { setRoute(null); setPicker(undefined); focusInput(); }}><strong>Auto · Jev</strong><small>Choose a model and thinking level for each message</small></button>{matchingModels.map((model) => <button key={model.route} title={model.route} className={route === model.route ? "selected" : ""} onClick={() => { setRoute(model.route); setPicker(undefined); focusInput(); }}><strong>{modelLabel(model, model.route)}</strong><small>{model.provider} · {model.runtime === "api" ? "API" : model.runtime}{model.source === "configured" ? ` · ${model.route}` : ""}</small></button>)}</div>}
  </div>;
  return <>
    <div className="conversation-recipient"><span><StatusDot status={agent?.status ?? "queued"} /><strong>{isRoot ? "Root" : agent?.role}</strong><small>{agent?.status.replaceAll("_", " ")}</small></span>{!isRoot && <small>Direct conversation · <button onClick={() => session.rootAgentId && selectAgent(session.rootAgentId)}>Back to Root</button></small>}</div>
    <div className="conversation-thread" ref={thread} onScroll={(event) => { const element = event.currentTarget; stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48; }}>
      {hiddenCount > 0 && <button className="earlier-messages" onClick={() => setShowAll(true)}>Show earlier messages</button>}
      {visibleGroups.map((group) => {
        const first = group[0]!;
        if (first.role !== "assistant" || first.phase !== "commentary") return renderEntry(first);
        const live = group === groups.at(-1) && agent && !terminal.has(agent.status);
        return <details className="progress-updates" key={first.id} open={Boolean(live)}><summary>{live ? "Working" : "Progress"} · {group.length} {group.length === 1 ? "update" : "updates"}</summary>{group.map(renderEntry)}</details>;
      })}
    </div>
    <div className="conversation-options"><ComposerToolbar
      model={route === null || (route === undefined && !agent?.routingPinned) ? "Auto · Jev" : route ? modelLabel(models.find((model) => model.route === route), route) : `${agent?.routeSnapshot?.model ?? agent?.route ?? "Model"}${agent?.routeSnapshot?.reasoning ? ` · ${agent.routeSnapshot.reasoning}` : ""}`}
      approval={approvalMode ?? agent?.permission.approvalMode ?? session.permission.approvalMode} setApproval={isRoot ? setApprovalMode : undefined}
      chooseModel={() => { setPickerQuery(""); setPicker("model"); }}>
      <button onClick={() => void attach()}>Attach image</button>
      {isRoot && (["skills", "tools"] as const).map((item) => <button key={item} onClick={() => {
        if (capabilityMode !== "custom") { setSelectedTools(session.selectedTools); setSelectedSkills(session.selectedSkills); }
        setCapabilityMode("custom"); setPickerQuery(""); setPicker(item);
      }}>{item === "skills" ? "Skills" : "Tools"}</button>)}
      <button onClick={clearOverrides}>Reset draft options</button>
    </ComposerToolbar>{(agent?.pendingInputs?.length ?? 0) > 0 && <small>{agent!.pendingInputs!.length} queued</small>}</div>
    {approvals.length > 0 && <div className="conversation-approvals"><div className="approval-context"><strong>Decision needed</strong><small>Sending guidance declines the pending request.</small></div>{approvals.map((approval) => <ApprovalCard key={approval.id} approval={approval} agents={agents} selectAgent={selectAgent} resolve={resolve} />)}</div>}
    {(capabilityMode || selectedSkills.length > 0 || selectedTools.length > 0) && <div className="override-chips conversation-overrides">
      {capabilityMode && <span>Capabilities · {capabilityMode}<button onClick={() => { setCapabilityMode(undefined); setSelectedTools([]); }}>×</button></span>}
      {selectedSkills.map((name) => <span key={`followup-skill-${name}`}>@{name}<button onClick={() => removeSkill(name)}>×</button></span>)}
      {selectedTools.map((name) => <span key={`followup-tool-${name}`}>{name}<button onClick={() => setSelectedTools((current) => current.filter((item) => item !== name))}>×</button></span>)}
    </div>}
    {images.length > 0 && <div className="attachments conversation-attachments">{images.map((image) => <span key={image}>▧ {image.split("/").pop()} <button onClick={() => setImages(images.filter((item) => item !== image))}>×</button></span>)}</div>}
    <div className="conversation-composer"><div className="conversation-input-wrap"><textarea aria-label={`Message ${isRoot ? "Root" : agent?.role ?? "agent"}`} ref={input} value={message} onChange={(event) => { setMessage(event.target.value); setCursor(event.target.selectionStart); }} onSelect={(event) => setCursor(event.currentTarget.selectionStart)} placeholder={agent ? approvals.length > 0 ? "Ask a question or send guidance…" : `Message ${isRoot ? "Root" : agent.role}…` : "The conversation will become available when a agent agent starts."} disabled={!agent || sending} onKeyDown={(event) => {
      if (commandFragment && paletteCommands.length > 0 && event.key === "ArrowDown") { event.preventDefault(); setPaletteIndex((current) => (current + 1) % paletteCommands.length); return; }
      if (commandFragment && paletteCommands.length > 0 && event.key === "ArrowUp") { event.preventDefault(); setPaletteIndex((current) => (current - 1 + paletteCommands.length) % paletteCommands.length); return; }
      if (commandFragment && paletteCommands.length > 0 && event.key === "Enter" && !event.metaKey && !event.ctrlKey) { event.preventDefault(); applyCommand(paletteCommands[paletteIndex]?.id ?? paletteCommands[0]!.id); return; }
      if (mentionSuggestions.length > 0 && event.key === "ArrowDown") { event.preventDefault(); setMentionIndex((current) => (current + 1) % mentionSuggestions.length); return; }
      if (mentionSuggestions.length > 0 && event.key === "ArrowUp") { event.preventDefault(); setMentionIndex((current) => (current - 1 + mentionSuggestions.length) % mentionSuggestions.length); return; }
      if (mentionSuggestions.length > 0 && event.key === "Enter" && !event.metaKey && !event.ctrlKey) { event.preventDefault(); insertSkillMention(mentionSuggestions[mentionIndex] ?? mentionSuggestions[0]!); return; }
      if (event.key === "Escape") { setPicker(undefined); if (commandFragment) { const next = removeComposerCommandFragment(message, commandFragment); setMessage(next); setCursor(Math.min(commandFragment.start, next.length)); } return; }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submitMessage(); }
    }} />
      {commandFragment && <div className="command-palette conversation-command-palette">{paletteCommands.length > 0 ? ["Capabilities", "Access", "Execution"].map((group) => {
        const commands = paletteCommands.filter((command) => command.group === group);
        return commands.length > 0 && <section key={group}><small>{group}</small>{commands.map((command) => <button key={command.id} className={paletteCommands[paletteIndex]?.id === command.id ? "selected" : ""} onMouseDown={(event) => event.preventDefault()} onClick={() => applyCommand(command.id)}><strong>/{command.id}</strong><span>{command.description}</span></button>)}</section>;
      }) : <div className="empty">No matching follow-up command. The text will be sent normally.</div>}</div>}
      {mentionSuggestions.length > 0 && <div className="skill-mentions conversation-skill-mentions">{mentionSuggestions.map((skill, index) => <button key={skill.path} className={mentionIndex === index ? "selected" : ""} onMouseDown={(event) => event.preventDefault()} onClick={() => insertSkillMention(skill)}><strong>@{skill.name}</strong><small>{skill.description ?? "Reusable workspace instructions"}</small></button>)}</div>}
      {pickerPanel}
    </div><button className="send" disabled={!agent || (!message.trim() && images.length === 0) || sending} onClick={() => void submitMessage()}>{sending ? "Sending…" : approvals.length > 0 ? "Send guidance" : "Send"} <kbd>⌘↵</kbd></button></div>
    {error && <small className="conversation-error">{error}</small>}
  </>;
}

function mime(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase();
  return ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : ext === "gif" ? "image/gif" : "image/jpeg";
}

function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [sessionEvents, setSessionEvents] = useState<HarnessEvent[]>([]);
  const [selectedSessionId, setSelectedSession] = useState<string | null>();
  const selectedSessionRef = useRef<string | null | undefined>(selectedSessionId);
  selectedSessionRef.current = selectedSessionId;
  const [selectedAgentId, setSelectedAgent] = useState<string>();
  const [inspectorOpen, setInspectorOpen] = useState<boolean>();
  const [openedThreads, setOpenedThreads] = useState<string[]>([]);
  const [workspace, setWorkspace] = useState("");
  const [settings, setSettings] = useState(false);
  const [evaluations, setEvaluations] = useState(false);
  const [workflows, setWorkflows] = useState<Array<{ id: string; description?: string }>>([]);
  const [notice, setNotice] = useState("");
  const [options, setOptions] = useState<HarnessOptions>({ routes: {}, profiles: {}, models: [] });
  const [capabilities, setCapabilities] = useState<CapabilityCatalog>(emptyCapabilityCatalog);
  const refreshHarnessOptions = async () => {
    const [configuration, capabilityCatalog, modelCatalog] = await Promise.all([
      window.saddlepoint.rpc<{ config: HarnessOptions }>("config.get"),
      window.saddlepoint.rpc<CapabilityCatalog>("capabilities.catalog", { includeDisabled: true, limit: 500 }),
      window.saddlepoint.rpc<ModelRouteCatalog>("routes.catalog"),
    ]);
    setOptions({ ...configuration.config, models: modelCatalog.routes });
    setCapabilities(capabilityCatalog);
  };
  const refresh = async (preferredSessionId?: string) => {
    const next = await window.saddlepoint.snapshot();
    setSnapshot(next);
    setSelectedSession((current) => {
      const firstUserSession = next.sessions.find((session) => session.origin.kind !== "evaluation")?.id ?? null;
      if (preferredSessionId) return preferredSessionId;
      if (current === undefined) return firstUserSession;
      if (current !== null && !next.sessions.some((session) => session.id === current)) return firstUserSession;
      return current;
    });
  };
  useEffect(() => {
    void Promise.all([
      refresh(),
      window.saddlepoint.connection().then((value) => setWorkspace(value.workspace)),
      window.saddlepoint.rpc<Array<{ id: string; description?: string }>>("workflows.list").then(setWorkflows),
      refreshHarnessOptions(),
    ]).catch((reason) => setNotice(reason instanceof Error ? reason.message : String(reason)));
    return window.saddlepoint.onEvent((event) => {
      if (event.sessionId === selectedSessionRef.current) {
        setSessionEvents((current) => current.some((item) => item.id === event.id) ? current : [...current, event]);
      }
      if (event.kind === "system.notice" && event.payload.message) setNotice(String(event.payload.message));
      void refresh().catch((reason) => setNotice(reason instanceof Error ? reason.message : String(reason)));
      if (changesProviderCatalog(event)) void refreshHarnessOptions().catch((reason) => setNotice(reason instanceof Error ? reason.message : String(reason)));
    });
  }, []);
  useEffect(() => {
    const sessionId = selectedSessionId;
    if (!sessionId) { setSessionEvents([]); return; }
    let cancelled = false;
    void window.saddlepoint.rpc<HarnessEvent[]>("events.list", { since: 0, sessionId }).then((history) => {
      if (cancelled) return;
      setSessionEvents((current) => {
        const byId = new Map([...history, ...current.filter((event) => event.sessionId === sessionId)].map((event) => [event.id, event]));
        return [...byId.values()].sort((left, right) => left.sequence - right.sequence);
      });
    }).catch((reason) => { if (!cancelled) setNotice(reason instanceof Error ? reason.message : String(reason)); });
    return () => { cancelled = true; };
  }, [selectedSessionId]);
  if (!snapshot) return <div className="loading">Connecting to Saddlepoint…</div>;
  const session: Session | undefined = selectedSessionId === null
    ? undefined
    : snapshot.sessions.find((item) => item.id === selectedSessionId) ?? snapshot.sessions[0];
  const agents = session ? snapshot.agents.filter((agent) => agent.sessionId === session.id) : [];
  const root = agents.find((agent) => agent.id === session?.rootAgentId);
  const topologyAgents = agentHierarchy(agents);
  const chosen = agents.find((agent) => agent.id === selectedAgentId);
  const selectedAgent = topologyAgents.find((agent) => agent.logicalId === chosen?.logicalId) ?? root;
  const showInspector = inspectorOpen ?? topologyAgents.length > 1;
  const conversationAgents = topologyAgents.filter((agent) => agent.logicalId === root?.logicalId || agent.logicalId === selectedAgent?.logicalId || openedThreads.includes(agent.logicalId));
  const approvals = snapshot.approvals.filter((approval) => approval.status === "pending" && approval.sessionId === session?.id);
  const rpc = async (method: string, params: unknown) => {
    try {
      await window.saddlepoint.rpc(method, params);
      await refresh();
      setNotice("Command accepted.");
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const createSession = async (input: { prompt: string; profile: TaskProfileRequest; capabilityMode: CapabilityMode; routingProfile: string; rootRoute?: string; skills: string[]; tools: string[]; approvalMode: ApprovalMode; allowSecrets: string[]; images: string[]; workspace: string; orchestration: OrchestrationPolicy }) => {
    try {
      const created = await window.saddlepoint.rpc<Session>("session.create", {
        prompt: input.prompt,
        profile: input.profile,
        capabilityMode: input.capabilityMode,
        routingProfile: input.routingProfile,
        workspace: input.workspace,
        routeOverrides: input.rootRoute ? { root: input.rootRoute } : {},
        skills: input.skills,
        tools: input.tools,
        images: input.images.map((imagePath) => ({ path: imagePath, mediaType: mime(imagePath) })),
        approvalMode: input.approvalMode,
        allowSecrets: input.allowSecrets,
        orchestration: input.orchestration,
      });
      setWorkspace(input.workspace);
      await refresh(created.id);
      setNotice("Session started.");
    } catch (reason) {
      throw reason;
    }
  };
  const startWorkflow = async (workflowId: string, args: unknown, profile: Exclude<TaskProfileRequest, "auto">, capabilityMode: CapabilityMode, routingProfile: string, rootRoute: string | undefined, skills: string[], tools: string[], approvalMode: ApprovalMode, allowSecrets: string[], sessionWorkspace: string) => {
    try {
      const created = await window.saddlepoint.rpc<Session>("workflow.start", {
        workflowId,
        args,
        profile,
        capabilityMode,
        routingProfile,
        workspace: sessionWorkspace,
        routeOverrides: rootRoute ? { root: rootRoute } : {},
        skills,
        tools,
        approvalMode,
        allowSecrets,
      });
      setWorkspace(sessionWorkspace);
      await refresh(created.id);
      setNotice("Workflow session started.");
    } catch (reason) {
      throw reason;
    }
  };
  const deleteSession = async (target: Session) => {
    const confirmed = window.confirm(`Delete “${target.title}”?\n\nThis permanently removes the session history, agents, approvals, artifacts, and isolated worktrees. Your main workspace files are not changed.`);
    if (!confirmed) return;
    try {
      const result = await window.saddlepoint.rpc<{ deleted: boolean }>("session.delete", { sessionId: target.id });
      if (!result.deleted) throw new Error("Session no longer exists");
      const next = await window.saddlepoint.snapshot();
      setSnapshot(next);
      setSessionEvents((current) => current.filter((event) => event.sessionId !== target.id));
      if (selectedSessionId === target.id) setSelectedSession(next.sessions.find((item) => item.origin.kind !== "evaluation")?.id ?? null);
      setSelectedAgent(undefined);
      setNotice("Session deleted.");
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const messageAgent = async (target: Agent, draft: FollowupDraft) => {
    try {
      const guidingPastApproval = approvals.some((approval) => approval.agentId === target.id);
      await window.saddlepoint.rpc("agent.command", {
        agentId: target.id,
        command: {
          type: "steer",
          message: draft.message,
          images: draft.images.map((imagePath) => ({ path: imagePath, mediaType: mime(imagePath) })),
          ...(draft.route !== undefined ? { route: draft.route } : {}),
          ...(draft.capabilityMode ? { capabilityMode: draft.capabilityMode } : {}),
          ...(draft.tools ? { tools: draft.tools } : {}),
          ...(draft.skills ? { skills: draft.skills } : {}),
          ...(draft.approvalMode ? { approvalMode: draft.approvalMode } : {}),
        },
      });
      await refresh(session?.id);
      setNotice(guidingPastApproval
        ? `Guidance sent to ${target.role}; its pending request was declined.`
        : terminal.has(target.status) ? `Continued the conversation with ${target.role}.` : `Message queued for ${target.role}.`);
    } catch (reason) {
      const error = reason instanceof Error ? reason : new Error(String(reason));
      setNotice(error.message);
      throw error;
    }
  };
  const resolveDecision = async (approvalId: string, approved: boolean, plan: boolean, response?: unknown, alwaysApprove = false) => {
    try {
      const execution = await window.saddlepoint.rpc<Session | null>(plan ? "plan.resolve" : "approval.resolve", { approvalId, approved, response, alwaysApprove });
      await refresh(plan && approved && execution ? execution.id : session?.id);
      setNotice(approved ? alwaysApprove ? "Approved; future ordinary requests will be approved automatically for this task." : "Approval granted." : "Request denied.");
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const selectAgent = (id: string) => {
    setSelectedAgent(id); setInspectorOpen(true);
    const agent = agents.find((item) => item.id === id);
    if (agent) setOpenedThreads((current) => current.includes(agent.logicalId) ? current : [...current, agent.logicalId]);
  };
  return <main className={`app-shell ${session && showInspector ? "inspector-open" : ""} ${session ? "" : "new-session-shell"}`}>
    <SessionList snapshot={snapshot} selected={selectedSessionId} onSelect={(id) => { setSelectedSession(id); setSelectedAgent(undefined); setOpenedThreads([]); setInspectorOpen(undefined); }} onNew={() => { setSelectedSession(null); setSelectedAgent(undefined); setOpenedThreads([]); setInspectorOpen(undefined); }} onEvaluations={() => setEvaluations(true)} onSettings={() => setSettings(true)} />
    <section className="workspace-panel panel">
      {session ? <>
        <header className="session-header"><div className="session-heading"><h1 title={session.title}>{session.title}</h1><small className="session-directory" title={session.workspace}>{session.workspace.split("/").filter(Boolean).at(-1)}</small></div><div className="session-header-actions"><div className="session-status"><StatusDot status={session.status} />{session.status.replaceAll("_", " ")}</div>
          {root && !terminal.has(root.status) && <button onClick={() => void rpc("agent.command", { agentId: root.id, command: { type: root.status === "paused" ? "resume" : "pause" } })}>{root.status === "paused" ? "Resume" : "Pause"}</button>}
          <button aria-expanded={showInspector} aria-controls="agent-inspector" onClick={() => setInspectorOpen(!showInspector)}>Agents · {topologyAgents.length}</button>
          <details className="session-menu"><summary aria-label="Task actions">•••</summary><div>{root && !terminal.has(root.status) && <button onClick={() => void rpc("agent.command", { agentId: root.id, command: { type: "cancel" } })}>Stop task</button>}<button className="danger-button" onClick={() => void deleteSession(session)}>Delete task…</button></div></details>
        </div></header>
        {notice && <div className="notice-bar" role="status"><span>{notice}</span><button aria-label="Dismiss notification" onClick={() => setNotice("")}>×</button></div>}
        {approvals.some((approval) => approval.agentId !== selectedAgent?.id) && <div className="other-agent-decisions">{approvals.filter((approval) => approval.agentId !== selectedAgent?.id).map((approval) => <button key={approval.id} onClick={() => approval.agentId && selectAgent(approval.agentId)}>Decision needed · {agents.find((agent) => agent.id === approval.agentId)?.role ?? "Agent"}</button>)}</div>}
        {conversationAgents.map((agent) => <div key={`${session.id}-${agent.logicalId}`} className="agent-conversation" hidden={agent.logicalId !== selectedAgent?.logicalId}>
          <Conversation session={session} agent={agent} isRoot={agent.logicalId === root?.logicalId} active={agent.logicalId === selectedAgent?.logicalId} agents={agents} events={sessionEvents} approvals={approvals.filter((approval) => approval.agentId === agent.id)} capabilities={capabilities} models={options.models} profiles={options.profiles} send={(draft) => messageAgent(agent, draft)} selectAgent={selectAgent} resolve={(id, approved, plan, response, alwaysApprove) => void resolveDecision(id, approved, plan, response, alwaysApprove)} />
        </div>)}
      </> : <div className="new-session-stage">{notice && <small className="notice new-session-notice">{notice}</small>}<NewTaskComposer key="new-session" workspace={workspace} workflows={workflows} options={options} capabilities={capabilities} submit={createSession} startWorkflow={startWorkflow} /></div>}
    </section>
    {session && showInspector && <OrchestrationPanel agents={topologyAgents} root={root} selected={selectedAgent} events={sessionEvents} select={selectAgent} close={() => setInspectorOpen(false)} command={(type, extra = {}) => selectedAgent && void rpc("agent.command", { agentId: selectedAgent.id, command: { type, ...extra } })} speak={(text) => void window.saddlepoint.speak(text)} />}
    {settings && <Settings workspace={workspace} close={() => setSettings(false)} configChanged={() => void refreshHarnessOptions().catch((reason) => setNotice(reason instanceof Error ? reason.message : String(reason)))} />}
    {evaluations && <Evaluations models={options.models} close={() => setEvaluations(false)} openSession={(id) => { setSelectedSession(id); setSelectedAgent(undefined); }} />}
  </main>;
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);
