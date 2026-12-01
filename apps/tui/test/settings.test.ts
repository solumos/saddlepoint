import assert from "node:assert/strict";
import test from "node:test";
import type { HarnessClient } from "@saddlepoint/client";
import type { AvailableModelRoute, ModelRouteCatalog } from "@saddlepoint/protocol";
import { executeComposerInput } from "../src/command-router.js";
import { createInitialDraft } from "../src/draft.js";
import { tuiCommandMatches } from "../src/commands.js";
import { ACCOUNT_CONNECTIONS, mcpServerFromArgs, orderModelRoutes, runSettingsCommand, withAutomaticRouting, withDefaultRoute } from "../src/settings.js";

const route = (patch: Partial<AvailableModelRoute>): AvailableModelRoute => ({
  route: "astra-high", templateRoute: "astra-high", source: "configured", provider: "openai", runtime: "api", model: "gpt-6-astra",
  displayName: "Astra", isDefault: false, hidden: false, capabilities: ["text", "tools"], reasoning: [], inputModalities: ["text"], ...patch,
} as AvailableModelRoute);
const sonnet = route({ route: "model/provider%2Fanthropic%2Fclaude/sonnet", templateRoute: "provider/anthropic/claude", source: "discovered", provider: "anthropic", runtime: "claude", model: "sonnet", displayName: "Sonnet" });
const openrouter = route({ route: "model/x/y", source: "discovered", provider: "openrouter", runtime: "api", model: "y", displayName: "Y" });
const config = { routes: { "astra-high": { provider: "openai", runtime: "api", model: "gpt-6-astra" } }, profiles: { default: { defaultRoute: "astra-high", allowedRoutes: ["astra-high"] } } };

test("settings commands are discoverable in the TUI palette", () => {
  for (const id of ["accounts", "default-model", "auto-routing", "credential", "skill", "try", "mcp-add", "mcp-reconnect", "local-tool", "config", "eval-cancel"]) {
    assert.equal(tuiCommandMatches(id, "task")[0]?.id, id, id);
  }
  assert.equal(tuiCommandMatches("acc", "task")[0]?.id, "accounts");
});

test("model pickers list subscription models first and keep catalog order", () => {
  const astra = route({});
  assert.deepEqual(orderModelRoutes([openrouter, astra, sonnet]).map((item) => item.model), ["sonnet", "y", "gpt-6-astra"]);
});

test("a discovered default model becomes a named, allowlisted config route", () => {
  assert.equal(withDefaultRoute(config, "default", route({ route: "x", templateRoute: "provider/anthropic/claude", source: "discovered", provider: "anthropic", runtime: "claude", model: "opus[1m]" })).routeName, "claude-opus-1m");
  assert.equal(withDefaultRoute(config, "default", route({ route: "x", templateRoute: "provider/anthropic/claude", source: "discovered", provider: "anthropic", runtime: "claude", model: "claude-fable-5[1m]" })).routeName, "claude-fable-5-1m");
  // Discovered from a configured template: inherit its settings and keep variants of one model distinct.
  const templated = withDefaultRoute({ ...config, routes: { ...config.routes, "astra-low": { provider: "openai", runtime: "api", model: "gpt-6-astra", reasoning: "low" } } }, "default",
    route({ route: "model/astra-low/gpt-6.2-sol", templateRoute: "astra-low", source: "discovered", model: "gpt-6.2-sol" }));
  assert.equal(templated.routeName, "astra-low-gpt-6-2-sol");
  assert.equal(templated.config.routes["astra-low-gpt-6-2-sol"].reasoning, "low");
  const { config: next, routeName } = withDefaultRoute(config, "default", sonnet);
  assert.equal(routeName, "claude-sonnet");
  assert.deepEqual(next.routes["claude-sonnet"], { provider: "anthropic", runtime: "claude", model: "sonnet", capabilities: ["text", "tools"] });
  assert.equal(next.profiles.default.defaultRoute, "claude-sonnet");
  assert.deepEqual(next.profiles.default.allowedRoutes, ["astra-high", "claude-sonnet"]);
  assert.equal(config.profiles.default.defaultRoute, "astra-high", "input is not mutated");
  // Configured routes keep their name and existing definition.
  assert.equal(withDefaultRoute(config, "default", route({})).routeName, "astra-high");
  assert.throws(() => withDefaultRoute(config, "missing", sonnet), /Unknown routing profile/);
});

test("automatic routing and MCP server drafts", () => {
  assert.deepEqual(withAutomaticRouting({ adjudication: { model: "jev" } }, false).adjudication, { model: "jev", enabled: false });
  assert.deepEqual(mcpServerFromArgs(["npx", "-y", "@x/server"]), { transport: "stdio", command: "npx", args: ["-y", "@x/server"], env: {}, enabled: true, reconnect: true });
  assert.equal(mcpServerFromArgs(["https://mcp.example.com/mcp"]).transport, "streamable-http");
  assert.equal(mcpServerFromArgs(["https://mcp.example.com/sse", "sse"]).transport, "sse");
  assert.throws(() => mcpServerFromArgs([]), /Usage/);
});

