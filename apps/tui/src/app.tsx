import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput, useStdout } from "ink";
import stringWidth from "string-width";
import { agentConversation, agentHierarchy, type HarnessClient } from "@saddlepoint/client";
import type { Agent, HarnessEvent, ModelRouteCatalog, SkillSummary, Snapshot } from "@saddlepoint/protocol";
import { buildActionLookup, nextActionMode, type ActionMode } from "./action-list.js";
import { ActiveAgentsBar, TurnActivity } from "./activity-view.js";
import type { ActivityMap } from "./activity.js";
import type { OverlayKind, ViewAction } from "./commands.js";
import { Composer } from "./composer.js";
import { CommandOutput, Decisions } from "./decisions.js";
import { watchSession, type ConnectionState } from "./live.js";
import { agentPath, buildTranscriptBlocks, clean, partitionConversation, type TranscriptBlock } from "./navigation.js";
import { AgentsOverlay, HelpOverlay, ResumeOverlay } from "./overlays.js";
import { SkillLibraryOverlay } from "./skill-library.js";
import { estimateBlockLines, LiveTurnView, TranscriptBlockView } from "./transcript.js";
import { WelcomeBanner } from "./welcome.js";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const ACTIVE_AGENT = new Set(["running", "queued", "waiting_tool"]);

type StaticItem =
  | { id: string; kind: "header"; title: string; breadcrumb: string; hasOlder: boolean }
  | { id: string; kind: "block"; block: TranscriptBlock };

