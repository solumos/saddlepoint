import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AgentSchema,
  ApprovalSchema,
  ArtifactSchema,
  ContextRecordSchema,
  EvalRunSchema,
  EvalTrialSchema,
  HarnessEventSchema,
  PROTOCOL_VERSION,
  SessionSchema,
  ToolCallRecordSchema,
  type Agent,
  type Approval,
  type Artifact,
  type ContextRecord,
  type EvalRun,
  type EvalTrial,
  type EventKind,
  type HarnessEvent,
  type Session,
  type Snapshot,
  type ToolCallRecord,
} from "@saddlepoint/protocol";

interface JsonRow { id: string; json: string }
interface EventRow {
  sequence: number;
  id: string;
  session_id: string | null;
  agent_id: string | null;
  kind: string;
  payload: string;
  created_at: string;
  extensions: string | null;
  trace_id: string | null;
  span_id: string | null;
  parent_span_id: string | null;
}

export interface McpCacheDocument {
  value: string;
  stamp: number;
  expiresAt?: number;
  scope?: "public" | "private";
}

const SENSITIVE_KEY = /(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|cookie|set-cookie|secret)/i;

function redact(value: unknown, key = "", seen = new WeakSet<object>()): unknown {
  if (SENSITIVE_KEY.test(key)) return "[REDACTED]";
  if (typeof value === "string") return /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/i.test(value) ? "[REDACTED]" : value;
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redact(item, key, seen));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([childKey, item]) => [childKey, redact(item, childKey, seen)]));
}

export interface WorkflowStepRecord {
  status: "running" | "completed" | "failed";
  output?: unknown;
}

function migrateDomainJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(migrateDomainJson);
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const migratedKey = key === "runId"
      ? "sessionId"
      : key === "approvedPlanId"
        ? "approvedPlanSessionId"
        : key;
    result[migratedKey] = migrateDomainJson(item);
  }
  return result;
}

export class StateStore {
  readonly events = new EventEmitter();
  private readonly db: DatabaseSync;
  private transactionEvents?: HarnessEvent[];

