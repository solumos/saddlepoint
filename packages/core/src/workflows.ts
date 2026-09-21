import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Budget } from "@saddlepoint/protocol";
import YAML from "yaml";
import { z } from "zod";
import type { StateStore } from "./store.js";

export interface WorkflowAgentOptions {
  role?: string;
  route?: string;
  skills?: string[];
  budget?: Budget;
  background?: boolean;
}

export interface WorkflowContext {
  readonly args: unknown;
  agent<T = string>(stepId: string, task: string, options?: WorkflowAgentOptions): Promise<T>;
  parallel<T>(stepId: string, tasks: Array<() => Promise<T>>): Promise<T[]>;
  pipeline<T>(stepId: string, items: T[], stages: Array<(item: T) => Promise<T>>): Promise<T[]>;
  phase(stepId: string, title: string): Promise<void>;
  approval(stepId: string, title: string, detail?: Record<string, unknown>): Promise<boolean>;
  remainingBudget(): Budget;
}

export interface WorkflowDefinition<T = unknown> {
  id: string;
  description?: string;
  run(context: WorkflowContext): Promise<T>;
}

export interface WorkflowHost {
  sessionId: string;
  spawn<T>(stepId: string, task: string, options?: WorkflowAgentOptions): Promise<T>;
  approve(stepId: string, title: string, detail: Record<string, unknown>): Promise<boolean>;
  phase(title: string): void;
  remainingBudget(): Budget;
}

const AgentOptionsSchema = z.object({
  role: z.string().optional(),
  route: z.string().optional(),
  skills: z.array(z.string()).default([]),
  budget: z.object({
    maxTokens: z.number().int().positive().optional(),
    maxCostUsd: z.number().nonnegative().optional(),
    maxDurationMs: z.number().int().positive().optional(),
  }).optional(),
  background: z.boolean().default(false),
});

const AgentStepSchema = z.object({
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
  type: z.literal("agent"),
  task: z.string().min(1),
}).merge(AgentOptionsSchema);

const WorkflowStepSchema = z.discriminatedUnion("type", [
  AgentStepSchema,
  z.object({ id: z.string(), type: z.literal("phase"), title: z.string().min(1) }),
  z.object({ id: z.string(), type: z.literal("approval"), title: z.string().min(1), detail: z.record(z.string(), z.unknown()).default({}) }),
  z.object({
    id: z.string(),
    type: z.literal("parallel"),
    agents: z.array(AgentStepSchema).min(1).max(32),
  }),
]);

export const WorkflowDocumentSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
  description: z.string().optional(),
  steps: z.array(WorkflowStepSchema).min(1).max(100),
  output: z.string().optional(),
}).superRefine((document, context) => {
  const ids = new Set<string>();
  for (const step of document.steps) {
    if (ids.has(step.id)) context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate workflow step id '${step.id}'` });
    ids.add(step.id);
    if (step.type === "parallel") {
      for (const agent of step.agents) {
        if (ids.has(agent.id)) context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate workflow step id '${agent.id}'` });
        ids.add(agent.id);
      }
    }
  }
});

export type WorkflowDocument = z.infer<typeof WorkflowDocumentSchema>;

export interface LoadedWorkflow {
  document: WorkflowDocument;
  path: string;
}

