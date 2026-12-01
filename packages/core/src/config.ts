import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ModelRouteSchema,
  OrchestrationPolicySchema,
  RoutingProfileSchema,
  SkillSourceSchema,
  type ModelRoute,
  type RoutingProfile,
} from "@saddlepoint/protocol";
import YAML from "yaml";
import { z } from "zod";

const ToolConfigSchema = z.object({
  enabled: z.boolean().default(true),
  sandbox: z.enum(["required", "disabled"]).optional(),
}).passthrough();
export const McpStdioServerSchema = z.object({
  transport: z.literal("stdio").default("stdio"),
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  cwd: z.string().optional(),
  enabled: z.boolean().default(true),
  reconnect: z.boolean().default(true),
});
export const McpHttpServerSchema = z.object({
  transport: z.enum(["streamable-http", "sse"]),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).default({}),
  oauth: z.object({
    type: z.literal("client-credentials"),
    clientId: z.string().min(1),
    clientSecretEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
    scope: z.string().optional(),
    expectedIssuer: z.string().url().optional(),
  }).optional(),
  enabled: z.boolean().default(true),
  reconnect: z.boolean().default(true),
});
export const McpServerConfigSchema = z.union([McpStdioServerSchema, McpHttpServerSchema]);
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const AdjudicationConfigSchema = z.object({
  enabled: z.boolean().default(true),
  auth: z.string().min(1).default("typesafe-api"),
  model: z.string().min(1).default("jev-1.13.0"),
  timeoutMs: z.number().int().positive().max(30_000).default(3_000),
  confidenceThreshold: z.number().min(0).max(1).default(0.6),
  inputCostPerMillion: z.number().nonnegative().default(0.042),
});

export const SkillLibraryConfigSchema = z.object({
  disabled: z.array(z.string().min(1)).default([]),
  disabledSources: z.array(SkillSourceSchema).default([]),
  extraDirs: z.array(z.string().min(1)).default([]),
}).default({ disabled: [], disabledSources: [], extraDirs: [] });
export type SkillLibraryConfig = z.infer<typeof SkillLibraryConfigSchema>;

export const SaddlepointConfigSchema = z.object({
  version: z.literal(1).default(1),
  daemon: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().positive().default(47831),
  }).default({ host: "127.0.0.1", port: 47831 }),
  routes: z.record(z.string(), ModelRouteSchema),
  profiles: z.record(z.string(), RoutingProfileSchema),
  adjudication: AdjudicationConfigSchema.optional(),
  tools: z.record(z.string(), ToolConfigSchema).default({}),
  skills: SkillLibraryConfigSchema,
  orchestration: OrchestrationPolicySchema.default(OrchestrationPolicySchema.parse({})),
  mcpServers: z.record(z.string(), McpServerConfigSchema).default({}),
}).superRefine((config, context) => {
  const routeNames = new Set(Object.keys(config.routes));
  if (routeNames.size === 0) context.addIssue({ code: z.ZodIssueCode.custom, path: ["routes"], message: "At least one model route is required" });
  if (Object.keys(config.profiles).length === 0) context.addIssue({ code: z.ZodIssueCode.custom, path: ["profiles"], message: "At least one routing profile is required" });

  for (const [name, route] of Object.entries(config.routes)) {
    const valid = route.runtime === "codex" ? route.provider === "openai"
      : route.runtime === "claude" ? route.provider === "anthropic"
      : route.runtime === "gemini" ? route.provider === "google"
      : route.runtime === "mock" ? route.provider === "mock"
        : route.runtime === "api" && (route.provider === "openai" || route.provider === "anthropic"
          || route.provider === "google" || route.provider === "openrouter");
    if (!valid) context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["routes", name],
      message: `Provider '${route.provider}' cannot use runtime '${route.runtime}'`,
    });
  }

  for (const [name, profile] of Object.entries(config.profiles)) {
    const references = [
      ["defaultRoute", profile.defaultRoute] as const,
      ...Object.entries(profile.roles).map(([role, route]) => [`roles.${role}`, route] as const),
      ...profile.allowedRoutes.map((route, index) => [`allowedRoutes.${index}`, route] as const),
      ...Object.entries(profile.fallbacks).flatMap(([source, fallbacks]) => [
        [`fallbacks.${source}`, source] as const,
        ...fallbacks.map((route, index) => [`fallbacks.${source}.${index}`, route] as const),
      ]),
    ];
    for (const [field, route] of references) {
      if (!routeNames.has(route)) context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["profiles", name, ...field.split(".")],
        message: `Unknown model route '${route}'`,
      });
    }
    if (profile.allowedRoutes.length > 0 && !profile.allowedRoutes.includes(profile.defaultRoute)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["profiles", name, "defaultRoute"], message: "Default route is outside this profile's allowlist" });
    }
  }
});

export type SaddlepointConfig = z.infer<typeof SaddlepointConfigSchema>;

const astraBaseRoute: Omit<ModelRoute, "reasoning"> = {
  provider: "openai",
  runtime: "api",
  auth: "openai-api",
  model: "gpt-6-astra",
  capabilities: ["text", "vision", "tools", "structured_output"],
};

const astraRoutes: Record<string, ModelRoute> = Object.fromEntries(
  (["low", "medium", "high", "xhigh", "max"] as const).map((reasoning) => [
    `astra-${reasoning}`,
    { ...astraBaseRoute, reasoning },
  ]),
);

const defaultProfile: RoutingProfile = {
  defaultRoute: "astra-high",
  roles: {},
  allowedRoutes: Object.keys(astraRoutes),
  allowDiscoveredModels: true,
  fallbacks: {},
  maxConcurrency: 4,
  budget: {},
};

export const DEFAULT_CONFIG: SaddlepointConfig = {
  version: 1,
  daemon: { host: "127.0.0.1", port: 47831 },
  routes: astraRoutes,
  profiles: { default: defaultProfile },
  tools: {
    filesystem: { enabled: true },
    shell: { enabled: true, sandbox: "required" },
    git: { enabled: true },
    web: { enabled: true },
  },
  skills: { disabled: [], disabledSources: [], extraDirs: [] },
  orchestration: OrchestrationPolicySchema.parse({}),
  mcpServers: {},
};

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

export async function loadConfig(cwd = process.cwd(), explicit?: string): Promise<{ config: SaddlepointConfig; path: string | null }> {
  const candidates = [
    explicit,
    process.env.SADDLEPOINT_CONFIG,
    path.join(cwd, "saddlepoint.yaml"),
    path.join(cwd, ".saddlepoint", "config.yaml"),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    const absolute = path.resolve(candidate);
    if (await exists(absolute)) {
      const raw = YAML.parse(await readFile(absolute, "utf8"));
      return { config: SaddlepointConfigSchema.parse(raw), path: absolute };
    }
  }
  return { config: DEFAULT_CONFIG, path: null };
}

export async function saveConfig(configPath: string, rawConfig: unknown): Promise<SaddlepointConfig> {
  const config = SaddlepointConfigSchema.parse(rawConfig);
  const absolute = path.resolve(configPath);
  await mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(absolute), `.${path.basename(absolute)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, YAML.stringify(config), { mode: 0o600, flag: "wx" });
    await rename(temporary, absolute);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  return config;
}

export function resolveStateDirectory(cwd = process.cwd()): string {
  return path.resolve(process.env.SADDLEPOINT_HOME ?? path.join(cwd, ".saddlepoint"));
}