test("settings commands persist through config.update and guard destructive actions", async () => {
  const calls: Array<{ method: string; params: any }> = [];
  const client = {
    rpc: async (method: string, params: any) => {
      calls.push({ method, params });
      if (method === "config.get") return { config, routing: { enabled: true, model: "jev", credentialConfigured: false } };
      if (method === "config.update") return { config: params.config, path: "/w/saddlepoint.yaml" };
      throw new Error(`unexpected ${method}`);
    },
    skills: async () => [{ name: "release", slug: "release", path: "/w/.saddlepoint/skills/release/SKILL.md", editable: true, digest: "d" }],
    deleteSkill: async () => { throw new Error("must not delete without confirm"); },
  } as unknown as HarnessClient;
  const models: ModelRouteCatalog = { routes: [route({}), sonnet], checkedAt: "now" } as ModelRouteCatalog;
  const context = { client, workspace: "/w", routingProfile: "default", models, openSession() {} };

  const message = await runSettingsCommand("/default-model", ["Sonnet"], context);
  assert.match(message!, /Sonnet \(claude-sonnet\).*\/auto-routing off/);
  assert.equal(calls.find((call) => call.method === "config.update")?.params.config.profiles.default.defaultRoute, "claude-sonnet");

  await runSettingsCommand("/auto-routing", ["off"], context);
  assert.equal(calls.at(-1)?.params.config.adjudication.enabled, false);

  await assert.rejects(runSettingsCommand("/skill", ["delete", "release"], context), /confirm/);
  await assert.rejects(runSettingsCommand("/default-model", ["nope"], context), /not available/);
  assert.equal(await runSettingsCommand("/not-settings", [], context), undefined);
});

test("accounts list exposes interactive logins and API keys for all providers", () => {
  const ids = ACCOUNT_CONNECTIONS.map((item) => item.id);
  for (const required of ["chatgpt", "claude", "gemini", "openrouter", "openai-api", "anthropic-api", "google-api", "openrouter-api", "typesafe-api"]) {
    assert.ok(ids.includes(required), `missing account connection '${required}'`);
  }
  const geminiCli = route({ route: "model/provider%2Fgoogle%2Fgemini/gemini-2.5-pro", templateRoute: "provider/google/gemini", source: "discovered", provider: "google", runtime: "gemini", model: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro" });
  const geminiApi = route({ route: "model/provider%2Fgoogle%2Fapi/gemini-2.5-pro", templateRoute: "provider/google/api", source: "discovered", provider: "google", runtime: "api", model: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro" });
  const anthropicApi = route({ route: "model/provider%2Fanthropic%2Fapi/claude-sonnet-4-5", templateRoute: "provider/anthropic/api", source: "discovered", provider: "anthropic", runtime: "api", model: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5" });

  assert.deepEqual(orderModelRoutes([openrouter, geminiCli, sonnet]).map((item) => `${item.runtime}:${item.model}`), ["gemini:gemini-2.5-pro", "claude:sonnet", "api:y"]);
  assert.equal(withDefaultRoute(config, "default", geminiApi).config.routes["api-gemini-2-5-pro"].auth, "google-api");
  assert.equal(withDefaultRoute(config, "default", anthropicApi).config.routes["api-claude-sonnet-4-5"].auth, "anthropic-api");
  assert.equal(withDefaultRoute(config, "default", geminiCli).config.routes["gemini-2-5-pro"].auth, undefined);
});

test("/login gemini, /logout gemini, and /credential delete dispatch expected RPCs", async () => {
  const calls: Array<{ method: string; params: any }> = [];
  const messages: string[] = [];
  const client = {
    rpc: async (method: string, params: any) => {
      calls.push({ method, params });
      return { ok: true };
    },
    models: async () => ({ routes: [], checkedAt: "now" }),
  } as unknown as HarnessClient;
  const ctx = {
    client,
    snapshot: { sessions: [], agents: [], approvals: [], artifacts: [] } as any,
    selectedSession: undefined,
    selectedAgent: undefined,
    sessionWorkspace: "/tmp",
    draft: createInitialDraft(),
    modelCatalog: { routes: [], checkedAt: "now" } as ModelRouteCatalog,
    lastMessage: "",
    setDraft() {},
    resetDraft() {},
    setSessionWorkspace() {},
    setModelCatalog() {},
    setMessage(msg: string) { messages.push(msg); },
    setSecretName() {},
    async openPicker() {},
    onSession() {},
    onOverlay() {},
    onAction() {},
    onOutput() {},
    async refresh() {},
    exit() {},
  };

  await executeComposerInput("/login gemini", ctx);
  assert.deepEqual(calls.at(-1), { method: "provider.login.start", params: { provider: "google", runtime: "gemini" } });
  assert.match(messages.at(-1) ?? "", /Gemini CLI Google sign-in/);

  await executeComposerInput("/logout gemini", ctx);
  assert.deepEqual(calls.at(-1), { method: "provider.logout", params: { provider: "google", runtime: "gemini" } });
  assert.match(messages.at(-1) ?? "", /Signed out of Gemini/);

  await executeComposerInput("/credential delete google-api", ctx);
  assert.deepEqual(calls.at(-1), { method: "auth.delete", params: { name: "google-api" } });
  assert.match(messages.at(-1) ?? "", /Removed 'google-api'/);
});
