import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HarnessClient } from "@saddlepoint/client";
import type { AvailableModelRoute, ModelRouteCatalog, Session, SkillSummary } from "@saddlepoint/protocol";

export type ConfigDocument = Record<string, any>;

/** Settings commands grouped by Accounts, Skills & tools, and Advanced. */
export const SETTINGS_COMMANDS = [
  { id: "accounts", description: "Show and connect ChatGPT, Claude, Gemini, OpenRouter and API keys.", group: "Accounts" },
  { id: "routing-models", description: "Enable providers, models and thinking levels for this routing profile.", group: "Accounts" },
  { id: "default-model", description: "Persist the default model for the routing profile.", group: "Accounts" },
  { id: "auto-routing", description: "Show or set automatic Jev routing (on|off).", group: "Accounts" },
  { id: "credential", description: "Store or remove an API key in macOS Keychain.", group: "Accounts" },
  { id: "skill", description: "Create, edit, duplicate, or delete a workspace skill.", group: "Capabilities" },
  { id: "try", description: "Try a tool with JSON input in a durable trial session.", group: "Capabilities" },
  { id: "mcp-add", description: "Add an MCP server by command or URL.", group: "Capabilities" },
  { id: "mcp-reconnect", description: "Reconnect an MCP server.", group: "Capabilities" },
  { id: "local-tool", description: "Scaffold and connect a local MCP tool.", group: "Capabilities" },
  { id: "config", description: "Edit the full configuration in $EDITOR.", group: "System" },
  { id: "eval-cancel", description: "Cancel an evaluation run.", group: "Evaluations" },
] as const;

export interface AccountConnection {
  readonly id: string;
  readonly name: string;
  readonly provider: "openai" | "anthropic" | "google" | "openrouter" | "typesafe";
  readonly runtime: "codex" | "claude" | "gemini" | "api";
  readonly description: string;
  readonly credential?: string;
}

export const ACCOUNT_CONNECTIONS: readonly AccountConnection[] = [
  { id: "chatgpt", name: "ChatGPT", provider: "openai", runtime: "codex", description: "ChatGPT subscription (Codex CLI)" },
  { id: "claude", name: "Claude", provider: "anthropic", runtime: "claude", description: "Claude subscription (Claude Code)" },
  { id: "gemini", name: "Gemini", provider: "google", runtime: "gemini", description: "Google account (Gemini CLI)" },
  { id: "openrouter", name: "OpenRouter", provider: "openrouter", runtime: "api", description: "OpenRouter OAuth login" },
  { id: "openai-api", name: "OpenAI API key", provider: "openai", runtime: "api", description: "OPENAI_API_KEY / Keychain", credential: "openai-api" },
  { id: "anthropic-api", name: "Anthropic API key", provider: "anthropic", runtime: "api", description: "ANTHROPIC_API_KEY / Keychain", credential: "anthropic-api" },
  { id: "google-api", name: "Gemini API key", provider: "google", runtime: "api", description: "GEMINI_API_KEY / Keychain", credential: "google-api" },
  { id: "openrouter-api", name: "OpenRouter API key", provider: "openrouter", runtime: "api", description: "OPENROUTER_API_KEY / Keychain", credential: "openrouter-api" },
  { id: "typesafe-api", name: "TypeSafe Jev API key", provider: "typesafe", runtime: "api", description: "TYPESAFE_API_KEY / Keychain (auto-routing)", credential: "typesafe-api" },
];

export const DEFAULT_API_AUTH_BY_PROVIDER: Record<string, string> = {
  openai: "openai-api",
  anthropic: "anthropic-api",
  google: "google-api",
  openrouter: "openrouter-api",
};

const SUBSCRIPTION_RUNTIMES = new Set(["codex", "claude", "gemini"]);

/** Subscription models first, keeping catalog order within each group. */
export function orderModelRoutes(routes: AvailableModelRoute[]): AvailableModelRoute[] {
  const rank = (route: AvailableModelRoute) => SUBSCRIPTION_RUNTIMES.has(route.runtime) ? 0 : 1;
  return routes.map((route, index) => ({ route, index })).sort((a, b) => rank(a.route) - rank(b.route) || a.index - b.index).map((item) => item.route);
}

export function modelDescription(route: AvailableModelRoute): string {
  return `${SUBSCRIPTION_RUNTIMES.has(route.runtime) ? "subscription · " : ""}${route.provider}/${route.runtime} · ${route.model}`;
}