function valueAt(root: unknown, pathExpression: string): unknown {
  let value = root;
  for (const part of pathExpression.split(".").filter(Boolean)) {
    if (typeof value !== "object" || value === null || !(part in value)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function render(template: string, args: unknown, steps: Record<string, unknown>): string {
  return template.replace(/\{\{\s*(args|steps)(?:\.([a-zA-Z0-9_.-]+))?\s*\}\}/g, (_match, root: "args" | "steps", expression = "") => {
    const value = valueAt(root === "args" ? args : steps, expression);
    if (value === undefined) throw new Error(`Workflow template reference '${root}${expression ? `.${expression}` : ""}' is undefined`);
    return typeof value === "string" ? value : JSON.stringify(value);
  });
}

export class WorkflowRegistry {
  private readonly entries = new Map<string, LoadedWorkflow>();

  async load(workspace: string): Promise<void> {
    this.entries.clear();
    const roots = [path.join(workspace, ".saddlepoint", "workflows"), path.join(workspace, "workflows")];
    for (const root of roots) {
      try { await access(root); } catch { continue; }
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
        const file = path.join(root, entry.name);
        const document = WorkflowDocumentSchema.parse(YAML.parse(await readFile(file, "utf8")));
        if (this.entries.has(document.id)) throw new Error(`Duplicate workflow id '${document.id}' in '${file}'`);
        this.entries.set(document.id, { document, path: file });
      }
    }
  }

  list(): LoadedWorkflow[] { return [...this.entries.values()]; }
  get(id: string): LoadedWorkflow | undefined { return this.entries.get(id); }
}

export class WorkflowRunner {
  constructor(private readonly store: StateStore) {}

  async run<T>(definition: WorkflowDefinition<T>, args: unknown, host: WorkflowHost): Promise<T> {
    const seen = new Set<string>();
    const checkpoint = async <R>(stepId: string, operation: () => Promise<R>): Promise<R> => {
      if (seen.has(stepId)) throw new Error(`Duplicate workflow step id '${stepId}'`);
      seen.add(stepId);
      const existing = this.store.getWorkflowStepRecord(host.sessionId, definition.id, stepId);
      if (existing?.status === "completed") return existing.output as R;
      if (existing?.status !== "running") this.store.saveWorkflowStep(host.sessionId, definition.id, stepId, "running");
      try {
        const result = await operation();
        this.store.saveWorkflowStep(host.sessionId, definition.id, stepId, "completed", result);
        return result;
      } catch (error) {
        this.store.saveWorkflowStep(host.sessionId, definition.id, stepId, "failed", { error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    };

    const context: WorkflowContext = {
      args,
      agent: (stepId, task, options) => checkpoint(stepId, () => host.spawn(stepId, task, options)),
      parallel: (stepId, tasks) => checkpoint(stepId, () => Promise.all(tasks.map((task) => task()))),
      pipeline: (stepId, items, stages) => checkpoint(stepId, async () => {
        const output: typeof items = [];
        await Promise.all(items.map(async (item) => {
          let current = item;
          for (const stage of stages) current = await stage(current);
          output.push(current);
        }));
        return output;
      }),
      phase: (stepId, title) => checkpoint(stepId, async () => { host.phase(title); }),
      approval: (stepId, title, detail = {}) => checkpoint(stepId, () => host.approve(stepId, title, detail)),
      remainingBudget: host.remainingBudget,
    };
    return definition.run(context);
  }

  async runDocument(document: WorkflowDocument, args: unknown, host: WorkflowHost): Promise<unknown> {
    return this.run({
      id: document.id,
      description: document.description,
      run: async (context) => {
        const outputs: Record<string, unknown> = {};
        for (const step of document.steps) {
          if (step.type === "phase") {
            const title = render(step.title, args, outputs);
            await context.phase(step.id, title);
            outputs[step.id] = { phase: title };
          } else if (step.type === "approval") {
            outputs[step.id] = await context.approval(step.id, render(step.title, args, outputs), step.detail);
            if (outputs[step.id] !== true) throw new Error(`Workflow approval '${step.id}' was denied`);
          } else if (step.type === "agent") {
            outputs[step.id] = await context.agent(step.id, render(step.task, args, outputs), {
              role: step.role, route: step.route, skills: step.skills, budget: step.budget, background: step.background,
            });
          } else {
            outputs[step.id] = await context.parallel(step.id, step.agents.map((agent) => () => context.agent(
              agent.id,
              render(agent.task, args, outputs),
              { role: agent.role, route: agent.route, skills: agent.skills, budget: agent.budget, background: agent.background },
            )));
          }
        }
        return document.output ? render(document.output, args, outputs) : outputs;
      },
    }, args, host);
  }
}
