import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, cp, lstat, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  EvalSuiteSchema,
  StartEvalInputSchema,
  type Agent,
  type CreateSessionInput,
  type EvalCase,
  type EvalGrader,
  type EvalGraderResult,
  type EvalRun,
  type EvalSuite,
  type EvalTrial,
  type HarnessComponentVersions,
  type Session,
  type StartEvalInput,
  type Usage,
} from "@saddlepoint/protocol";
import YAML from "yaml";
import { agentProcessEnvironment } from "./executables.js";
import { isWithin } from "./permissions.js";
import type { StateStore } from "./store.js";

const execFileAsync = promisify(execFile);
const terminalSessionStatuses = new Set(["completed", "failed", "cancelled"]);
const terminalTrialStatuses = new Set(["passed", "failed", "error", "cancelled"]);

function now(): string { return new Date().toISOString(); }
function emptyUsage(): Usage { return { inputTokens: 0, outputTokens: 0, costUsd: 0 }; }
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function shortOutput(value: unknown, limit = 20_000): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…truncated`;
}

export function contentHash(value: unknown): string {
  const stable = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(stable);
    if (!item || typeof item !== "object") return item;
    return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, stable(child)]));
  };
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

export interface LoadedEvalSuite {
  document: EvalSuite;
  path: string;
  workspace: string;
  digest: string;
}

export class EvalRegistry {
  private readonly entries = new Map<string, LoadedEvalSuite>();

  async load(workspace: string): Promise<void> {
    this.entries.clear();
    const roots = [path.join(workspace, ".saddlepoint", "evals"), path.join(workspace, "evals")];
    for (const root of roots) {
      try { await access(root); } catch { continue; }
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
        const file = path.join(root, entry.name);
        const document = EvalSuiteSchema.parse(YAML.parse(await readFile(file, "utf8")));
        if (this.entries.has(document.id)) throw new Error(`Duplicate evaluation suite id '${document.id}' in '${file}'`);
        this.entries.set(document.id, { document, path: file, workspace: path.resolve(workspace), digest: contentHash(document) });
      }
    }
  }

  list(): LoadedEvalSuite[] { return [...this.entries.values()]; }
  get(id: string): LoadedEvalSuite | undefined { return this.entries.get(id); }
  digest(): string { return contentHash(this.list().map((entry) => ({ id: entry.document.id, digest: entry.digest }))); }
}

export interface EvalHost {
  createSession(input: CreateSessionInput): Promise<Session>;
  commandAgent(agentId: string, command: { type: "cancel" }): Promise<Agent | null>;
  componentVersions(): HarnessComponentVersions;
}

export class EvalRunner {
  private readonly active = new Map<string, Promise<void>>();

  constructor(
    private readonly store: StateStore,
    private readonly registry: EvalRegistry,
    private readonly stateDirectory: string,
    private readonly host: EvalHost,
  ) {}

  start(rawInput: StartEvalInput): EvalRun {
    const input = StartEvalInputSchema.parse(rawInput);
    const loaded = this.registry.get(input.suiteId);
    if (!loaded) throw new Error(`Unknown evaluation suite '${input.suiteId}'`);
    const selected = input.caseIds.length === 0
      ? loaded.document.cases
      : input.caseIds.map((id) => {
        const item = loaded.document.cases.find((candidate) => candidate.id === id);
        if (!item) throw new Error(`Unknown case '${id}' in evaluation suite '${input.suiteId}'`);
        return item;
      });
    if (new Set(selected.map((item) => item.id)).size !== selected.length) throw new Error("Evaluation case ids must be unique");

    const timestamp = now();
    const run: EvalRun = {
      id: randomUUID(),
      suiteId: loaded.document.id,
      suiteRevision: loaded.document.revision,
      suite: loaded.document,
      suiteWorkspace: loaded.workspace,
      status: "running",
      selectedCaseIds: selected.map((item) => item.id),
      routeOverrides: input.routeOverrides,
      harness: this.host.componentVersions(),
      trialCount: selected.length,
      passedCount: 0,
      failedCount: 0,
      errorCount: 0,
      score: 0,
      usage: emptyUsage(),
      error: null,
      createdAt: timestamp,
      startedAt: timestamp,
      completedAt: null,
      updatedAt: timestamp,
    };
    const trials: EvalTrial[] = selected.map((item) => {
      const id = randomUUID();
      const sourceWorkspace = this.sourceWorkspace(run, item);
      return {
        id,
        evalRunId: run.id,
        suiteId: run.suiteId,
        suiteRevision: run.suiteRevision,
        caseId: item.id,
        sessionId: null,
        status: "queued",
        sourceWorkspace,
        workspace: path.join(this.stateDirectory, "evaluations", run.id, id, "workspace"),
        graderResults: [],
        score: 0,
        usage: emptyUsage(),
        error: null,
        createdAt: timestamp,
        startedAt: null,
        completedAt: null,
        updatedAt: timestamp,
      };
    });
    this.store.createEvalRun(run, trials);
    this.store.appendEvent("eval.started", { evalRun: run });
    this.launch(run.id);
    return run;
  }

  recover(): void {
    for (const run of this.store.listEvalRuns().filter((item) => ["queued", "running"].includes(item.status))) this.launch(run.id);
  }

  cancel(runId: string): boolean {
    const run = this.store.getEvalRun(runId);
    if (!run || !["queued", "running"].includes(run.status)) return false;
    const timestamp = now();
    for (const trial of this.store.listEvalTrials(runId).filter((item) => !terminalTrialStatuses.has(item.status))) {
      if (trial.sessionId) {
        const session = this.store.getSession(trial.sessionId);
        if (session?.rootAgentId && !terminalSessionStatuses.has(session.status)) void this.host.commandAgent(session.rootAgentId, { type: "cancel" });
      }
      this.store.saveEvalTrial({ ...trial, status: "cancelled", error: "Evaluation cancelled", completedAt: timestamp, updatedAt: timestamp });
    }
    this.store.saveEvalRun({ ...run, status: "cancelled", completedAt: timestamp, updatedAt: timestamp });
    this.store.appendEvent("eval.completed", { evalRunId: runId, status: "cancelled" });
    return true;
  }

  private launch(runId: string): void {
    if (this.active.has(runId)) return;
    const execution = this.executeRun(runId)
      .catch((error) => this.failRun(runId, error))
      .finally(() => this.active.delete(runId));
    this.active.set(runId, execution);
  }

  private async executeRun(runId: string): Promise<void> {
    const run = this.store.getEvalRun(runId);
    if (!run || run.status === "cancelled") return;
    const trials = this.store.listEvalTrials(runId).filter((trial) => run.selectedCaseIds.includes(trial.caseId));
    const queue = trials.filter((trial) => !terminalTrialStatuses.has(trial.status));
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < queue.length) {
        const trial = queue[cursor++];
        if (trial) await this.executeTrial(run, trial);
      }
    };
    await Promise.all(Array.from({ length: Math.min(run.suite.concurrency, Math.max(1, queue.length)) }, () => worker()));
    const latest = this.store.getEvalRun(runId);
    if (!latest || latest.status === "cancelled") return;
    this.finishRun(latest);
  }

  private async executeTrial(run: EvalRun, initial: EvalTrial): Promise<void> {
    let trial = this.store.getEvalTrial(initial.id) ?? initial;
    if (terminalTrialStatuses.has(trial.status)) return;
    const item = run.suite.cases.find((candidate) => candidate.id === trial.caseId);
    if (!item) throw new Error(`Persisted evaluation case '${trial.caseId}' is missing from run snapshot`);
    const timestamp = trial.startedAt ?? now();
    trial = { ...trial, status: "running", startedAt: timestamp, updatedAt: now(), error: null };
    this.store.saveEvalTrial(trial);
    this.store.appendEvent("eval.trial", { evalRunId: run.id, trialId: trial.id, caseId: trial.caseId, status: "running" });

    try {
      let session = trial.sessionId ? this.store.getSession(trial.sessionId) : undefined;
      if (!session) {
        session = this.store.listSessions().find((candidate) => candidate.origin.kind === "evaluation" && candidate.origin.evalTrialId === trial.id);
      }
      if (!session) {
        await this.prepareWorkspace(trial);
        session = await this.host.createSession({
          prompt: item.prompt,
          title: `Eval · ${run.suiteId} · ${item.title ?? item.id}`,
          profile: item.profile,
          routingProfile: item.routingProfile,
          workspace: trial.workspace,
          routeOverrides: { ...item.routeOverrides, ...run.routeOverrides },
          skills: item.skills,
          images: [],
          approvalMode: item.approvalMode,
          allowSecrets: [],
          origin: { kind: "evaluation", evalRunId: run.id, evalTrialId: trial.id, suiteId: run.suiteId, caseId: item.id },
        });
      }
      trial = { ...trial, sessionId: session.id, updatedAt: now() };
      this.store.saveEvalTrial(trial);
      session = await this.waitForSession(session.id, item.timeoutMs, trial.startedAt ?? timestamp);
      if (this.store.getEvalTrial(trial.id)?.status === "cancelled") return;
      const agent = session.rootAgentId ? this.store.getAgent(session.rootAgentId) : undefined;
      const gradingWorkspace = agent?.workspace ?? trial.workspace;
      const graderResults: EvalGraderResult[] = [];
      for (const grader of item.graders) graderResults.push(await this.grade(grader, session, agent, gradingWorkspace));
      const totalWeight = graderResults.reduce((sum, result) => sum + result.weight, 0);
      const earnedWeight = graderResults.reduce((sum, result) => sum + (result.passed ? result.weight : 0), 0);
      const score = totalWeight === 0 ? 0 : earnedWeight / totalWeight;
      const completedAt = now();
      const completed: EvalTrial = {
        ...trial,
        workspace: gradingWorkspace,
        status: score === 1 ? "passed" : "failed",
        graderResults,
        score,
        usage: session.usage,
        completedAt,
        updatedAt: completedAt,
      };
      this.store.saveEvalTrial(completed);
      this.store.appendEvent("eval.trial", { evalRunId: run.id, trial: completed });
    } catch (error) {
      if (this.store.getEvalTrial(trial.id)?.status === "cancelled") return;
      const completedAt = now();
      const failed: EvalTrial = { ...trial, status: "error", error: errorMessage(error), completedAt, updatedAt: completedAt };
      this.store.saveEvalTrial(failed);
      this.store.appendEvent("eval.trial", { evalRunId: run.id, trial: failed });
    }
  }

  private sourceWorkspace(run: EvalRun, item: EvalCase): string {
    const source = path.resolve(run.suiteWorkspace, item.workspace);
    if (!isWithin(run.suiteWorkspace, source)) throw new Error(`Evaluation workspace is outside suite root: ${item.workspace}`);
    return source;
  }

  private async prepareWorkspace(trial: EvalTrial): Promise<void> {
    const sourceDetails = await stat(trial.sourceWorkspace);
    if (!sourceDetails.isDirectory()) throw new Error(`Evaluation workspace is not a directory: ${trial.sourceWorkspace}`);
    try {
      const existing = await stat(trial.workspace);
      if (existing.isDirectory()) return;
    } catch { /* prepare it below */ }
    const preparing = `${trial.workspace}.preparing-${randomUUID()}`;
    await mkdir(path.dirname(preparing), { recursive: true });
    const stateRoot = path.resolve(this.stateDirectory);
    const excludedState = isWithin(trial.sourceWorkspace, stateRoot) ? stateRoot : null;
    try {
      await cp(trial.sourceWorkspace, preparing, {
        recursive: true,
        errorOnExist: true,
        force: false,
        filter: async (source) => {
          const resolved = path.resolve(source);
          if (excludedState && (resolved === excludedState || isWithin(excludedState, resolved))) return false;
          return !(await lstat(source)).isSymbolicLink();
        },
      });
      await rm(path.join(preparing, ".git"), { recursive: true, force: true });
      const environment = agentProcessEnvironment([]);
      await execFileAsync("git", ["init", "--quiet"], { cwd: preparing, env: environment });
      await execFileAsync("git", ["add", "-A"], { cwd: preparing, env: environment, maxBuffer: 20 * 1024 * 1024 });
      await execFileAsync("git", ["-c", "user.name=Saddlepoint", "-c", "user.email=saddlepoint@localhost", "commit", "--quiet", "--allow-empty", "--no-verify", "-m", "Evaluation fixture"], { cwd: preparing, env: environment, maxBuffer: 20 * 1024 * 1024 });
      await mkdir(path.dirname(trial.workspace), { recursive: true });
      await rename(preparing, trial.workspace);
    } catch (error) {
      await rm(preparing, { recursive: true, force: true });
      throw error;
    }
  }

  private async waitForSession(sessionId: string, timeoutMs: number, startedAt: string): Promise<Session> {
    const current = this.store.getSession(sessionId);
    if (!current) throw new Error(`Evaluation session '${sessionId}' no longer exists`);
    if (terminalSessionStatuses.has(current.status)) return current;
    const elapsed = Date.now() - Date.parse(startedAt);
    const remaining = timeoutMs - Math.max(0, elapsed);
    if (remaining <= 0) return this.timeoutSession(current);
    return new Promise<Session>((resolve, reject) => {
      const finish = (session: Session): void => {
        clearTimeout(timer);
        this.store.events.off("event", onEvent);
        resolve(session);
      };
      const onEvent = (event: { sessionId: string | null }): void => {
        if (event.sessionId !== sessionId) return;
        const latest = this.store.getSession(sessionId);
        if (latest && terminalSessionStatuses.has(latest.status)) finish(latest);
      };
      const timer = setTimeout(() => {
        this.store.events.off("event", onEvent);
        const latest = this.store.getSession(sessionId);
        if (!latest) { reject(new Error(`Evaluation session '${sessionId}' no longer exists`)); return; }
        void this.timeoutSession(latest).then(resolve, reject);
      }, remaining);
      this.store.events.on("event", onEvent);
      const latest = this.store.getSession(sessionId);
      if (latest && terminalSessionStatuses.has(latest.status)) finish(latest);
    });
  }

  private async timeoutSession(session: Session): Promise<Session> {
    if (session.rootAgentId && !terminalSessionStatuses.has(session.status)) await this.host.commandAgent(session.rootAgentId, { type: "cancel" }).catch(() => null);
    throw new Error(`Evaluation session timed out`);
  }

  private async grade(grader: EvalGrader, session: Session, agent: Agent | undefined, workspace: string): Promise<EvalGraderResult> {
    const started = Date.now();
    const result = (name: string, passed: boolean, detail: Record<string, unknown>): EvalGraderResult => ({
      type: grader.type,
      name: grader.name ?? name,
      passed,
      weight: grader.weight,
      detail,
      durationMs: Date.now() - started,
    });
    try {
      switch (grader.type) {
        case "session_status":
          return result("Session status", session.status === grader.expected, { expected: grader.expected, actual: session.status });
        case "output_contains": {
          const output = agent?.output ?? "";
          const actual = grader.caseSensitive ? output : output.toLocaleLowerCase();
          const expected = grader.caseSensitive ? grader.text : grader.text.toLocaleLowerCase();
          return result("Output contains text", actual.includes(expected), { expected: grader.text, output: shortOutput(output) });
        }
        case "output_regex": {
          const output = agent?.output ?? "";
          const matched = new RegExp(grader.pattern, grader.flags).test(output);
          return result("Output matches pattern", matched, { pattern: grader.pattern, flags: grader.flags, output: shortOutput(output) });
        }
        case "file_exists": {
          const target = this.graderPath(workspace, grader.path);
          const exists = await stat(target).then(() => true, () => false);
          return result("File exists", exists, { path: grader.path });
        }
        case "file_contains": {
          const target = this.graderPath(workspace, grader.path);
          const content = await readFile(target, "utf8");
          const actual = grader.caseSensitive ? content : content.toLocaleLowerCase();
          const expected = grader.caseSensitive ? grader.text : grader.text.toLocaleLowerCase();
          return result("File contains text", actual.includes(expected), { path: grader.path, expected: grader.text });
        }
        case "command_exit": {
          let actualExitCode = 0;
          let stdout = "";
          let stderr = "";
          try {
            const executed = await execFileAsync(grader.command[0]!, grader.command.slice(1), {
              cwd: workspace,
              timeout: grader.timeoutMs,
              maxBuffer: 10 * 1024 * 1024,
              env: agentProcessEnvironment([]),
            });
            stdout = executed.stdout;
            stderr = executed.stderr;
          } catch (error) {
            const detail = error as { code?: number | string; stdout?: string; stderr?: string };
            actualExitCode = typeof detail.code === "number" ? detail.code : -1;
            stdout = detail.stdout ?? "";
            stderr = detail.stderr ?? errorMessage(error);
          }
          return result("Command exit code", actualExitCode === grader.expectedExitCode, {
            command: grader.command,
            expectedExitCode: grader.expectedExitCode,
            actualExitCode,
            stdout: shortOutput(stdout),
            stderr: shortOutput(stderr),
          });
        }
      }
    } catch (error) {
      return result(grader.name ?? grader.type, false, { error: errorMessage(error) });
    }
  }

  private graderPath(workspace: string, relativePath: string): string {
    const target = path.resolve(workspace, relativePath);
    if (!isWithin(workspace, target)) throw new Error(`Grader path is outside trial workspace: ${relativePath}`);
    return target;
  }

  private finishRun(run: EvalRun): void {
    const trials = this.store.listEvalTrials(run.id);
    const totalUsage = trials.reduce<Usage>((usage, trial) => ({
      inputTokens: usage.inputTokens + trial.usage.inputTokens,
      outputTokens: usage.outputTokens + trial.usage.outputTokens,
      costUsd: usage.costUsd + trial.usage.costUsd,
    }), emptyUsage());
    const completedAt = now();
    const completed: EvalRun = {
      ...run,
      status: "completed",
      passedCount: trials.filter((trial) => trial.status === "passed").length,
      failedCount: trials.filter((trial) => trial.status === "failed").length,
      errorCount: trials.filter((trial) => trial.status === "error").length,
      score: trials.length === 0 ? 0 : trials.reduce((sum, trial) => sum + trial.score, 0) / trials.length,
      usage: totalUsage,
      error: null,
      completedAt,
      updatedAt: completedAt,
    };
    this.store.saveEvalRun(completed);
    this.store.appendEvent("eval.completed", { evalRun: completed });
  }

  private failRun(runId: string, error: unknown): void {
    const run = this.store.getEvalRun(runId);
    if (!run || run.status === "cancelled") return;
    const completedAt = now();
    const failed = { ...run, status: "failed" as const, error: errorMessage(error), completedAt, updatedAt: completedAt };
    this.store.saveEvalRun(failed);
    this.store.appendEvent("eval.completed", { evalRun: failed, error: errorMessage(error) });
  }
}