/** Configured routes keep their name; a discovered model becomes a named config route (validation only accepts configured names). */
export function withDefaultRoute(config: ConfigDocument, profileName: string, entry: AvailableModelRoute): { config: ConfigDocument; routeName: string } {
  const profile = config.profiles?.[profileName];
  if (!profile) throw new Error(`Unknown routing profile '${profileName}'`);
  const routes = { ...(config.routes ?? {}) };
  // A configured template carries auth, baseUrl and reasoning, exactly what the discovered route inherits.
  const template = routes[entry.templateRoute];
  const base = template ? entry.templateRoute : entry.runtime;
  const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const model = slug(entry.model);
  const routeName = entry.source === "configured" ? entry.route : model.startsWith(`${slug(base)}-`) ? model : `${slug(base)}-${model}`;
  const defaultAuth = entry.runtime === "api" ? DEFAULT_API_AUTH_BY_PROVIDER[entry.provider] : undefined;
  if (!routes[routeName]) routes[routeName] = template
    ? { ...template, model: entry.model, capabilities: entry.capabilities }
    : { provider: entry.provider, runtime: entry.runtime, model: entry.model, capabilities: entry.capabilities, ...(defaultAuth ? { auth: defaultAuth } : {}) };
  const allowedRoutes: string[] = profile.allowedRoutes ?? [];
  const nextProfile = { ...profile, defaultRoute: routeName, allowedRoutes: allowedRoutes.length && !allowedRoutes.includes(routeName) ? [...allowedRoutes, routeName] : allowedRoutes };
  return { config: { ...config, routes, profiles: { ...config.profiles, [profileName]: nextProfile } }, routeName };
}

export function withAutomaticRouting(config: ConfigDocument, enabled: boolean): ConfigDocument {
  return { ...config, adjudication: { ...(config.adjudication ?? {}), enabled } };
}

