import { z } from "zod";

export * from "./composer.js";

export const PROTOCOL_VERSION = 9 as const;

export const ProviderSchema = z.enum(["openai", "anthropic", "google", "openrouter", "mock"]);
export type Provider = z.infer<typeof ProviderSchema>;

// Runtime identifiers remain readable after an adapter is removed. Configuration and dispatch validate support.
export const RuntimeKindSchema = z.string().min(1);
export type RuntimeKind = z.infer<typeof RuntimeKindSchema>;

export const CapabilitySchema = z.enum([
  "text",
  "vision",
  "tools",
  "structured_output",
  "native_web",
]);
export type Capability = z.infer<typeof CapabilitySchema>;

export const BudgetSchema = z.object({
  maxTokens: z.number().int().positive().optional(),
  maxCostUsd: z.number().nonnegative().optional(),
  maxDurationMs: z.number().int().positive().optional(),
});
export type Budget = z.infer<typeof BudgetSchema>;

export const ApprovalModeSchema = z.enum(["strict", "contained", "unrestricted"]);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

export const SecretNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Secret grants must be environment variable names");

export const ReasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

export const ModelRouteSchema = z.object({
  provider: ProviderSchema,
  runtime: RuntimeKindSchema,
  model: z.string().min(1),
  auth: z.string().min(1).optional(),
  reasoning: ReasoningEffortSchema.optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  baseUrl: z.string().url().optional(),
  capabilities: z.array(CapabilitySchema).default(["text"]),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type ModelRoute = z.infer<typeof ModelRouteSchema>;

export const RoutingProfileSchema = z.object({
  defaultRoute: z.string().min(1),
  roles: z.record(z.string(), z.string()).default({}),
  allowedRoutes: z.array(z.string()).default([]),
  allowDiscoveredModels: z.boolean().default(true),
  automaticRouting: z.boolean().optional(),
  /** False keeps automatic routing on the reasoning levels of the configured routes. */
  automaticReasoning: z.boolean().optional(),
  fallbacks: z.record(z.string(), z.array(z.string())).default({}),
  maxConcurrency: z.number().int().positive().default(4),
  budget: BudgetSchema.default({}),
});
export type RoutingProfile = z.infer<typeof RoutingProfileSchema>;

export const PermissionEnvelopeSchema = z.object({
  tools: z.array(z.string()).default([]),
  readPaths: z.array(z.string()).default([]),
  writePaths: z.array(z.string()).default([]),
  networkHosts: z.array(z.string()).default([]),
  allowSecrets: z.array(SecretNameSchema).default([]),
  approvalMode: ApprovalModeSchema.default("strict"),
  /** Backward-compatible alias for persisted pre-approvalMode Sessions. */
  yolo: z.boolean().default(false),
});
export type PermissionEnvelope = z.infer<typeof PermissionEnvelopeSchema>;

export const TextContentSchema = z.object({ type: z.literal("text"), text: z.string() });
export const ImageContentSchema = z.object({
  type: z.literal("image"),
  mediaType: z.string(),
  data: z.string().optional(),
  artifactId: z.string().optional(),
  url: z.string().optional(),
  alt: z.string().optional(),
});
export const ArtifactContentSchema = z.object({
  type: z.literal("artifact"),
  artifactId: z.string(),
  title: z.string().optional(),
});
export const MessageContentSchema = z.discriminatedUnion("type", [
  TextContentSchema,
  ImageContentSchema,
  ArtifactContentSchema,
]);
export type MessageContent = z.infer<typeof MessageContentSchema>;

export const MessageSchema = z.object({
  id: z.string(),
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.array(MessageContentSchema),
  createdAt: z.string(),
  name: z.string().optional(),
  toolCallId: z.string().optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});
export type Message = z.infer<typeof MessageSchema>;

export const TaskProfileSchema = z.enum(["plan", "code", "research", "general"]);
export type TaskProfile = z.infer<typeof TaskProfileSchema>;

export const TaskProfileRequestSchema = z.enum(["auto", "plan", "code", "research", "general"]);
export type TaskProfileRequest = z.infer<typeof TaskProfileRequestSchema>;

export const ProfileResolutionSourceSchema = z.enum(["inferred", "explicit"]);
export type ProfileResolutionSource = z.infer<typeof ProfileResolutionSourceSchema>;

export const CapabilityModeSchema = z.enum(["default", "all", "custom"]);
export type CapabilityMode = z.infer<typeof CapabilityModeSchema>;

export const TaskContractSchema = z.object({
  objective: z.string().min(1),
  deliverables: z.array(z.string()).default([]),
  nonGoals: z.array(z.string()).default([]),
  verification: z.array(z.string()).default([]),
  completionCriteria: z.array(z.string()).default([]),
});
export type TaskContract = z.infer<typeof TaskContractSchema>;

export const OrchestrationPolicySchema = z.object({
  planning: z.enum(["auto", "always", "never"]).default("auto"),
  evaluation: z.enum(["auto", "always", "never"]).default("auto"),
  delegation: z.enum(["auto", "allowed", "disabled"]).default("auto"),
  maxDepth: z.number().int().min(0).max(16).default(3),
  maxChildrenPerAgent: z.number().int().min(0).max(64).default(4),
  maxAgentsPerSession: z.number().int().positive().max(256).default(32),
});
export type OrchestrationPolicy = z.infer<typeof OrchestrationPolicySchema>;

export const SessionStatusSchema = z.enum([
  "queued",
  "running",
  "waiting_approval",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const AgentStatusSchema = z.enum([
  "queued",
  "running",
  "waiting_tool",
  "waiting_approval",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const AgentTaskStatusSchema = z.enum(["pending", "in_progress", "completed", "skipped"]);
export type AgentTaskStatus = z.infer<typeof AgentTaskStatusSchema>;

export const AgentTaskItemSchema = z.object({
  id: z.string(),
  step: z.string().min(1).max(500),
  status: AgentTaskStatusSchema,
  note: z.string().max(2_000).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentTaskItem = z.infer<typeof AgentTaskItemSchema>;

export const UsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0),
});
export type Usage = z.infer<typeof UsageSchema>;

export const WorktreeStateSchema = z.object({
  isolated: z.boolean(),
  repository: z.string().optional(),
  branch: z.string().optional(),
  baseCommit: z.string().optional(),
  sourceWorkspace: z.string(),
  status: z.enum(["active", "merged", "conflict", "removed", "unavailable"]),
  targetWorkspace: z.string().optional(),
  mergedCommit: z.string().optional(),
  error: z.string().optional(),
});
export type WorktreeState = z.infer<typeof WorktreeStateSchema>;

export const SessionOriginSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user") }),
  z.object({ kind: z.literal("workflow"), workflowId: z.string().min(1) }),
  z.object({
    kind: z.literal("evaluation"),
    evalRunId: z.string().min(1),
    evalTrialId: z.string().min(1),
    suiteId: z.string().min(1),
    caseId: z.string().min(1),
  }),
]);
export type SessionOrigin = z.infer<typeof SessionOriginSchema>;

export const SessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  prompt: z.string(),
  profile: TaskProfileSchema,
  requestedProfile: TaskProfileRequestSchema.default("general"),
  profileSource: ProfileResolutionSourceSchema.default("explicit"),
  routingProfile: z.string(),
  routeOverrides: z.record(z.string(), z.string()).default({}),
  capabilityMode: CapabilityModeSchema.default("default"),
  /** Empty means automatic task-relevant tools; otherwise the persisted explicit allowlist. */
  selectedTools: z.array(z.string().min(1)).default([]),
  selectedSkills: z.array(z.string().min(1)).default([]),
  workspace: z.string(),
  status: SessionStatusSchema,
  rootAgentId: z.string().nullable(),
  approvedPlanSessionId: z.string().nullable(),
  workflowId: z.string().nullable().default(null),
  workflowArgs: z.unknown().nullable().default(null),
  origin: SessionOriginSchema.default({ kind: "user" }),
  contract: TaskContractSchema.nullable().default(null),
  orchestration: OrchestrationPolicySchema.default({
    planning: "auto",
    evaluation: "auto",
    delegation: "auto",
    maxDepth: 3,
    maxChildrenPerAgent: 4,
    maxAgentsPerSession: 32,
  }),
  permission: PermissionEnvelopeSchema,
  budget: BudgetSchema,
  usage: UsageSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Session = z.infer<typeof SessionSchema>;

export const RoutingDecisionSchema = z.object({
  requested: z.string().optional(),
  selected: z.string(),
  source: z.enum(["prompt", "spawn", "workflow", "skill", "role", "global", "fallback", "jev"]),
  fallbacksTried: z.array(z.string()).default([]),
  capabilities: z.array(CapabilitySchema),
  reasoning: ReasoningEffortSchema.optional(),
  adjudication: z.object({
    trigger: z.enum(["prompt", "followup", "spawn"]),
    inputId: z.string(),
    model: z.string(),
    policyVersion: z.string(),
    catalogHash: z.string(),
    stateHash: z.string(),
    outcome: z.enum(["selected", "fallback", "pinned"]),
    reason: z.string(),
    confidence: z.number().min(0).max(1).optional(),
    intelligence: z.number().min(0).max(3).optional(),
    probabilities: z.record(z.string(), z.number()).optional(),
    candidates: z.record(z.string(), z.object({ route: z.string(), reasoning: ReasoningEffortSchema.optional() })).optional(),
    durationMs: z.number().nonnegative(),
    usage: UsageSchema,
    truncated: z.boolean(),
  }).optional(),
});
export type RoutingDecision = z.infer<typeof RoutingDecisionSchema>;

export const AgentSchema = z.object({
  id: z.string(),
  logicalId: z.string(),
  attempt: z.number().int().positive(),
  sessionId: z.string(),
  parentId: z.string().nullable(),
  role: z.string(),
  task: z.string(),
  taskList: z.array(AgentTaskItemSchema).default([]),
  skills: z.array(z.string()).default([]),
  route: z.string(),
  routingSource: z.string(),
  routeSnapshot: ModelRouteSchema.optional(),
  routingDecision: RoutingDecisionSchema.optional(),
  routingPending: z.boolean().optional(),
  routingPinned: z.boolean().optional(),
  routingHint: z.string().optional(),
  routingTrigger: z.enum(["prompt", "followup", "spawn"]).optional(),
  pendingInputs: z.array(z.object({ message: MessageSchema, route: z.string().nullable().optional() })).optional(),
  activeInput: MessageSchema.optional(),
  // Usage before the current provider invocation; checkpoint usage is relative to it.
  turnUsageBase: UsageSchema.optional(),
  turnCompleted: z.boolean().optional(),
  status: AgentStatusSchema,
  workspace: z.string(),
  permission: PermissionEnvelopeSchema,
  budget: BudgetSchema,
  usage: UsageSchema,
  output: z.string().nullable(),
  error: z.string().nullable(),
  runtimeState: z.record(z.string(), z.unknown()).nullable().default(null),
  worktree: WorktreeStateSchema.nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Agent = z.infer<typeof AgentSchema>;

export const ArtifactSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  agentId: z.string().nullable(),
  kind: z.enum(["plan", "image", "file", "patch", "log", "result"]),
  title: z.string(),
  mediaType: z.string(),
  path: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string(),
  createdAt: z.string(),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const HarnessComponentVersionsSchema = z.object({
  protocol: z.string().min(1),
  engine: z.string().min(1),
  prompts: z.string().min(1),
  tools: z.string().min(1),
  context: z.string().min(1),
  permissions: z.string().min(1),
  routing: z.string().min(1),
  workflows: z.string().min(1),
  skills: z.string().min(1),
  evaluations: z.string().min(1),
  orchestration: z.string().min(1).default("legacy"),
  mcp: z.string().min(1).default("legacy"),
});
export type HarnessComponentVersions = z.infer<typeof HarnessComponentVersionsSchema>;

const EvalGraderBaseSchema = z.object({
  name: z.string().min(1).optional(),
  weight: z.number().positive().default(1),
});

export const EvalGraderTypeSchema = z.enum([
  "session_status",
  "output_contains",
  "output_regex",
  "file_exists",
  "file_contains",
  "command_exit",
]);
export type EvalGraderType = z.infer<typeof EvalGraderTypeSchema>;

export const EvalGraderSchema = z.discriminatedUnion("type", [
  EvalGraderBaseSchema.extend({
    type: z.literal("session_status"),
    expected: SessionStatusSchema.default("completed"),
  }),
  EvalGraderBaseSchema.extend({
    type: z.literal("output_contains"),
    text: z.string().min(1),
    caseSensitive: z.boolean().default(false),
  }),
  EvalGraderBaseSchema.extend({
    type: z.literal("output_regex"),
    pattern: z.string().min(1),
    flags: z.string().regex(/^[dgimsuvy]*$/).default(""),
  }),
  EvalGraderBaseSchema.extend({
    type: z.literal("file_exists"),
    path: z.string().min(1),
  }),
  EvalGraderBaseSchema.extend({
    type: z.literal("file_contains"),
    path: z.string().min(1),
    text: z.string().min(1),
    caseSensitive: z.boolean().default(false),
  }),
  EvalGraderBaseSchema.extend({
    type: z.literal("command_exit"),
    command: z.array(z.string().min(1)).min(1),
    expectedExitCode: z.number().int().default(0),
    timeoutMs: z.number().int().positive().max(600_000).default(120_000),
  }),
]);
export type EvalGrader = z.infer<typeof EvalGraderSchema>;

export const EvalCaseSchema = z.object({
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
  title: z.string().min(1).optional(),
  prompt: z.string().min(1),
  workspace: z.string().min(1).default("."),
  profile: TaskProfileSchema.default("general"),
  routingProfile: z.string().min(1).default("default"),
  routeOverrides: z.record(z.string(), z.string()).default({}),
  skills: z.array(z.string().min(1)).default([]),
  approvalMode: ApprovalModeSchema.default("contained"),
  timeoutMs: z.number().int().positive().max(3_600_000).default(600_000),
  graders: z.array(EvalGraderSchema).min(1),
});
export type EvalCase = z.infer<typeof EvalCaseSchema>;

export const EvalSuiteSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
  revision: z.string().min(1).default("1"),
  description: z.string().default(""),
  concurrency: z.number().int().positive().max(16).default(1),
  cases: z.array(EvalCaseSchema).min(1).max(500),
}).superRefine((suite, context) => {
  const ids = new Set<string>();
  for (const item of suite.cases) {
    if (ids.has(item.id)) context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate evaluation case id '${item.id}'` });
    ids.add(item.id);
  }
});
export type EvalSuite = z.infer<typeof EvalSuiteSchema>;

export const EvalGraderResultSchema = z.object({
  type: EvalGraderTypeSchema,
  name: z.string(),
  passed: z.boolean(),
  weight: z.number().positive(),
  detail: z.record(z.string(), z.unknown()).default({}),
  durationMs: z.number().int().nonnegative(),
});
export type EvalGraderResult = z.infer<typeof EvalGraderResultSchema>;

export const EvalTrialStatusSchema = z.enum(["queued", "running", "passed", "failed", "error", "cancelled"]);
export type EvalTrialStatus = z.infer<typeof EvalTrialStatusSchema>;

export const EvalTrialSchema = z.object({
  id: z.string(),
  evalRunId: z.string(),
  suiteId: z.string(),
  suiteRevision: z.string(),
  caseId: z.string(),
  sessionId: z.string().nullable(),
  status: EvalTrialStatusSchema,
  sourceWorkspace: z.string(),
  workspace: z.string(),
  graderResults: z.array(EvalGraderResultSchema).default([]),
  score: z.number().min(0).max(1).default(0),
  usage: UsageSchema,
  error: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type EvalTrial = z.infer<typeof EvalTrialSchema>;

export const EvalRunStatusSchema = z.enum(["queued", "running", "completed", "failed", "cancelled"]);
export type EvalRunStatus = z.infer<typeof EvalRunStatusSchema>;

export const EvalRunSchema = z.object({
  id: z.string(),
  suiteId: z.string(),
  suiteRevision: z.string(),
  suite: EvalSuiteSchema,
  suiteWorkspace: z.string(),
  status: EvalRunStatusSchema,
  selectedCaseIds: z.array(z.string()),
  routeOverrides: z.record(z.string(), z.string()).default({}),
  harness: HarnessComponentVersionsSchema,
  trialCount: z.number().int().nonnegative(),
  passedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  score: z.number().min(0).max(1),
  usage: UsageSchema,
  error: z.string().nullable().default(null),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type EvalRun = z.infer<typeof EvalRunSchema>;

export const ToolCallRecordSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  agentId: z.string(),
  callId: z.string(),
  name: z.string(),
  inputHash: z.string(),
  input: z.unknown(),
  status: z.enum(["pending", "executing", "committed", "failed"]),
  mutating: z.boolean(),
  idempotent: z.boolean(),
  externalSideEffect: z.boolean(),
  destructive: z.boolean(),
  result: z.unknown().nullable().default(null),
  error: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
});
export type ToolCallRecord = z.infer<typeof ToolCallRecordSchema>;

export const ContextRecordKindSchema = z.enum(["decision", "fact", "progress", "handoff"]);
export type ContextRecordKind = z.infer<typeof ContextRecordKindSchema>;

export const ContextRecordSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  agentId: z.string().nullable(),
  kind: ContextRecordKindSchema,
  title: z.string(),
  content: z.string(),
  data: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string(),
});
export type ContextRecord = z.infer<typeof ContextRecordSchema>;

export const ApprovalSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  agentId: z.string(),
  kind: z.enum(["tool", "plan", "merge", "authority", "input"]),
  title: z.string(),
  detail: z.record(z.string(), z.unknown()),
  status: z.enum(["pending", "approved", "denied"]),
  response: z.unknown().nullable().default(null),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type Approval = z.infer<typeof ApprovalSchema>;


export const EventKindSchema = z.enum([
  "session.created",
  "session.status",
  "session.completed",
  "session.failed",
  "agent.created",
  "agent.status",
  "agent.delta",
  "agent.activity",
  "agent.completed",
  "agent.failed",
  "agent.steered",
  "agent.checkpoint",
  "agent.tasks",
  "agent.route",
  "model.started",
  "model.completed",
  "model.failed",
  "tool.started",
  "tool.completed",
  "tool.failed",
  "approval.requested",
  "approval.resolved",
  "artifact.created",
  "usage.updated",
  "workflow.phase",
  "eval.started",
  "eval.trial",
  "eval.completed",
  "context.recorded",
  "skill.read",
  "system.notice",
]);
export type EventKind = z.infer<typeof EventKindSchema>;

export const HarnessEventSchema = z.object({
  id: z.string(),
  sequence: z.number().int().positive(),
  traceId: z.string(),
  spanId: z.string(),
  parentSpanId: z.string().nullable(),
  sessionId: z.string().nullable(),
  agentId: z.string().nullable(),
  kind: EventKindSchema,
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  extensions: z.record(z.string(), z.unknown()).optional(),
});
export type HarnessEvent = z.infer<typeof HarnessEventSchema>;

export const EventPageRequestSchema = z.object({
  sessionId: z.string().min(1),
  before: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(500).default(300),
});
export type EventPageRequest = z.input<typeof EventPageRequestSchema>;
export const EventPageSchema = z.object({
  events: z.array(HarnessEventSchema),
  nextBefore: z.number().int().positive().nullable(),
});
export type EventPage = z.infer<typeof EventPageSchema>;


export const ProviderNeutralContextSchema = z.object({
  session: z.object({
    id: z.string(),
    title: z.string(),
    objective: z.string(),
    profile: TaskProfileSchema,
    status: SessionStatusSchema,
    workspace: z.string(),
    usage: UsageSchema,
    contract: TaskContractSchema.nullable(),
    orchestration: OrchestrationPolicySchema,
  }),
  agents: z.array(z.object({
    id: z.string(),
    parentId: z.string().nullable(),
    role: z.string(),
    task: z.string(),
    taskList: z.array(AgentTaskItemSchema).default([]),
    route: z.string(),
    status: AgentStatusSchema,
    output: z.string().nullable(),
    error: z.string().nullable(),
  })),
  records: z.array(ContextRecordSchema),
  approvals: z.array(z.object({
    id: z.string(),
    agentId: z.string(),
    kind: z.string(),
    title: z.string(),
    status: z.string(),
  })),
  artifacts: z.array(ArtifactSchema),
  recentEvents: z.array(z.object({
    sequence: z.number().int().positive(),
    agentId: z.string().nullable(),
    kind: EventKindSchema,
    summary: z.string(),
    createdAt: z.string(),
  })),
  lastSequence: z.number().int().nonnegative(),
});
export type ProviderNeutralContext = z.infer<typeof ProviderNeutralContextSchema>;

export const SnapshotSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  sessions: z.array(SessionSchema),
  agents: z.array(AgentSchema),
  approvals: z.array(ApprovalSchema),
  artifacts: z.array(ArtifactSchema),
  lastSequence: z.number().int().nonnegative(),
});
export type Snapshot = z.infer<typeof SnapshotSchema>;

export const ProviderAccountSchema = z.object({
  id: z.string(),
  provider: ProviderSchema,
  runtime: RuntimeKindSchema,
  authenticated: z.boolean(),
  authMethod: z.string().nullable(),
  label: z.string(),
  detail: z.record(z.string(), z.unknown()).default({}),
  error: z.string().nullable().default(null),
});
export type ProviderAccount = z.infer<typeof ProviderAccountSchema>;

export const ModelCatalogEntrySchema = z.object({
  provider: ProviderSchema,
  runtime: RuntimeKindSchema,
  id: z.string(),
  displayName: z.string(),
  description: z.string().default(""),
  isDefault: z.boolean().default(false),
  hidden: z.boolean().default(false),
  reasoning: z.array(z.string()).default([]),
  inputModalities: z.array(z.string()).default(["text"]),
  detail: z.record(z.string(), z.unknown()).default({}),
});
export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntrySchema>;

export const ProviderSnapshotSchema = z.object({
  accounts: z.array(ProviderAccountSchema),
  models: z.array(ModelCatalogEntrySchema),
  checkedAt: z.string(),
});
export type ProviderSnapshot = z.infer<typeof ProviderSnapshotSchema>;

export const AvailableModelRouteSchema = z.object({
  route: z.string().min(1),
  templateRoute: z.string().min(1),
  source: z.enum(["configured", "discovered"]),
  provider: ProviderSchema,
  runtime: RuntimeKindSchema,
  model: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().default(""),
  isDefault: z.boolean().default(false),
  hidden: z.boolean().default(false),
  capabilities: z.array(CapabilitySchema).default(["text"]),
  reasoning: z.array(z.string()).default([]),
  routingMetadata: z.object({
    authenticated: z.boolean(),
    billing: z.enum(["subscription", "metered", "unknown"]),
    defaultReasoning: z.string().optional(),
    reasoningDescriptions: z.record(z.string(), z.string()).optional(),
    contextWindow: z.number().positive().optional(),
    inputCostPerMillion: z.number().nonnegative().optional(),
    outputCostPerMillion: z.number().nonnegative().optional(),
    capabilityEvidence: z.boolean(),
  }).optional(),
  inputModalities: z.array(z.string()).default(["text"]),
});
export type AvailableModelRoute = z.infer<typeof AvailableModelRouteSchema>;

export const ModelRouteCatalogSchema = z.object({
  routes: z.array(AvailableModelRouteSchema),
  checkedAt: z.string(),
});
export type ModelRouteCatalog = z.infer<typeof ModelRouteCatalogSchema>;

// Keep legacy source labels readable when connecting to an older daemon.
export const SkillSourceSchema = z.enum(["workspace", "shared", "claude", "codex", "cursor", "builtin"]);
export type SkillSource = z.infer<typeof SkillSourceSchema>;

export const SkillScopeSchema = z.enum(["workspace", "global"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

export const SkillSlugSchema = z.string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/, "Skill slug must use lowercase letters, numbers, and hyphens");
export type SkillSlug = z.infer<typeof SkillSlugSchema>;

export const SkillDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export type SkillDigest = z.infer<typeof SkillDigestSchema>;

export const SkillSummarySchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  path: z.string().min(1),
  source: SkillSourceSchema,
  scope: SkillScopeSchema.default("workspace"),
  editable: z.boolean(),
  digest: SkillDigestSchema,
  precedence: z.number().int().nonnegative(),
  active: z.boolean().default(true),
  slug: SkillSlugSchema.optional(),
  route: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  tools: z.array(z.string().min(1)).default([]),
  budget: BudgetSchema.default({}),
});
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

export const SkillIssueSchema = z.object({
  path: z.string().min(1),
  error: z.string().min(1),
  source: SkillSourceSchema.optional(),
  scope: SkillScopeSchema.optional(),
});
export type SkillIssue = z.infer<typeof SkillIssueSchema>;

export const SkillDocumentSchema = SkillSummarySchema.extend({
  content: z.string(),
});
export type SkillDocument = z.infer<typeof SkillDocumentSchema>;

export const SkillListRequestSchema = z.object({
  query: z.string().default(""),
  includeShadowed: z.boolean().default(true),
});
export type SkillListRequest = z.input<typeof SkillListRequestSchema>;

export const SkillReadInputSchema = z.object({
  path: z.string().min(1),
});
export type SkillReadInput = z.input<typeof SkillReadInputSchema>;

const SkillContentSchema = z.string().min(1).max(1_000_000);

export const SkillCreateInputSchema = z.object({
  slug: SkillSlugSchema,
  content: SkillContentSchema,
});
export type SkillCreateInput = z.input<typeof SkillCreateInputSchema>;

export const SkillUpdateInputSchema = z.object({
  slug: SkillSlugSchema,
  content: SkillContentSchema,
  expectedDigest: SkillDigestSchema,
});
export type SkillUpdateInput = z.input<typeof SkillUpdateInputSchema>;

export const SkillDuplicateInputSchema = z.object({
  sourcePath: z.string().min(1),
  slug: SkillSlugSchema,
  name: z.string().trim().min(1).optional(),
  expectedDigest: SkillDigestSchema.optional(),
});
export type SkillDuplicateInput = z.input<typeof SkillDuplicateInputSchema>;

export const SkillDeleteInputSchema = z.object({
  slug: SkillSlugSchema,
  expectedDigest: SkillDigestSchema,
});
export type SkillDeleteInput = z.input<typeof SkillDeleteInputSchema>;

export const SkillDeleteResultSchema = z.object({
  deleted: z.literal(true),
  path: z.string().min(1),
  digest: SkillDigestSchema,
});
export type SkillDeleteResult = z.infer<typeof SkillDeleteResultSchema>;

export const SkillValidateInputSchema = z.object({
  content: z.string().max(1_000_000),
  slug: SkillSlugSchema.default("draft"),
});
export type SkillValidateInput = z.input<typeof SkillValidateInputSchema>;

export const SkillValidationResultSchema = z.object({
  valid: z.boolean(),
  issues: z.array(SkillIssueSchema),
  skill: SkillSummarySchema.optional(),
});
export type SkillValidationResult = z.infer<typeof SkillValidationResultSchema>;

export const ToolSourceSchema = z.enum(["builtin", "mcp"]);
export type ToolSource = z.infer<typeof ToolSourceSchema>;

export const ToolRiskSchema = z.enum(["read", "workspace_write", "command", "external", "destructive"]);
export type ToolRisk = z.infer<typeof ToolRiskSchema>;

export const ToolSummarySchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  source: ToolSourceSchema,
  enabled: z.boolean(),
  risk: ToolRiskSchema,
  mutating: z.boolean(),
  idempotent: z.boolean(),
  externalSideEffect: z.boolean(),
  destructive: z.boolean(),
  inputSchema: z.record(z.string(), z.unknown()),
  mcpServer: z.string().min(1).optional(),
});
export type ToolSummary = z.infer<typeof ToolSummarySchema>;

export const McpCatalogStatusSchema = z.object({
  tools: z.number().int().nonnegative(),
  resources: z.number().int().nonnegative(),
  resourceTemplates: z.number().int().nonnegative(),
  prompts: z.number().int().nonnegative(),
});
export type McpCatalogStatus = z.infer<typeof McpCatalogStatusSchema>;

export const McpConnectionSummarySchema = z.object({
  server: z.string().min(1),
  transport: z.enum(["stdio", "streamable-http", "sse"]),
  enabled: z.boolean(),
  status: z.enum(["disabled", "connecting", "connected", "disconnected", "error"]),
  catalog: McpCatalogStatusSchema,
  attempts: z.number().int().nonnegative(),
  error: z.string().optional(),
  serverInfo: z.object({ name: z.string(), version: z.string() }).optional(),
  protocolEra: z.enum(["modern", "legacy"]).optional(),
});
export type McpConnectionSummary = z.infer<typeof McpConnectionSummarySchema>;

export const CapabilityCatalogRequestSchema = z.object({
  query: z.string().default(""),
  includeDisabled: z.boolean().default(true),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(500).default(200),
});
export type CapabilityCatalogRequest = z.input<typeof CapabilityCatalogRequestSchema>;

export const CapabilityCatalogSchema = z.object({
  skills: z.array(SkillSummarySchema),
  skillIssues: z.array(SkillIssueSchema),
  tools: z.array(ToolSummarySchema),
  mcpConnections: z.array(McpConnectionSummarySchema),
  totalTools: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  nextToolOffset: z.number().int().nonnegative().nullable(),
  generatedAt: z.string(),
});
export type CapabilityCatalog = z.infer<typeof CapabilityCatalogSchema>;

export const ImageAttachmentInputSchema = z.object({
  path: z.string().min(1),
  mediaType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
});
export type ImageAttachmentInput = z.infer<typeof ImageAttachmentInputSchema>;

export const CreateSessionInputSchema = z.object({
  prompt: z.string().min(1),
  title: z.string().optional(),
  profile: TaskProfileRequestSchema.default("auto"),
  routingProfile: z.string().default("default"),
  workspace: z.string().min(1),
  routeOverrides: z.record(z.string(), z.string()).default({}),
  skills: z.array(z.string().min(1)).default([]),
  capabilityMode: CapabilityModeSchema.default("default"),
  /** Empty selects the task-relevant automatic catalog; non-empty requests an explicit allowlist. */
  tools: z.array(z.string().min(1)).default([]),
  images: z.array(ImageAttachmentInputSchema).default([]),
  approvalMode: ApprovalModeSchema.default("contained"),
  allowSecrets: z.array(SecretNameSchema).default([]),
  yolo: z.boolean().default(false),
  origin: SessionOriginSchema.default({ kind: "user" }),
  contract: TaskContractSchema.optional(),
  orchestration: OrchestrationPolicySchema.partial().optional(),
});
export type CreateSessionInput = z.input<typeof CreateSessionInputSchema>;

export const DeleteSessionInputSchema = z.object({
  sessionId: z.string().min(1),
});
export type DeleteSessionInput = z.input<typeof DeleteSessionInputSchema>;

export const StartWorkflowInputSchema = z.object({
  workflowId: z.string().min(1),
  args: z.unknown().default({}),
  title: z.string().optional(),
  workspace: z.string().min(1),
  routingProfile: z.string().default("default"),
  routeOverrides: z.record(z.string(), z.string()).default({}),
  profile: TaskProfileSchema.default("general"),
  capabilityMode: CapabilityModeSchema.default("default"),
  skills: z.array(z.string().min(1)).default([]),
  tools: z.array(z.string().min(1)).default([]),
  approvalMode: ApprovalModeSchema.default("contained"),
  allowSecrets: z.array(SecretNameSchema).default([]),
  yolo: z.boolean().default(false),
});
export type StartWorkflowInput = z.input<typeof StartWorkflowInputSchema>;

export const StartEvalInputSchema = z.object({
  suiteId: z.string().min(1),
  caseIds: z.array(z.string().min(1)).default([]),
  routeOverrides: z.record(z.string(), z.string()).default({}),
});
export type StartEvalInput = z.input<typeof StartEvalInputSchema>;

export const TryToolInputSchema = z.object({
  tool: z.string().min(1),
  input: z.record(z.string(), z.unknown()).default({}),
  workspace: z.string().min(1),
  approvalMode: ApprovalModeSchema.default("strict"),
});
export type TryToolInput = z.input<typeof TryToolInputSchema>;

export const LocalMcpToolScaffoldInputSchema = z.object({
  slug: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  toolName: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,127}$/),
  description: z.string().min(1).max(500),
});
export type LocalMcpToolScaffoldInput = z.infer<typeof LocalMcpToolScaffoldInputSchema>;

export const LocalMcpToolScaffoldResultSchema = z.object({
  serverName: z.string().min(1),
  directory: z.string().min(1),
  entrypoint: z.string().min(1),
  config: z.object({
    transport: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()),
    env: z.record(z.string(), z.string()),
    cwd: z.string().min(1),
    enabled: z.literal(true),
    reconnect: z.literal(true),
  }),
});
export type LocalMcpToolScaffoldResult = z.infer<typeof LocalMcpToolScaffoldResultSchema>;

export const AgentCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pause") }),
  z.object({ type: z.literal("resume") }),
  z.object({ type: z.literal("cancel") }),
  z.object({
    type: z.literal("steer"),
    message: z.string().default(""),
    images: z.array(ImageAttachmentInputSchema).default([]),
    route: z.string().min(1).nullable().optional(),
    capabilityMode: CapabilityModeSchema.optional(),
    tools: z.array(z.string().min(1)).optional(),
    skills: z.array(z.string().min(1)).optional(),
    approvalMode: ApprovalModeSchema.optional(),
  }),
  z.object({ type: z.literal("retry") }),
  z.object({ type: z.literal("fork"), route: z.string().optional(), task: z.string().optional() }),
  z.object({ type: z.literal("reassign"), route: z.string(), task: z.string().optional() }),
  z.object({ type: z.literal("merge"), target: z.enum(["parent", "session"]).default("parent") }),
  z.object({ type: z.literal("cleanup_worktree") }),
]);
export type AgentCommand = z.infer<typeof AgentCommandSchema>;

export interface RpcRequest {
  id: string | number;
  method: string;
  params?: unknown;
}

export interface RpcResponse<T = unknown> {
  id: string | number;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export function textOf(message: Message): string {
  return message.content
    .filter((item): item is z.infer<typeof TextContentSchema> => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}