export function App({ client, initial, initialWorkspace, initialModels, initialSkills, initialSessionId, initialRoute }: {
  client: HarnessClient;
  initial: Snapshot;
  initialWorkspace: string;
  initialModels: ModelRouteCatalog;
  initialSkills: SkillSummary[];
  initialSessionId?: string;
  initialRoute?: string;
}) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [size, setSize] = useState({ columns: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
  useEffect(() => {
    const resize = () => setSize({ columns: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
    stdout.on("resize", resize);
    return () => { stdout.off("resize", resize); };
  }, [stdout]);

  const initialSession = initialSessionId ? initial.sessions.find((item) => item.id === initialSessionId) : undefined;
  const initialRoot = initialSession ? initial.agents.find((item) => item.id === initialSession.rootAgentId) : undefined;

  const [snapshot, setSnapshot] = useState(initial);
  const [sessionId, setSessionId] = useState<string | undefined>(initialSession?.id);
  const [logicalId, setLogicalId] = useState<string | undefined>(initialRoot?.logicalId);
  const [visited, setVisited] = useState<Array<{ sessionId: string; logicalId: string }>>(
    initialSession && initialRoot ? [{ sessionId: initialSession.id, logicalId: initialRoot.logicalId }] : [],
  );
  const [activities, setActivities] = useState<ActivityMap>({});
  const [events, setEvents] = useState<HarnessEvent[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>();
  const [loading, setLoading] = useState(false);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [notice, setNotice] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [overlay, setOverlay] = useState<OverlayKind | null>(null);
  const [resumeQuery, setResumeQuery] = useState("");
  const [resumeActiveOnly, setResumeActiveOnly] = useState(false);
  const [decisions, setDecisions] = useState<false | "manual" | "automatic">(false);
  const [output, setOutput] = useState<string>();
  const [confirmExit, setConfirmExit] = useState(false);
  const [actionModeByThread, setActionModeByThread] = useState<Record<string, ActionMode>>({});
  const [staticEpoch, setStaticEpoch] = useState(0);

  const live = useRef<ReturnType<typeof watchSession>>();
  const historyCache = useRef(new Map<string, { events: HarnessEvent[]; nextBefore: number | null | undefined }>());
  const earliestSequence = useRef<number | undefined>();

  const acceptSnapshot = useCallback((next: Snapshot) => {
    setSnapshot((current) => next.lastSequence >= current.lastSequence ? next : current);
  }, []);
  const refresh = useCallback(async () => acceptSnapshot(await client.snapshot()), [client, acceptSnapshot]);

  useEffect(() => {
    const cached = sessionId ? historyCache.current.get(sessionId) : undefined;
    earliestSequence.current = cached?.events[0]?.sequence;
    setEvents(cached?.events ?? []);
    setNextBefore(cached?.nextBefore);
    setMenuOpen(false);
    const watcher = watchSession(client, sessionId, snapshot.lastSequence, {
      activity: setActivities,
      snapshot: acceptSnapshot,
      connection: setConnection,
      error: setNotice,
      history: (nextEvents, before, nextLoading) => {
        const firstSeq = nextEvents[0]?.sequence;
        if (firstSeq !== undefined && earliestSequence.current !== undefined && firstSeq < earliestSequence.current) {
          setStaticEpoch((epoch) => epoch + 1);
        }
        if (firstSeq !== undefined) earliestSequence.current = firstSeq;
        setEvents(nextEvents);
        setNextBefore(before);
        setLoading(nextLoading);
        if (sessionId) historyCache.current.set(sessionId, { events: nextEvents, nextBefore: before });
      },
    }, cached);
    live.current = watcher;
    return watcher;
  }, [client, sessionId, acceptSnapshot]);

  const session = snapshot.sessions.find((item) => item.id === sessionId);
  const agents = useMemo(() => snapshot.agents.filter((item) => item.sessionId === sessionId), [snapshot.agents, sessionId]);
  const hierarchy = useMemo(() => agentHierarchy(agents), [agents]);
  const root = agents.find((item) => item.id === session?.rootAgentId);
  const selected = hierarchy.find((item) => item.logicalId === logicalId) ?? root;
  const threadKey = selected && sessionId ? `${sessionId}/${selected.logicalId}` : "new";
  const actionMode: ActionMode = actionModeByThread[threadKey] ?? "compact";
  const expanded = actionMode === "expanded";

  const allPending = useMemo(() => snapshot.approvals.filter((item) => item.status === "pending"), [snapshot.approvals]);
  const notifiedDecisions = useRef(new Set<string>());
  useEffect(() => {
    if (!allPending.length) {
      setDecisions((current) => current === "automatic" ? false : current);
      return;
    }
    const fresh = allPending.filter((approval) => !notifiedDecisions.current.has(approval.id));
    if (!fresh.length) return;
    for (const approval of fresh) notifiedDecisions.current.add(approval.id);
    if (stdout.isTTY) stdout.write("\u0007");
    setDecisions((current) => current || "automatic");
  }, [allPending, stdout]);

  // Track visited logical threads so each retains its own Composer draft across switches.
  useEffect(() => {
    if (!selected || !sessionId) return;
    setVisited((items) => items.some((item) => item.logicalId === selected.logicalId && item.sessionId === sessionId)
      ? items
      : [...items, { sessionId, logicalId: selected.logicalId }]);
  }, [selected?.logicalId, sessionId]);

  const openThread = useCallback((nextSessionId?: string, nextLogicalId?: string) => {
    setOverlay(null);
    setMenuOpen(false);
    setNotice("");
    setSessionId(nextSessionId);
    setLogicalId(nextLogicalId);
    setStaticEpoch((epoch) => epoch + 1);
  }, []);

  const openSession = useCallback((id: string) => {
    const task = snapshot.sessions.find((item) => item.id === id);
    const rootAgent = snapshot.agents.find((item) => item.id === task?.rootAgentId);
    openThread(id, rootAgent?.logicalId);
  }, [snapshot.sessions, snapshot.agents, openThread]);

  const cycleActionMode = useCallback(() => {
    setActionModeByThread((current) => ({ ...current, [threadKey]: nextActionMode(current[threadKey] ?? "compact") }));
  }, [threadKey]);

  const setActionMode = useCallback((mode: ActionMode) => {
    setActionModeByThread((current) => ({ ...current, [threadKey]: mode }));
  }, [threadKey]);

  const handleOverlay = useCallback((target: OverlayKind | "decisions") => {
    if (target === "decisions") { setDecisions("manual"); return; }
    if (target === "agents" && !session) { setNotice("Open a session first (/resume) or start chatting below."); return; }
    setResumeQuery("");
    setResumeActiveOnly(false);
    setOverlay(target);
  }, [session]);

  const handleAction = useCallback((action: ViewAction) => {
    if (action.type === "clear") { openThread(undefined, undefined); return; }
    if (action.type === "expand") { setActionMode(actionMode === "expanded" ? "compact" : "expanded"); return; }
    if (action.type === "collapse") { setActionMode("collapsed"); return; }
    if (action.type === "history") {
      if (sessionId && nextBefore !== null && !loading) void live.current?.loadOlder();
      else setNotice("Already at the beginning of this session.");
      return;
    }
    if (action.type === "find") {
      setResumeQuery(action.query);
      setResumeActiveOnly(false);
      setOverlay("resume");
      return;
    }
    if (action.type === "active") {
      setResumeActiveOnly(true);
      setOverlay("resume");
      return;
    }
    if (action.type === "back") {
      if (overlay) { setOverlay(null); return; }
      if (selected && root && selected.logicalId !== root.logicalId && sessionId) {
        openThread(sessionId, root.logicalId);
      }
      return;
    }
    setNotice("");
  }, [openThread, setActionMode, actionMode, sessionId, nextBefore, loading, overlay, selected, root]);

  const modalActive = Boolean(confirmExit || decisions || output !== undefined || overlay);

  // Global Ctrl+C: first press asks to confirm exit, second Ctrl+C (or y/Enter) exits immediately; Esc/n cancels.
  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      if (confirmExit) { exit(); return; }
      setConfirmExit(true);
      return;
    }
    if (confirmExit) {
      if (key.return || input.toLowerCase() === "y") { exit(); return; }
      if (key.escape || input.toLowerCase() === "n") { setConfirmExit(false); return; }
      return;
    }
    if (modalActive || menuOpen) return;
    if (key.ctrl && input === "o") { cycleActionMode(); return; }
    if (key.escape && selected && root && selected.logicalId !== root.logicalId && sessionId) {
      openThread(sessionId, root.logicalId);
    }
  });

  const width = Math.max(20, size.columns - 2);
  const selectedBusy = Boolean(selected && ACTIVE_AGENT.has(selected.status));
  const hydrated = Boolean(session && selected && nextBefore !== undefined);
  const entries = useMemo(
    () => hydrated && session && selected
      ? agentConversation(session, selected, agents, events, { includeTools: true, includePrompt: nextBefore === null })
      : [],
    [hydrated, session, selected, agents, events, nextBefore],
  );
  const actionLookup = useMemo(() => buildActionLookup(events), [events]);
  const { committed, live: liveEntries } = useMemo(() => partitionConversation(entries, selectedBusy), [entries, selectedBusy]);
  const committedBlocks = useMemo(() => buildTranscriptBlocks(committed), [committed]);

  const activeTasksCount = useMemo(
    () => snapshot.sessions.filter((task) => task.origin.kind !== "evaluation" && !TERMINAL.has(task.status)).length,
    [snapshot.sessions],
  );
  const defaultModelEntry = initialModels.routes.find((entry) => entry.isDefault) ?? initialModels.routes[0];
  const welcomeModelLabel = initialRoute
    ? `Model: ${initialRoute}`
    : defaultModelEntry ? `${defaultModelEntry.displayName} (${defaultModelEntry.provider})` : "Configured routing";

  // Static items ONLY emit committed conversation turns once the session is hydrated,
  // preventing duplicate banners or out-of-order history prepends.
  const staticItems: StaticItem[] = useMemo(() => {
    if (!hydrated || !session || !selected) return [];
    const breadcrumb = agentPath(selected, hierarchy).map((agent) => clean(agent.role)).join(" → ");
    return [
      {
        id: `header-${threadKey}-${staticEpoch}`,
        kind: "header",
        title: clean(session.title),
        breadcrumb,
        hasOlder: nextBefore !== null,
      },
      ...committedBlocks.map((block) => ({ id: `${threadKey}-${staticEpoch}-${block.id}`, kind: "block" as const, block })),
    ];
  }, [hydrated, session, selected, hierarchy, threadKey, staticEpoch, nextBefore, committedBlocks]);

  // Estimate vertical lines already committed to <Static> so short conversations fill
  // the full terminal height with the composer anchored at the bottom, while long
  // conversations naturally scroll with zero extra blank space.
  const staticLines = useMemo(() => {
    if (!staticItems.length) return 0;
    return staticItems.reduce((sum, item) => {
      if (item.kind === "header") return sum + (item.hasOlder ? 3 : 2);
      return sum + estimateBlockLines(item.block, width, actionMode, actionLookup);
    }, 0);
  }, [staticItems, width, actionMode, actionLookup]);

  const dynamicMinHeight = Math.max(0, size.rows - 1 - staticLines);

  const composerItems = [
    { key: "new", session: undefined, agent: undefined },
    ...visited.flatMap((item) => {
      const task = snapshot.sessions.find((entry) => entry.id === item.sessionId);
      const agent = agentHierarchy(snapshot.agents.filter((entry) => entry.sessionId === item.sessionId)).find((entry) => entry.logicalId === item.logicalId);
      return task && agent ? [{ key: `${task.id}/${agent.logicalId}`, session: task, agent }] : [];
    }),
  ];
  const activeComposer = session && selected ? threadKey : "new";
  const onMenu = useCallback((open: boolean) => setMenuOpen(open), []);
  const dialogHeight = Math.min(20, Math.max(10, size.rows - 4));
  const hint = selected && root && selected.logicalId !== root.logicalId
    ? "Esc Root · Ctrl+O · /help"
    : "Shift+Tab · Ctrl+O · /help";

  return (
    <Box flexDirection="column" paddingX={1} width={size.columns}>
      {staticItems.length > 0 && (
        <Static key={`${threadKey}-${staticEpoch}`} items={staticItems}>
          {(item) => {
            if (item.kind === "header") {
              const label = `── ${item.title} · ${item.breadcrumb} `;
              const rule = "─".repeat(Math.max(2, width - stringWidth(label)));
              return (
                <Box key={item.id} flexDirection="column" width={width} marginBottom={1}>
                  <Text color="gray" wrap="truncate-end">
                    ── <Text bold color="magenta">{item.title}</Text> · <Text color="cyan">{item.breadcrumb}</Text> {rule}
                  </Text>
                  {item.hasOlder && (
                    <Text dimColor>↑ /history loads earlier messages</Text>
                  )}
                </Box>
              );
            }
            return <TranscriptBlockView key={item.id} block={item.block} width={width} mode={actionMode} actionLookup={actionLookup} />;
          }}
        </Static>
      )}

      {/* Dynamic region: fills remaining viewport height on short sessions / fresh chat */}
      <Box flexDirection="column" width={width} minHeight={dynamicMinHeight}>
        {!sessionId && (
          <WelcomeBanner
            workspace={initialWorkspace}
            modelLabel={welcomeModelLabel}
            activeTasks={activeTasksCount}
            pendingDecisions={allPending.length}
            width={width}
          />
        )}

        {sessionId && !hydrated && (
          <Text dimColor>{loading ? "Loading session history…" : "Opening session…"}</Text>
        )}

        {session && selected && liveEntries.length > 0 && (
          <LiveTurnView entries={liveEntries} width={width} mode={actionMode} actionLookup={actionLookup} hideSteps={selectedBusy} />
        )}

        {/* Push live controls + composer cleanly to the bottom of the screen */}
        <Box flexGrow={1} />

        {!modalActive && (
          <TurnActivity
            session={session}
            agents={session ? agents : []}
            activities={activities}
            connection={connection}
            submitting={false}
            mode={actionMode}
          />
        )}

        {!modalActive && session && (
          <ActiveAgentsBar
            hierarchy={hierarchy}
            selectedLogicalId={selected?.logicalId}
            activities={activities}
            pendingApprovals={allPending}
            expanded={expanded}
            connection={connection}
          />
        )}

        {/* Subtle status alert bar for pending decisions or background work when not viewing them */}
        {!modalActive && (allPending.length > 0 || notice || (!sessionId && activeTasksCount > 0)) && (
          <Text color={allPending.length > 0 ? "yellow" : "gray"} wrap="truncate-end">
            {allPending.length > 0
              ? `! ${allPending.length} pending ${allPending.length === 1 ? "decision" : "decisions"} (${allPending.slice(0, 2).map((approval) => snapshot.agents.find((agent) => agent.id === approval.agentId)?.role ?? "Agent").join(", ")}) · /decisions`
              : !sessionId && activeTasksCount > 0
                ? `● ${activeTasksCount} active ${activeTasksCount === 1 ? "task" : "tasks"} running · /resume to switch`
                : ""}
            {notice ? `${allPending.length > 0 || (!sessionId && activeTasksCount > 0) ? " · " : ""}${clean(notice)}` : ""}
          </Text>
        )}

        {/* Inline cards & lightweight overlays */}
        {confirmExit && (
          <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1} width="100%">
            <Text bold color="yellow">Exit Saddlepoint?</Text>
            <Text wrap="wrap">Press <Text bold color="cyan">Ctrl+C</Text> again (or <Text bold>y</Text> / <Text bold>Enter</Text>) to exit · <Text bold>Esc</Text> or <Text bold>n</Text> to stay</Text>
            <Text dimColor wrap="wrap">The background daemon and any running tasks will keep running.</Text>
          </Box>
        )}

        {!confirmExit && output !== undefined && !decisions && (
          <CommandOutput text={output} close={() => setOutput(undefined)} height={dialogHeight} />
        )}

        {!confirmExit && decisions && (
          <Decisions
            key="decisions"
            approvals={allPending}
            agents={snapshot.agents}
            sessions={snapshot.sessions}
            inspect={(id) => {
              const agent = snapshot.agents.find((item) => item.id === id);
              if (agent) { setDecisions(false); openThread(agent.sessionId, agent.logicalId); }
            }}
            close={() => setDecisions(false)}
            height={dialogHeight}
            reply={async (approval, message) => {
              await client.commandAgent(approval.agentId, { type: "steer", message, images: [] });
              await refresh();
            }}
            resolve={async (approval, approved, response, always) => {
              const result = await client.resolveApproval(approval.id, approved, approval.kind === "plan", response, always) as { id?: string } | null;
              await refresh();
              if (approval.kind === "plan" && approved && result?.id) { setDecisions(false); openSession(result.id); }
            }}
          />
        )}

        {!confirmExit && !decisions && output === undefined && overlay === "resume" && (
          <ResumeOverlay
            sessions={snapshot.sessions}
            agents={snapshot.agents}
            approvals={allPending}
            activities={activities}
            initialQuery={resumeQuery}
            initialActiveOnly={resumeActiveOnly}
            height={dialogHeight}
            onSelect={(id) => openSession(id)}
            onNew={() => openThread(undefined, undefined)}
            onClose={() => setOverlay(null)}
          />
        )}

        {!confirmExit && !decisions && output === undefined && overlay === "agents" && session && (
          <AgentsOverlay
            sessionTitle={session.title}
            hierarchy={hierarchy}
            selectedLogicalId={selected?.logicalId}
            activities={activities}
            approvals={allPending}
            height={dialogHeight}
            onSelect={(nextLogical) => openThread(session.id, nextLogical)}
            onClose={() => setOverlay(null)}
          />
        )}

        {!confirmExit && !decisions && output === undefined && overlay === "help" && (
          <HelpOverlay onClose={() => setOverlay(null)} />
        )}

        {!confirmExit && !decisions && output === undefined && overlay === "library" && (
          <SkillLibraryOverlay
            client={client}
            height={dialogHeight}
            onInspect={(text) => { setOverlay(null); setOutput(text); }}
            onClose={() => setOverlay(null)}
          />
        )}

        {/* Per-conversation Composers (kept mounted with display="none" so drafts survive switching) */}
        {composerItems.map((item) => (
          <Box key={item.key} display={activeComposer === item.key && !modalActive ? "flex" : "none"} flexDirection="column" width="100%">
            <Composer
              client={client}
              snapshot={snapshot}
              selectedSession={item.session}
              selectedAgent={item.agent}
              initialWorkspace={initialWorkspace}
              initialModels={initialModels}
              initialSkills={initialSkills}
              initialRoute={item.key === "new" ? initialRoute : undefined}
              refresh={refresh}
              onSession={openSession}
              onOverlay={handleOverlay}
              onAction={handleAction}
              hint={hint}
              onMenu={onMenu}
              onOutput={setOutput}
              active={activeComposer === item.key && !modalActive}
              maxMenuHeight={Math.max(10, size.rows - 8)}
            />
          </Box>
        ))}
      </Box>
    </Box>
  );
}