  transaction<T>(action: () => T): T {
    if (this.transactionEvents) return action();
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionEvents = [];
    let result: T;
    let events: HarnessEvent[];
    try {
      result = action();
      events = this.transactionEvents;
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally { this.transactionEvents = undefined; }
    for (const event of events) this.events.emit("event", event);
    return result;
  }

  constructor(databasePath: string) {
    mkdirSync(path.dirname(databasePath), { recursive: true });
    this.db = new DatabaseSync(databasePath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private tableExists(name: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  }

  private columnExists(table: string, column: string): boolean {
    if (!this.tableExists(table)) return false;
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
    return columns.some((item) => item.name === column);
  }

  private migrate(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.tableExists("runs")) {
        if (this.tableExists("sessions")) {
          this.db.exec("INSERT OR IGNORE INTO sessions (id, status, updated_at, json) SELECT id, status, updated_at, json FROM runs; DROP TABLE runs;");
        } else {
          this.db.exec("ALTER TABLE runs RENAME TO sessions");
        }
      }

      for (const table of ["agents", "approvals", "artifacts", "events", "workflow_steps", "tool_calls"]) {
        if (this.columnExists(table, "run_id") && !this.columnExists(table, "session_id")) {
          this.db.exec(`ALTER TABLE ${table} RENAME COLUMN run_id TO session_id`);
        }
      }
      if (this.tableExists("events") && !this.columnExists("events", "trace_id")) this.db.exec("ALTER TABLE events ADD COLUMN trace_id TEXT");
      if (this.tableExists("events") && !this.columnExists("events", "span_id")) this.db.exec("ALTER TABLE events ADD COLUMN span_id TEXT");
      if (this.tableExists("events") && !this.columnExists("events", "parent_span_id")) this.db.exec("ALTER TABLE events ADD COLUMN parent_span_id TEXT");
      this.db.exec("DROP INDEX IF EXISTS agents_run_id; DROP INDEX IF EXISTS events_run_sequence;");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        parent_id TEXT,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agents_session_id ON agents(session_id);
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        session_id TEXT,
        agent_id TEXT,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        extensions TEXT,
        trace_id TEXT,
        span_id TEXT,
        parent_span_id TEXT
      );
      CREATE INDEX IF NOT EXISTS events_session_sequence ON events(session_id, sequence);
      CREATE TABLE IF NOT EXISTS workflow_steps (
        session_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        status TEXT NOT NULL,
        output TEXT,
        PRIMARY KEY (session_id, workflow_id, step_id)
      );
      CREATE TABLE IF NOT EXISTS eval_runs (
        id TEXT PRIMARY KEY,
        suite_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS eval_runs_updated_at ON eval_runs(updated_at DESC);
      CREATE TABLE IF NOT EXISTS eval_trials (
        id TEXT PRIMARY KEY,
        eval_run_id TEXT NOT NULL,
        session_id TEXT,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS eval_trials_run_id ON eval_trials(eval_run_id);
      CREATE INDEX IF NOT EXISTS eval_trials_session_id ON eval_trials(session_id);
      CREATE TABLE IF NOT EXISTS tool_calls (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        json TEXT NOT NULL,
        UNIQUE (agent_id, call_id)
      );
      CREATE INDEX IF NOT EXISTS tool_calls_session_id ON tool_calls(session_id);
      CREATE TABLE IF NOT EXISTS context_records (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        agent_id TEXT,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS context_records_session_id ON context_records(session_id, created_at);
      CREATE TABLE IF NOT EXISTS mcp_cache (
        cache_key TEXT PRIMARY KEY,
        method TEXT NOT NULL,
        stamp INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mcp_cache_method ON mcp_cache(method);
    `);

    this.migrateStoredDocuments();
  }

  private migrateStoredDocuments(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of ["sessions", "agents", "approvals", "artifacts"]) {
        const rows = this.db.prepare(`SELECT id, json FROM ${table}`).all() as unknown as JsonRow[];
        const update = this.db.prepare(`UPDATE ${table} SET json=? WHERE id=?`);
        for (const row of rows) {
          update.run(JSON.stringify(migrateDomainJson(JSON.parse(row.json))), row.id);
        }
      }

      const events = this.db.prepare("SELECT sequence, kind, payload FROM events").all() as unknown as Array<{ sequence: number; kind: string; payload: string }>;
      const updateEvent = this.db.prepare("UPDATE events SET kind=?, payload=? WHERE sequence=?");
      for (const event of events) {
        const payload = migrateDomainJson(JSON.parse(event.payload)) as Record<string, unknown>;
        if ("run" in payload && !("session" in payload)) {
          payload.session = payload.run;
          delete payload.run;
        }
        updateEvent.run(event.kind.replace(/^run\./, "session."), JSON.stringify(payload), event.sequence);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveSession(session: Session): void {
    const valid = SessionSchema.parse(session);
    this.db.prepare(`
      INSERT INTO sessions (id, status, updated_at, json) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, json=excluded.json
    `).run(valid.id, valid.status, valid.updatedAt, JSON.stringify(valid));
  }

  getSession(id: string): Session | undefined {
    const row = this.db.prepare("SELECT id, json FROM sessions WHERE id = ?").get(id) as JsonRow | undefined;
    return row ? SessionSchema.parse(JSON.parse(row.json)) : undefined;
  }

  listSessions(): Session[] {
    const rows = this.db.prepare("SELECT id, json FROM sessions ORDER BY updated_at DESC").all() as unknown as JsonRow[];
    return rows.map((row) => SessionSchema.parse(JSON.parse(row.json)));
  }

  deleteSession(sessionId: string): Artifact[] | undefined {
    if (!this.getSession(sessionId)) return undefined;
    const artifacts = this.listArtifacts(sessionId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const linkedTrials = this.listEvalTrials().filter((trial) => trial.sessionId === sessionId);
      for (const trial of linkedTrials) this.saveEvalTrial({ ...trial, sessionId: null, updatedAt: new Date().toISOString() });
      for (const table of ["workflow_steps", "tool_calls", "context_records", "events", "approvals", "artifacts", "agents"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE session_id=?`).run(sessionId);
      }
      this.db.prepare("DELETE FROM sessions WHERE id=?").run(sessionId);
      this.db.exec("COMMIT");
      return artifacts;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveAgent(agent: Agent): void {
    const valid = AgentSchema.parse(agent);
    this.db.prepare(`
      INSERT INTO agents (id, session_id, parent_id, status, updated_at, json) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, json=excluded.json
    `).run(valid.id, valid.sessionId, valid.parentId, valid.status, valid.updatedAt, JSON.stringify(valid));
  }

  getAgent(id: string): Agent | undefined {
    const row = this.db.prepare("SELECT id, json FROM agents WHERE id = ?").get(id) as JsonRow | undefined;
    return row ? AgentSchema.parse(JSON.parse(row.json)) : undefined;
  }

  listAgents(sessionId?: string): Agent[] {
    const rows = (sessionId
      ? this.db.prepare("SELECT id, json FROM agents WHERE session_id = ? ORDER BY updated_at").all(sessionId)
      : this.db.prepare("SELECT id, json FROM agents ORDER BY updated_at DESC").all()) as unknown as JsonRow[];
    return rows.map((row) => AgentSchema.parse(JSON.parse(row.json)));
  }

  saveApproval(approval: Approval): void {
    const valid = ApprovalSchema.parse(approval);
    this.db.prepare(`
      INSERT INTO approvals (id, session_id, status, json) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, json=excluded.json
    `).run(valid.id, valid.sessionId, valid.status, JSON.stringify(valid));
  }

  getApproval(id: string): Approval | undefined {
    const row = this.db.prepare("SELECT id, json FROM approvals WHERE id = ?").get(id) as JsonRow | undefined;
    return row ? ApprovalSchema.parse(JSON.parse(row.json)) : undefined;
  }

  listApprovals(sessionId?: string): Approval[] {
    const rows = (sessionId
      ? this.db.prepare("SELECT id, json FROM approvals WHERE session_id = ?").all(sessionId)
      : this.db.prepare("SELECT id, json FROM approvals").all()) as unknown as JsonRow[];
    return rows.map((row) => ApprovalSchema.parse(JSON.parse(row.json)));
  }

  saveArtifact(artifact: Artifact): void {
    const valid = ArtifactSchema.parse(artifact);
    this.db.prepare(`
      INSERT INTO artifacts (id, session_id, json) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET json=excluded.json
    `).run(valid.id, valid.sessionId, JSON.stringify(valid));
  }

  listArtifacts(sessionId?: string): Artifact[] {
    const rows = (sessionId
      ? this.db.prepare("SELECT id, json FROM artifacts WHERE session_id = ?").all(sessionId)
      : this.db.prepare("SELECT id, json FROM artifacts").all()) as unknown as JsonRow[];
    return rows.map((row) => ArtifactSchema.parse(JSON.parse(row.json)));
  }

  saveEvalRun(run: EvalRun): void {
    const valid = EvalRunSchema.parse(run);
    this.db.prepare(`
      INSERT INTO eval_runs (id, suite_id, status, updated_at, json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET suite_id=excluded.suite_id, status=excluded.status, updated_at=excluded.updated_at, json=excluded.json
    `).run(valid.id, valid.suiteId, valid.status, valid.updatedAt, JSON.stringify(valid));
  }

  createEvalRun(run: EvalRun, trials: EvalTrial[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.saveEvalRun(run);
      for (const trial of trials) this.saveEvalTrial(trial);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getEvalRun(id: string): EvalRun | undefined {
    const row = this.db.prepare("SELECT id, json FROM eval_runs WHERE id=?").get(id) as JsonRow | undefined;
    return row ? EvalRunSchema.parse(JSON.parse(row.json)) : undefined;
  }

  listEvalRuns(suiteId?: string): EvalRun[] {
    const rows = (suiteId
      ? this.db.prepare("SELECT id, json FROM eval_runs WHERE suite_id=? ORDER BY updated_at DESC").all(suiteId)
      : this.db.prepare("SELECT id, json FROM eval_runs ORDER BY updated_at DESC").all()) as unknown as JsonRow[];
    return rows.map((row) => EvalRunSchema.parse(JSON.parse(row.json)));
  }

  saveEvalTrial(trial: EvalTrial): void {
    const valid = EvalTrialSchema.parse(trial);
    this.db.prepare(`
      INSERT INTO eval_trials (id, eval_run_id, session_id, status, updated_at, json) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET eval_run_id=excluded.eval_run_id, session_id=excluded.session_id, status=excluded.status, updated_at=excluded.updated_at, json=excluded.json
    `).run(valid.id, valid.evalRunId, valid.sessionId, valid.status, valid.updatedAt, JSON.stringify(valid));
  }

  getEvalTrial(id: string): EvalTrial | undefined {
    const row = this.db.prepare("SELECT id, json FROM eval_trials WHERE id=?").get(id) as JsonRow | undefined;
    return row ? EvalTrialSchema.parse(JSON.parse(row.json)) : undefined;
  }

  listEvalTrials(evalRunId?: string): EvalTrial[] {
    const rows = (evalRunId
      ? this.db.prepare("SELECT id, json FROM eval_trials WHERE eval_run_id=? ORDER BY updated_at").all(evalRunId)
      : this.db.prepare("SELECT id, json FROM eval_trials ORDER BY updated_at DESC").all()) as unknown as JsonRow[];
    return rows.map((row) => EvalTrialSchema.parse(JSON.parse(row.json)));
  }

  saveToolCall(record: ToolCallRecord): void {
    const valid = ToolCallRecordSchema.parse(record);
    this.db.prepare(`
      INSERT INTO tool_calls (id, session_id, agent_id, call_id, status, updated_at, json) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, call_id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, json=excluded.json
    `).run(valid.id, valid.sessionId, valid.agentId, valid.callId, valid.status, valid.updatedAt, JSON.stringify(valid));
  }

  getToolCall(agentId: string, callId: string): ToolCallRecord | undefined {
    const row = this.db.prepare("SELECT id, json FROM tool_calls WHERE agent_id=? AND call_id=?").get(agentId, callId) as JsonRow | undefined;
    return row ? ToolCallRecordSchema.parse(JSON.parse(row.json)) : undefined;
  }

  listToolCalls(sessionId?: string): ToolCallRecord[] {
    const rows = (sessionId
      ? this.db.prepare("SELECT id, json FROM tool_calls WHERE session_id=? ORDER BY updated_at").all(sessionId)
      : this.db.prepare("SELECT id, json FROM tool_calls ORDER BY updated_at DESC").all()) as unknown as JsonRow[];
    return rows.map((row) => ToolCallRecordSchema.parse(JSON.parse(row.json)));
  }

  saveContextRecord(record: ContextRecord): void {
    const valid = ContextRecordSchema.parse(record);
    this.db.prepare(`
      INSERT INTO context_records (id, session_id, agent_id, kind, created_at, json) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, json=excluded.json
    `).run(valid.id, valid.sessionId, valid.agentId, valid.kind, valid.createdAt, JSON.stringify(valid));
  }

  listContextRecords(sessionId: string, kind?: ContextRecord["kind"]): ContextRecord[] {
    const rows = (kind
      ? this.db.prepare("SELECT id, json FROM context_records WHERE session_id=? AND kind=? ORDER BY created_at").all(sessionId, kind)
      : this.db.prepare("SELECT id, json FROM context_records WHERE session_id=? ORDER BY created_at").all(sessionId)) as unknown as JsonRow[];
    return rows.map((row) => ContextRecordSchema.parse(JSON.parse(row.json)));
  }

  getMcpCache(cacheKey: string): McpCacheDocument | undefined {
    const row = this.db.prepare("SELECT json FROM mcp_cache WHERE cache_key=?").get(cacheKey) as { json: string } | undefined;
    return row ? JSON.parse(row.json) as McpCacheDocument : undefined;
  }

  setMcpCache(cacheKey: string, method: string, entry: Omit<McpCacheDocument, "stamp">): number {
    const next = this.db.prepare("SELECT COALESCE(MAX(stamp), 0) + 1 AS stamp FROM mcp_cache").get() as { stamp: number };
    const document: McpCacheDocument = { ...entry, stamp: next.stamp };
    this.db.prepare(`
      INSERT INTO mcp_cache (cache_key, method, stamp, json) VALUES (?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET method=excluded.method, stamp=excluded.stamp, json=excluded.json
    `).run(cacheKey, method, document.stamp, JSON.stringify(document));
    return document.stamp;
  }

  deleteMcpCache(cacheKey: string): void { this.db.prepare("DELETE FROM mcp_cache WHERE cache_key=?").run(cacheKey); }
  countMcpCache(): number { return Number((this.db.prepare("SELECT COUNT(*) AS count FROM mcp_cache").get() as { count: number }).count); }
  evictMcpCache(method?: string): void {
    if (method) this.db.prepare("DELETE FROM mcp_cache WHERE method=?").run(method);
    else this.db.exec("DELETE FROM mcp_cache");
  }

  appendEvent(
    kind: EventKind,
    payload: Record<string, unknown>,
    sessionId: string | null = null,
    agentId: string | null = null,
    extensions?: Record<string, unknown>,
  ): HarnessEvent {
    const id = randomUUID();
    const safePayload = redact(payload) as Record<string, unknown>;
    const safeExtensions = extensions ? redact(extensions) as Record<string, unknown> : undefined;
    const traceId = typeof safeExtensions?.traceId === "string" ? safeExtensions.traceId : sessionId ?? id;
    const toolSpan = typeof safePayload.callId === "string" && agentId ? `tool:${agentId}:${safePayload.callId}` : undefined;
    const spanId = typeof safeExtensions?.spanId === "string" ? safeExtensions.spanId : toolSpan ?? agentId ?? sessionId ?? id;
    const parentSpanId = typeof safeExtensions?.parentSpanId === "string"
      ? safeExtensions.parentSpanId
      : toolSpan ? agentId : agentId ? sessionId : null;
    const base = { id, traceId, spanId, parentSpanId, sessionId, agentId, kind, payload: safePayload, createdAt: new Date().toISOString() };
    const result = this.db.prepare(`
      INSERT INTO events (id, session_id, agent_id, kind, payload, created_at, extensions, trace_id, span_id, parent_span_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(base.id, sessionId, agentId, kind, JSON.stringify(safePayload), base.createdAt, safeExtensions ? JSON.stringify(safeExtensions) : null, traceId, spanId, parentSpanId);
    const event = HarnessEventSchema.parse({ ...base, sequence: Number(result.lastInsertRowid), extensions: safeExtensions });
    if (this.transactionEvents) this.transactionEvents.push(event);
    else this.events.emit("event", event);
    return event;
  }

  eventsSince(sequence: number, sessionId?: string): HarnessEvent[] {
    const rows = (sessionId
      ? this.db.prepare("SELECT * FROM events WHERE sequence > ? AND session_id = ? ORDER BY sequence").all(sequence, sessionId)
      : this.db.prepare("SELECT * FROM events WHERE sequence > ? ORDER BY sequence").all(sequence)) as unknown as EventRow[];
    return rows.map((row) => this.eventFromRow(row));
  }

  eventPage(sessionId: string, before = Number.MAX_SAFE_INTEGER, limit = 300) {
    const size = Math.max(1, Math.min(500, limit));
    const rows = this.db.prepare("SELECT * FROM events WHERE session_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?").all(sessionId, before, size + 1) as unknown as EventRow[];
    const selected = rows.slice(0, size).reverse();
    return { events: selected.map((row) => this.eventFromRow(row)), nextBefore: rows.length > size ? selected[0]!.sequence : null };
  }

  private eventFromRow(row: EventRow): HarnessEvent {
    return HarnessEventSchema.parse({
      id: row.id,
      sequence: row.sequence,
      traceId: row.trace_id ?? row.session_id ?? row.id,
      spanId: row.span_id ?? row.agent_id ?? row.session_id ?? row.id,
      parentSpanId: row.parent_span_id ?? (row.agent_id ? row.session_id : null),
      sessionId: row.session_id,
      agentId: row.agent_id,
      kind: row.kind,
      payload: JSON.parse(row.payload),
      createdAt: row.created_at,
      extensions: row.extensions ? JSON.parse(row.extensions) : undefined,
    });
  }


  snapshot(): Snapshot {
    const last = this.db.prepare("SELECT COALESCE(MAX(sequence), 0) AS sequence FROM events").get() as { sequence: number };
    return {
      protocolVersion: PROTOCOL_VERSION,
      sessions: this.listSessions(),
      agents: this.listAgents(),
      approvals: this.listApprovals(),
      artifacts: this.listArtifacts(),
      lastSequence: last.sequence,
    };
  }

  getWorkflowStep(sessionId: string, workflowId: string, stepId: string): unknown | undefined {
    const record = this.getWorkflowStepRecord(sessionId, workflowId, stepId);
    return record?.status === "completed" ? record.output : undefined;
  }

  getWorkflowStepRecord(sessionId: string, workflowId: string, stepId: string): WorkflowStepRecord | undefined {
    const row = this.db.prepare(
      "SELECT status, output FROM workflow_steps WHERE session_id=? AND workflow_id=? AND step_id=?",
    ).get(sessionId, workflowId, stepId) as { status: WorkflowStepRecord["status"]; output: string | null } | undefined;
    return row ? { status: row.status, ...(row.output === null ? {} : { output: JSON.parse(row.output) }) } : undefined;
  }

  saveWorkflowStep(sessionId: string, workflowId: string, stepId: string, status: string, output?: unknown): void {
    this.db.prepare(`
      INSERT INTO workflow_steps (session_id, workflow_id, step_id, status, output) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id, workflow_id, step_id) DO UPDATE SET status=excluded.status, output=excluded.output
    `).run(sessionId, workflowId, stepId, status, output === undefined ? null : JSON.stringify(output));
  }

  close(): void {
    this.db.close();
  }
}
