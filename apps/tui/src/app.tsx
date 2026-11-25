import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, useStdout, useStdin } from "ink";
import { agentConversation, agentHierarchy, type HarnessClient } from "@saddlepoint/client";
import type { Agent, HarnessEvent, ModelRouteCatalog, SkillSummary, Snapshot } from "@saddlepoint/protocol";
import { Composer } from "./composer.js";
import { Decisions, CommandOutput } from "./decisions.js";
import { TurnActivity } from "./activity-view.js";
import { activityLabel, type ActivityMap } from "./activity.js";
import { watchSession, type ConnectionState } from "./live.js";
import { agentPath, clean, hierarchyRows, transcriptLines, viewport, type ScrollAnchor, type View } from "./navigation.js";
import { suggestionWindow, type ViewAction } from "./commands.js";

interface ThreadView { anchor: ScrollAnchor | null; expanded: boolean; seenSequence: number; }
const emptyThread = (): ThreadView => ({ anchor: null, expanded: false, seenSequence: 0 });
const terminal = new Set(["completed", "failed", "cancelled"]);

export function App({ client, initial, initialWorkspace, initialModels, initialSkills }: {
  client: HarnessClient; initial: Snapshot; initialWorkspace: string; initialModels: ModelRouteCatalog; initialSkills: SkillSummary[];
}) {
  const { stdout } = useStdout();
  const { stdin } = useStdin();
  const [size, setSize] = useState({ columns: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
  useEffect(() => {
    const resize = () => setSize({ columns: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
    stdout.on("resize", resize); return () => { stdout.off("resize", resize); };
  }, [stdout]);
  const [snapshot, setSnapshot] = useState(initial);
  const [view, setView] = useState<View>("tasks");
  const [sessionId, setSessionId] = useState<string>();
  const [logicalId, setLogicalId] = useState<string>();
  const [visited, setVisited] = useState<Array<{ sessionId: string; logicalId: string }>>([]);
  const [activities, setActivities] = useState<ActivityMap>({});
  const [events, setEvents] = useState<HarnessEvent[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>();
  const [loading, setLoading] = useState(false);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [notice, setNotice] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [decisions, setDecisions] = useState<false | "manual" | "automatic">(false);
  const [output, setOutput] = useState<string>();
  const dialog = decisions || output !== undefined;
  const [query, setQuery] = useState("");
  const [taskFilter, setTaskFilter] = useState(false);
  const [taskIndex, setTaskIndex] = useState(0);
  const [treeIndex, setTreeIndex] = useState(0);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [threads, setThreads] = useState<Record<string, ThreadView>>({});
  const previous = useRef<Array<{ view: View; sessionId?: string; logicalId?: string }>>([]);
  const live = useRef<ReturnType<typeof watchSession>>();
  const historyCache = useRef(new Map<string, { events: HarnessEvent[]; nextBefore: number | null | undefined }>());
  const acceptSnapshot = useCallback((next: Snapshot) => setSnapshot((current) => next.lastSequence >= current.lastSequence ? next : current), []);
  const refresh = useCallback(async () => acceptSnapshot(await client.snapshot()), [client, acceptSnapshot]);
  useEffect(() => {
    const cached = sessionId ? historyCache.current.get(sessionId) : undefined;
    setEvents(cached?.events ?? []); setNextBefore(cached?.nextBefore); setMenuOpen(false);
    const watcher = watchSession(client, sessionId, snapshot.lastSequence, {
      activity: setActivities, snapshot: acceptSnapshot, connection: setConnection, error: setNotice,
      history: (events, before, loading) => { setEvents(events); setNextBefore(before); setLoading(loading); if (sessionId) historyCache.current.set(sessionId, { events, nextBefore: before }); },
    }, cached);
    live.current = watcher; return watcher;
  }, [client, sessionId, acceptSnapshot]);
  const session = snapshot.sessions.find((item) => item.id === sessionId);
  const agents = useMemo(() => snapshot.agents.filter((item) => item.sessionId === sessionId), [snapshot.agents, sessionId]);
  const hierarchy = useMemo(() => agentHierarchy(agents), [agents]);
  const root = agents.find((item) => item.id === session?.rootAgentId);
  const selected = hierarchy.find((item) => item.logicalId === logicalId) ?? root;
  const threadKey = selected ? `${sessionId}/${selected.logicalId}` : "new";
  const thread = threads[threadKey] ?? emptyThread();
  const updateThread = (patch: Partial<ThreadView>) => setThreads((current) => ({ ...current, [threadKey]: { ...(current[threadKey] ?? emptyThread()), ...patch } }));
  const allPending = useMemo(() => snapshot.approvals.filter((item) => item.status === "pending"), [snapshot.approvals]);
  const notifiedDecisions = useRef(new Set<string>());
  useEffect(() => {
    if (!allPending.length) { setDecisions((current) => current === "automatic" ? false : current); return; }
    const fresh = allPending.filter((approval) => !notifiedDecisions.current.has(approval.id));
    if (!fresh.length) return;
    for (const approval of fresh) notifiedDecisions.current.add(approval.id);
    // BEL is non-printing: bypass Ink's log writer, which would clear and redraw the UI.
    if (stdout.isTTY) stdout.write("\u0007");
    setDecisions((current) => current || "automatic");
  }, [allPending, stdout]);
  const tasks = snapshot.sessions.filter((item) => item.origin.kind !== "evaluation" && (!taskFilter || !terminal.has(item.status)) && `${item.title} ${item.workspace}`.toLowerCase().includes(query.toLowerCase())).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  const rows = hierarchyRows(hierarchy, collapsed);
  const remember = () => previous.current.push({ view, sessionId, logicalId });
  const enter = (next: View, nextSession = sessionId, nextLogical = logicalId, save = true) => {
    if (save) remember();
    setMenuOpen(false);
    setSessionId(nextSession); setLogicalId(nextLogical); setView(next);
    const current = snapshot.agents.find((item) => item.logicalId === nextLogical && item.sessionId === nextSession);
    if (current && nextSession) setVisited((items) => items.some((item) => item.logicalId === current.logicalId && item.sessionId === nextSession) ? items : [...items, { sessionId: nextSession, logicalId: current.logicalId }]);
    if (next === "agents") setTreeIndex(Math.max(0, rows.findIndex((item) => item.agent.logicalId === nextLogical)));
  };
  const openSession = (id: string) => {
    const task = snapshot.sessions.find((item) => item.id === id);
    const agent = snapshot.agents.find((item) => item.id === task?.rootAgentId);
    enter("conversation", id, agent?.logicalId);
  };
  // Newly created sessions may be returned before their snapshot arrives.
  useEffect(() => {
    if (!selected || !sessionId || view === "tasks" || view === "new") return;
    setVisited((items) => items.some((item) => item.logicalId === selected.logicalId && item.sessionId === sessionId) ? items : [...items, { sessionId, logicalId: selected.logicalId }]);
  }, [selected?.logicalId, sessionId, view]);
  const navigate = (next: View | "decisions") => {
    if (next === "decisions") { setDecisions("manual"); return; }
    if (next === "agents" && !session) { setNotice("Open a task first."); return; }
    enter(next);
  };
  const back = () => {
    const last = previous.current.pop();
    if (last) enter(last.view, last.sessionId, last.logicalId, false);
    else enter("tasks", sessionId, logicalId, false);
  };
  const runAction = (action: ViewAction) => {
    if (action.type === "back") back();
    else if (action.type === "find") { setQuery(action.query); setTaskIndex(0); if (view !== "tasks") enter("tasks"); }
    else if (action.type === "active") { setTaskFilter((value) => !value); setTaskIndex(0); if (view !== "tasks") enter("tasks"); }
    else if (action.type === "expand") updateThread({ expanded: !thread.expanded });
    else updateThread({ anchor: null, seenSequence: newestSequence });
  };
  // Enter on an empty composer opens the highlighted task or agent.
  const openHighlighted = () => {
    if (view === "tasks") { const task = tasks[Math.min(taskIndex, tasks.length - 1)]; if (task) openSession(task.id); }
    else if (view === "agents") { const item = rows[Math.min(treeIndex, rows.length - 1)]; if (item) enter("conversation", sessionId, item.agent.logicalId); }
  };
  const wideTree = view === "agents" && size.columns >= 110;
  const treeWidth = wideTree ? Math.min(36, Math.floor(size.columns / 3)) : 0;
  const width = Math.max(10, size.columns - 4 - treeWidth);
  const activityHeight = size.rows < 20 ? 2 : 4;
  const footerHeight = menuOpen ? Math.min(15, Math.max(6, size.rows - 12)) : 5;
  const bodyHeight = Math.max(3, size.rows - footerHeight - activityHeight - 4);
  const entries = useMemo(() => session && selected ? agentConversation(session, selected, agents, events, { includeTools: true, includePrompt: nextBefore === null }) : [], [session, selected, agents, events, nextBefore]);
  const lines = useMemo(() => transcriptLines(entries, width, thread.expanded), [entries, width, thread.expanded]);
  const visible = viewport(lines, bodyHeight - 2, thread.anchor);
  const newestSequence = events.at(-1)?.sequence ?? 0;
  const scroll = (amount: number) => {
    const start = Math.max(0, Math.min(Math.max(0, lines.length - (bodyHeight - 2)), visible.start + amount));
    if (amount < 0 && start === 0 && nextBefore !== null && !loading) void live.current?.loadOlder();
    const line = lines[start];
    updateThread({ anchor: amount > 0 && start >= lines.length - (bodyHeight - 2) ? null : line ? { id: line.id, offset: line.offset } : null, seenSequence: thread.anchor ? thread.seenSequence : newestSequence });
  };
  // The composer always owns typing; navigation uses only keys the text input ignores.
  useInput((input, key) => {
    if (dialog || menuOpen) return;
    if (key.escape) { back(); return; }
    if (key.ctrl && input === "o") { updateThread({ expanded: !thread.expanded }); return; }
    if (view === "tasks") {
      if (key.upArrow || key.downArrow) setTaskIndex((current) => Math.max(0, Math.min(tasks.length - 1, current + (key.downArrow ? 1 : -1))));
      return;
    }
    if (view === "agents") {
      const item = rows[Math.min(treeIndex, rows.length - 1)];
      if (key.upArrow || key.downArrow) setTreeIndex((current) => Math.max(0, Math.min(rows.length - 1, current + (key.downArrow ? 1 : -1))));
      if (item && key.rightArrow) setCollapsed((current) => { const next = new Set(current); next.delete(item.agent.logicalId); return next; });
      if (item && key.leftArrow) {
        if (!collapsed.has(item.agent.logicalId) && hierarchy.some((agent) => agent.parentId === item.agent.id)) setCollapsed((current) => new Set([...current, item.agent.logicalId]));
        else setTreeIndex(Math.max(0, rows.findIndex((row) => row.agent.id === item.agent.parentId)));
      }
      if (!wideTree) return;
    }
    if (key.pageUp) scroll(-(bodyHeight - 3));
    if (key.pageDown) scroll(bodyHeight - 3);
    if (view === "conversation" && key.upArrow) scroll(-1);
    if (view === "conversation" && key.downArrow) scroll(1);
  });
  // Ink 5 does not expose Home/End in useInput's Key shape. Read only those
  // standard terminal sequences; all ordinary editing remains with Ink.
  useEffect(() => {
    if ((view !== "conversation" && !wideTree) || dialog || menuOpen) return;
    const onKey = (data: Buffer | string) => {
      const key = String(data);
      if (["\u001b[F", "\u001bOF", "\u001b[4~", "\u001b[8~"].includes(key)) updateThread({ anchor: null, seenSequence: newestSequence });
      if (["\u001b[H", "\u001bOH", "\u001b[1~", "\u001b[7~"].includes(key)) {
        const line = lines[0]; if (line) updateThread({ anchor: { id: line.id, offset: line.offset } });
        if (nextBefore !== null && !loading) void live.current?.loadOlder();
      }
    };
    stdin.on("data", onKey); return () => { stdin.off("data", onKey); };
  }, [stdin, view, wideTree, dialog, menuOpen, threadKey, lines, newestSequence, nextBefore, loading]);
  const renderTranscript = () => <Box flexDirection="column" flexGrow={1} width={width} height={bodyHeight} overflow="hidden">
    <Text dimColor wrap="truncate-end">TRANSCRIPT · {loading ? "Loading history…" : nextBefore !== null ? "PgUp / Home loads older history" : "Beginning of conversation available"}</Text>
    {visible.lines.map((line, index) => <Text key={`${line.id}-${line.offset}-${index}`} wrap="truncate-end" color={line.color}>{line.text || " "}</Text>)}
    <Box flexGrow={1} />
    <Text color={thread.anchor ? "yellow" : "gray"} wrap="truncate-end">{thread.anchor ? `${visible.below} lines below${newestSequence > thread.seenSequence ? " · New output below" : ""} · End follows latest` : "Following latest"} · Ctrl+O {thread.expanded ? "folds" : "expands"} progress</Text>
  </Box>;
  const treeWindow = suggestionWindow(rows, treeIndex, Math.max(1, bodyHeight - 4));
  const highlightedAgent = rows[Math.min(treeIndex, rows.length - 1)]?.agent;
  const renderTree = () => <Box width={wideTree ? treeWidth : undefined} flexGrow={wideTree ? 0 : 1} flexDirection="column" height={bodyHeight} overflow="hidden">
    <Text color="cyan" bold>AGENTS · {hierarchy.length}</Text>
    {treeWindow.items.map(({ agent, depth }, index) => <Text key={agent.logicalId} color={treeWindow.start + index === treeIndex ? "cyan" : undefined} wrap="truncate-end">{treeWindow.start + index === treeIndex ? "›" : " "}{"  ".repeat(depth)}{hierarchy.some((item) => item.parentId === agent.id) ? collapsed.has(agent.logicalId) ? "▸" : "▾" : "·"} {clean(agent.role)} · {agent.id.slice(0, 6)} · {activityLabel(agent, activities[agent.id])}</Text>)}
    <Box flexGrow={1} /><Text dimColor wrap="truncate-end">{highlightedAgent?.task}</Text><Text dimColor wrap="truncate-end">{highlightedAgent?.routeSnapshot?.model ?? highlightedAgent?.route} · {highlightedAgent?.routeSnapshot?.reasoning ?? "default thinking"}</Text><Text dimColor wrap="truncate-end">{highlightedAgent ? `Enter opens ${clean(highlightedAgent.role)}` : ""}</Text>
  </Box>;
  const taskWindow = suggestionWindow(tasks, taskIndex, Math.max(1, Math.floor((bodyHeight - 3) / 2)));
  const composerItems = [{ key: "new", session: undefined, agent: undefined }, ...visited.flatMap((item) => {
    const task = snapshot.sessions.find((task) => task.id === item.sessionId);
    const agent = agentHierarchy(snapshot.agents.filter((agent) => agent.sessionId === item.sessionId)).find((agent) => agent.logicalId === item.logicalId);
    return task && agent ? [{ key: `${task.id}/${agent.logicalId}`, session: task, agent }] : [];
  })];
  const activeComposer = (view === "conversation" || view === "agents") && selected ? threadKey : "new";
  const hint = view === "tasks" ? "↑↓ select · Enter on empty opens · type to start a task · /find · /active · / commands"
    : view === "agents" ? "↑↓ select · ←→ branches · Enter on empty opens · Esc back · / commands"
    : view === "new" ? "Enter starts the task · Esc back · / commands"
    : "Enter send · ↑↓ PgUp/PgDn scroll · End live · Ctrl+O progress · Esc back · / commands";
  const onMenu = useCallback((open: boolean) => setMenuOpen(open), []);
  return <Box flexDirection="column" height={Math.max(12, size.rows - 1)} paddingX={1} overflow="hidden">
    <Text bold color="magenta" wrap="truncate-end">SADDLEPOINT · {view === "tasks" ? "Tasks" : view === "new" ? "New task" : `${clean(session?.title ?? "Loading task…")} → ${agentPath(selected, hierarchy).map((agent) => agent.role).join(" → ")}`}</Text>
    <Text color={allPending.length ? "yellow" : "gray"} wrap="truncate-end">{allPending.length ? `${allPending.length} pending decisions · ${allPending.slice(0, 2).map((approval) => snapshot.agents.find((agent) => agent.id === approval.agentId)?.role ?? "Agent").join(", ")} · /decisions to review` : `${snapshot.sessions.filter((task) => !terminal.has(task.status)).length} active tasks · ${connection}`}{notice ? ` · ${clean(notice)}` : ""}</Text>
    {output !== undefined && !decisions ? <CommandOutput text={output} close={() => setOutput(undefined)} height={size.rows - 4} /> : decisions ? <Decisions key="decisions" autoOpened={decisions === "automatic"} approvals={allPending} agents={snapshot.agents} sessions={snapshot.sessions} inspect={(id) => { const agent = snapshot.agents.find((item) => item.id === id); if (agent) { setDecisions(false); enter("conversation", agent.sessionId, agent.logicalId); } }} close={() => setDecisions(false)} height={size.rows - 4} reply={async (approval, message) => { await client.commandAgent(approval.agentId, { type: "steer", message, images: [] }); await refresh(); }} resolve={async (approval, approved, response, always) => {
      const result = await client.resolveApproval(approval.id, approved, approval.kind === "plan", response, always) as { id?: string } | null;
      await refresh(); if (approval.kind === "plan" && approved && result?.id) { setDecisions(false); openSession(result.id); }
    }} /> : view === "tasks" ? <Box height={bodyHeight} flexDirection="column" overflow="hidden">
        <Text bold>{taskFilter ? "ACTIVE TASKS" : "ALL TASKS"} · {tasks.length}</Text>
        <Text dimColor wrap="truncate-end">{query ? `Search: ${query} · /find clears · ` : "/find <text> searches · "}/active {taskFilter ? "shows all tasks" : "shows active only"}</Text>
        {taskWindow.items.map((task, index) => {
          const agent = snapshot.agents.find((item) => item.id === task.rootAgentId);
          const pending = allPending.filter((approval) => approval.sessionId === task.id).length;
          return <Box key={task.id} flexDirection="column"><Text color={taskWindow.start + index === taskIndex ? "cyan" : undefined} wrap="truncate-end">{taskWindow.start + index === taskIndex ? "›" : " "} {clean(task.title)}</Text><Text dimColor wrap="truncate-end">  {task.status}{pending ? ` · ${pending} decisions` : ""} · {agent?.taskList.find((item) => item.status === "in_progress")?.step ?? (agent ? activityLabel(agent, activities[agent.id]) : "Preparing")} · {task.workspace}</Text></Box>;
        })}
        {!tasks.length && <Text dimColor>No matching tasks. Type below to start one.</Text>}
      </Box> : view === "new" ? <Box height={bodyHeight} flexDirection="column"><Text bold>Start a task</Text><Text>Describe the outcome below. Model and access controls are beside the composer.</Text><Text dimColor wrap="truncate-end">Use /cwd to inspect or change the workspace · /settings for options</Text></Box>
        : view === "agents" ? <Box height={bodyHeight}>{renderTree()}{wideTree && renderTranscript()}</Box> : renderTranscript()}
    {!dialog && <Box height={activityHeight} overflow="hidden"><TurnActivity session={view === "tasks" || view === "new" ? undefined : session} agents={view === "tasks" || view === "new" ? [] : agents} activities={activities} connection={connection} submitting={false} /></Box>}
    {composerItems.map((item) => <Box key={item.key} display={activeComposer === item.key && !dialog ? "flex" : "none"} flexDirection="column">
      <Composer client={client} snapshot={snapshot} selectedSession={item.session} selectedAgent={item.agent} initialWorkspace={initialWorkspace} initialModels={initialModels} initialSkills={initialSkills} refresh={refresh} onSession={openSession} onNavigate={navigate} onAction={runAction} onEmptySubmit={openHighlighted} hint={hint} onMenu={onMenu} onOutput={setOutput} active={activeComposer === item.key && !dialog} height={footerHeight} />
    </Box>)}
  </Box>;
}