/** `<command> [args…]` for stdio, or `<url> [sse]` for remote servers. */
export function mcpServerFromArgs(args: string[]): Record<string, unknown> {
  const [target, ...rest] = args;
  if (!target) throw new Error("Usage: /mcp-add <name> <command> [args…] | <name> <url> [sse]");
  if (/^https?:\/\//.test(target)) return { transport: rest[0] === "sse" ? "sse" : "streamable-http", url: new URL(target).toString(), headers: {}, enabled: true, reconnect: true };
  return { transport: "stdio", command: target, args: rest, env: {}, enabled: true, reconnect: true };
}

/** Suspends the terminal UI while $VISUAL/$EDITOR edits text; returns null when unchanged. */
export async function editInEditor(text: string, filename: string): Promise<string | null> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-"));
  const file = path.join(directory, filename);
  try {
    await writeFile(file, text, { mode: 0o600 });
    const editor = process.env.VISUAL || process.env.EDITOR || "vi";
    const wasRaw = process.stdin.isTTY && process.stdin.isRaw;
    if (wasRaw) process.stdin.setRawMode(false);
    const result = spawnSync(editor, [file], { stdio: "inherit", shell: true });
    if (wasRaw) process.stdin.setRawMode(true);
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${editor} exited with status ${result.status}`);
    const edited = await readFile(file, "utf8");
    return edited === text ? null : edited;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

function findSkill(skills: SkillSummary[], name: string | undefined): SkillSummary {
  const needle = name?.replace(/^@/, "");
  const match = skills.find((skill) => skill.name === needle || skill.slug === needle);
  if (!match) throw new Error(`Skill '${needle ?? ""}' not found`);
  return match;
}

const skillSlug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export interface SettingsContext {
  client: HarnessClient;
  workspace: string;
  routingProfile: string;
  models: ModelRouteCatalog;
  openSession(id: string): void;
}

/** Runs a settings command; returns the status message, or undefined when the command is not a settings command. */
export async function runSettingsCommand(command: string, args: string[], context: SettingsContext): Promise<string | undefined> {
  const { client } = context;
  const loadConfig = async () => (await client.rpc<{ config: ConfigDocument; routing: { enabled: boolean; model: string; credentialConfigured: boolean } }>("config.get"));
  const saveConfig = (config: ConfigDocument) => client.rpc<{ path: string }>("config.update", { config });
  switch (command) {
    case "/default-model": {
      const requested = args.join(" ");
      const matches = context.models.routes.filter((entry) => entry.route === requested || entry.model === requested || entry.displayName.toLowerCase() === requested.toLowerCase());
      if (matches.length !== 1) throw new Error(matches.length === 0 ? `Model '${requested}' is not available; use /default-model to pick` : `Model '${requested}' matches multiple routes; use /models ${requested}`);
      const { config, routing } = await loadConfig();
      const next = withDefaultRoute(config, context.routingProfile, matches[0]!);
      const saved = await saveConfig(next.config);
      return `Default model for '${context.routingProfile}' is now ${matches[0]!.displayName} (${next.routeName}) · saved to ${saved.path}${routing.enabled ? " · Jev may still choose per task; /auto-routing off to always use it" : ""}`;
    }
    case "/auto-routing": {
      const { config, routing } = await loadConfig();
      if (!args[0]) return `Automatic routing is ${routing.enabled ? "on" : "off"} · Jev ${routing.credentialConfigured ? "connected" : "not connected (/credential typesafe-api)"} · ${routing.model}`;
      if (!["on", "off"].includes(args[0])) throw new Error("Usage: /auto-routing on|off");
      await saveConfig(withAutomaticRouting(config, args[0] === "on"));
      return `Automatic routing ${args[0] === "on" ? "enabled" : "disabled"}${args[0] === "off" ? "; new tasks use the profile default model" : ""}`;
    }
    case "/skill": {
      const [action, name, ...rest] = args;
      const skills = await client.skills();
      if (action === "new") {
        const slug = skillSlug(name ?? "");
        const description = rest.join(" ").trim();
        if (!slug || !description) throw new Error("Usage: /skill new <name> <description>");
        const template = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\nDescribe the repeatable process, constraints, and expected result.\n`;
        const content = await editInEditor(template, "SKILL.md");
        if (!content) return "Skill not created: instructions were not edited";
        const created = await client.createSkill({ slug, content });
        return `Created @${created.name} at ${created.path}`;
      }
      if (action === "edit") {
        const skill = findSkill(skills, name);
        if (!skill.editable || !skill.slug) throw new Error(`@${skill.name} is read-only; /skill duplicate ${skill.name} <slug> to customize it`);
        const document = await client.readSkill({ path: skill.path });
        const content = await editInEditor(document.content, "SKILL.md");
        if (!content) return `@${skill.name} unchanged`;
        const validation = await client.validateSkill({ slug: skill.slug, content });
        if (!validation.valid) throw new Error(validation.issues.map((issue) => issue.error).join("; "));
        const saved = await client.updateSkill({ slug: skill.slug, content, expectedDigest: document.digest });
        return `Saved @${saved.name} and reloaded skills`;
      }
      if (action === "duplicate") {
        const skill = findSkill(skills, name);
        const slug = skillSlug(rest[0] ?? `${skill.slug ?? skill.name}-copy`);
        const created = await client.duplicateSkill({ sourcePath: skill.path, slug, expectedDigest: skill.digest });
        return `Created @${created.name} as ${slug}`;
      }
      if (action === "delete") {
        const skill = findSkill(skills, name);
        if (!skill.editable || !skill.slug) throw new Error(`@${skill.name} is read-only`);
        if (rest[0] !== "confirm") throw new Error(`Run /skill delete ${skill.name} confirm to delete @${skill.name}`);
        await client.deleteSkill({ slug: skill.slug, expectedDigest: skill.digest });
        return `Deleted @${skill.name}`;
      }
      throw new Error("Usage: /skill new <name> <description> | edit <name> | duplicate <name> [slug] | delete <name> confirm");
    }
    case "/try": {
      const [tool, ...rest] = args;
      if (!tool) throw new Error("Usage: /try <tool> [json-input]");
      const input = rest.length ? JSON.parse(rest.join(" ")) : {};
      const session: Session = await client.tryTool({ tool, input, workspace: context.workspace });
      context.openSession(session.id);
      return `Trying ${tool} in session ${session.id.slice(0, 8)}`;
    }
    case "/mcp-add": {
      const [name, ...rest] = args;
      if (!name || !/^[a-zA-Z][a-zA-Z0-9_-]{1,63}$/.test(name)) throw new Error("Server names must be 2–64 letters, numbers, hyphens, or underscores");
      const server = mcpServerFromArgs(rest);
      const { config } = await loadConfig();
      if (config.mcpServers?.[name]) throw new Error(`An MCP server named '${name}' already exists`);
      await saveConfig({ ...config, mcpServers: { ...(config.mcpServers ?? {}), [name]: server } });
      return `Added MCP server '${name}'; add headers or env with /config`;
    }
    case "/mcp-reconnect": {
      if (!args[0]) throw new Error("Usage: /mcp-reconnect <server>");
      await client.reconnectMcp(args[0]);
      return `${args[0]} reconnected`;
    }
    case "/local-tool": {
      const [slug, toolName, ...rest] = args;
      if (!slug || !toolName || !rest.length) throw new Error("Usage: /local-tool <slug> <tool-name> <description>");
      const scaffold = await client.scaffoldLocalTool({ slug, toolName, description: rest.join(" ") });
      return `Created ${scaffold.entrypoint} and connected '${scaffold.serverName}'`;
    }
    case "/config": {
      const { config } = await loadConfig();
      const edited = await editInEditor(`${JSON.stringify(config, null, 2)}\n`, "saddlepoint.json");
      if (!edited) return "Configuration unchanged";
      const saved = await saveConfig(JSON.parse(edited));
      return `Configuration saved to ${saved.path} and reloaded`;
    }
    case "/eval-cancel": {
      const prefix = args[0];
      if (!prefix) throw new Error("Usage: /eval-cancel <run-id>");
      const matches = (await client.evalRuns()).filter((run) => run.id.startsWith(prefix));
      if (matches.length !== 1) throw new Error(matches.length === 0 ? "Evaluation run not found" : "Evaluation run id prefix is ambiguous");
      const result = await client.rpc<{ cancelled: boolean }>("eval.cancel", { evalRunId: matches[0]!.id });
      return result.cancelled ? `Cancelled ${matches[0]!.id.slice(0, 8)}` : `${matches[0]!.id.slice(0, 8)} was not running`;
    }
    default: return undefined;
  }
}
