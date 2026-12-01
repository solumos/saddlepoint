import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { query } from "@anthropic-ai/claude-agent-sdk";
import OpenAI from "openai";
import type * as v2 from "@saddlepoint/protocol/providers/openai";
import type { ServerNotification } from "@saddlepoint/protocol/providers/openai";
import type { ModelCatalogEntry, ProviderAccount, ProviderSnapshot } from "@saddlepoint/protocol";
import type { SaddlepointConfig } from "../config.js";
import { resolveCredential, storeCredential } from "../auth.js";
import { providerCliEnvironment, resolveClaudeAgentExecutable, resolveExecutable } from "../executables.js";
import { OpenAiAppServerClient } from "./chatgpt.js";
import { GOOGLE_API_BASE_URL } from "./api.js";

const execFileAsync = promisify(execFile);
const DEFAULT_OPENROUTER_AUTH = "openrouter-api";
const DEFAULT_OPENROUTER_TEMPLATE = "provider/openrouter/api";
const DEFAULT_GOOGLE_AUTH = "google-api";
const DEFAULT_GOOGLE_TEMPLATE = "provider/google/api";

export interface ProviderLoginResult {
  provider: "openai" | "anthropic" | "google" | "openrouter";
  runtime: "codex" | "claude" | "api";
  loginId: string;
  method: "browser" | "device-code" | "cli-browser" | "oauth-pkce";
  authUrl?: string;
  userCode?: string;
}

interface OpenRouterLogin {
  server: Server;
  verifier: string;
  authName: string;
  timer: ReturnType<typeof setTimeout>;
}

interface ClaudeLogin {
  directory: string;
  interval: ReturnType<typeof setInterval>;
  timeout: ReturnType<typeof setTimeout>;
  checking: boolean;
}

export interface ClaudeAuthStatus extends Record<string, unknown> {
  loggedIn: boolean;
  authMethod?: string;
  email?: string;
}

export function parseClaudeAuthStatusOutput(output: string): ClaudeAuthStatus {
  const status = JSON.parse(output) as Record<string, unknown>;
  if (typeof status.loggedIn !== "boolean") throw new Error("Claude auth status did not include loggedIn");
  return status as ClaudeAuthStatus;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function claudeLoginScript(executable: string): string {
  return `#!/bin/zsh\nprintf '\\nSaddlepoint opened the official Claude Code login. Complete authentication here.\\n\\n'\nexec ${shellQuote(executable)} auth login --claudeai\n`;
}

export interface ProviderLoginCompletion {
  loginId: string | null;
  success: boolean;
  error: string | null;
}

export interface ProviderAccountManagerDependencies {
  platform?: NodeJS.Platform;
  claudeExecutable?: string;
  claudeLoginPollMs?: number;
  claudeAuthStatus?: () => Promise<ClaudeAuthStatus>;
  openClaudeLogin?: (commandFile: string) => Promise<void>;
}

export interface GoogleModelDescriptor {
  name: string;
  displayName?: string;
  description?: string;
  supportedGenerationMethods?: string[];
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  thinking?: boolean;
}

/** Gemini's own model list reports which models generate content; the OpenAI-compatible list does not. */
export async function googleModelList(credential: string, baseUrl?: string): Promise<GoogleModelDescriptor[]> {
  const root = (baseUrl ?? GOOGLE_API_BASE_URL).replace(/\/openai\/?$/, "");
  const models: GoogleModelDescriptor[] = [];
  let pageToken: string | undefined;
  do {
    const url = new URL(`${root}/models`);
    url.searchParams.set("pageSize", "200");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url, { headers: { "x-goog-api-key": credential }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Gemini models returned HTTP ${response.status}`);
    const body = await response.json() as { models?: GoogleModelDescriptor[]; nextPageToken?: string };
    models.push(...(body.models ?? []));
    pageToken = body.nextPageToken;
  } while (pageToken);
  return models;
}

export function googleModels(
  descriptors: GoogleModelDescriptor[],
  templateRoute: string,
  authName: string | null,
  baseUrl: string,
): ModelCatalogEntry[] {
  return descriptors
    .filter((model) => (model.supportedGenerationMethods ?? []).includes("generateContent"))
    .map((model) => {
      const id = model.name.replace(/^models\//, "");
      // ponytail: the list endpoint does not advertise thinking levels; refine if Gemini starts reporting them.
      const thinking = model.thinking === true || /^gemini-(?:[3-9]|2\.5)/.test(id);
      return {
        provider: "google" as const,
        runtime: "api" as const,
        id,
        displayName: model.displayName ?? id,
        description: model.description ?? "",
        isDefault: false,
        hidden: /embedding|aqa|imagen|veo|tts|image-generation|native-audio|-live-/.test(id),
        reasoning: thinking ? ["low", "medium", "high"] : [],
        inputModalities: ["text", "image"],
        detail: {
          templateRoute,
          authName,
          baseUrl,
          maxInputTokens: model.inputTokenLimit,
          maxOutputTokens: model.outputTokenLimit,
        },
      };
    });
}

export class ProviderAccountManager {
  private readonly chatGptLogins = new Map<string, OpenAiAppServerClient>();
  private readonly claudeLogins = new Map<string, ClaudeLogin>();
  private readonly openRouterLogins = new Map<string, OpenRouterLogin>();
  private cachedSnapshot?: { expiresAt: number; value: ProviderSnapshot };

  constructor(
    private readonly config: SaddlepointConfig,
    private readonly workspace: string,
    private readonly dependencies: ProviderAccountManagerDependencies = {},
  ) {}

  invalidate(): void {
    this.cachedSnapshot = undefined;
  }

  async snapshot(force = false): Promise<ProviderSnapshot> {
    if (!force && this.cachedSnapshot && this.cachedSnapshot.expiresAt > Date.now()) return this.cachedSnapshot.value;
    const [chatgpt, claude, apiAccounts, apiModels] = await Promise.all([
      this.chatGptSnapshot(),
      this.claudeSnapshot(),
      this.apiAccounts(),
      this.apiModels(),
    ]);
    const value = {
      accounts: [...chatgpt.accounts, claude.account, ...apiAccounts],
      models: [...chatgpt.models, ...claude.models, ...apiModels],
      checkedAt: new Date().toISOString(),
    };
    this.cachedSnapshot = { expiresAt: Date.now() + 30_000, value };
    return value;
  }

  async startChatGptLogin(
    method: "browser" | "device-code",
    onComplete: (completion: ProviderLoginCompletion) => void,
  ): Promise<ProviderLoginResult> {
    this.invalidate();
    let loginId: string | null = null;
    let finished = false;
    const finish = (completion: ProviderLoginCompletion) => {
      if (finished) return;
      finished = true;
      this.invalidate();
      if (loginId) this.chatGptLogins.delete(loginId);
      client.close();
      onComplete(completion);
    };
    const client = new OpenAiAppServerClient(
      this.workspace,
      providerCliEnvironment(),
      (value: ServerNotification) => {
        if (value.method === "account/login/completed") finish(value.params);
      },
      async () => { throw new Error("Unexpected server request during ChatGPT login"); },
      (error) => finish({ loginId, success: false, error: error.message }),
    );
    try {
      client.start();
      await client.initialize();
      const params: v2.LoginAccountParams = method === "device-code" ? { type: "chatgptDeviceCode" } : {
        type: "chatgpt",
        codexStreamlinedLogin: true,
        useHostedLoginSuccessPage: true,
        appBrand: "chatgpt",
      };
      const response = await client.request<v2.LoginAccountResponse>("account/login/start", params);
      if (response.type !== "chatgpt" && response.type !== "chatgptDeviceCode") {
        throw new Error(`Unexpected ChatGPT login response '${response.type}'`);
      }
      loginId = response.loginId;
      if (!finished) this.chatGptLogins.set(loginId, client);
      return {
        provider: "openai", runtime: "codex", loginId, method,
        authUrl: response.type === "chatgpt" ? response.authUrl : response.verificationUrl,
        ...(response.type === "chatgptDeviceCode" ? { userCode: response.userCode } : {}),
      };
    } catch (error) {
      client.close();
      throw error;
    }
  }

  async cancelChatGptLogin(loginId: string): Promise<void> {
    const client = this.chatGptLogins.get(loginId);
    if (!client) throw new Error(`ChatGPT login '${loginId}' is not active`);
    try {
      await client.request("account/login/cancel", { loginId } satisfies v2.CancelLoginAccountParams);
    } finally {
      client.close();
      this.chatGptLogins.delete(loginId);
      this.invalidate();
    }
  }

  // Authentication stays inside Anthropic's unmodified CLI; Saddlepoint observes only status.
  async startClaudeLogin(onEvent: (event: ProviderLoginCompletion & { output?: string }) => void): Promise<ProviderLoginResult> {
    this.invalidate();
    const loginId = randomUUID();
    const claude = this.dependencies.claudeExecutable ?? resolveExecutable("claude");
    const existing = await this.claudeAuthStatus();
    if (existing.loggedIn) {
      onEvent({ loginId, success: true, error: null });
      return { provider: "anthropic", runtime: "claude", loginId, method: "cli-browser" };
    }
    if ((this.dependencies.platform ?? process.platform) !== "darwin") {
      throw new Error("Claude login requires an interactive terminal; run 'claude auth login --claudeai' and refresh providers");
    }
    const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-claude-login-"));
    const commandFile = path.join(directory, "Claude Login.command");
    await writeFile(commandFile, claudeLoginScript(claude), { mode: 0o700 });
    const login = {
      directory,
      interval: undefined as unknown as ReturnType<typeof setInterval>,
      timeout: undefined as unknown as ReturnType<typeof setTimeout>,
      checking: false,
    };
    login.timeout = setTimeout(() => {
      this.finishClaudeLogin(loginId);
      onEvent({ loginId, success: false, error: "Claude authorization expired after 10 minutes" });
    }, 10 * 60_000);
    login.timeout.unref?.();
    this.claudeLogins.set(loginId, login);
    try {
      if (this.dependencies.openClaudeLogin) await this.dependencies.openClaudeLogin(commandFile);
      else {
        await execFileAsync("/usr/bin/open", ["-a", "Terminal", commandFile], {
          cwd: this.workspace,
          env: providerCliEnvironment(),
          timeout: 15_000,
        });
      }
    } catch (error) {
      this.finishClaudeLogin(loginId);
      throw error;
    }
    onEvent({ loginId, success: false, error: null, output: "Complete the official Claude Code login in the Terminal window." });
    login.interval = setInterval(() => void this.pollClaudeLogin(loginId, onEvent), this.dependencies.claudeLoginPollMs ?? 1_000);
    login.interval.unref?.();
    return { provider: "anthropic", runtime: "claude", loginId, method: "cli-browser" };
  }

  cancelClaudeLogin(loginId: string): void {
    if (!this.claudeLogins.has(loginId)) throw new Error(`Claude login '${loginId}' is not active`);
    this.finishClaudeLogin(loginId);
  }

  private async claudeAuthStatus(): Promise<ClaudeAuthStatus> {
    if (this.dependencies.claudeAuthStatus) return this.dependencies.claudeAuthStatus();
    try {
      const { stdout } = await execFileAsync(resolveExecutable("claude"), ["auth", "status", "--json"], {
        cwd: this.workspace,
        env: providerCliEnvironment(),
        timeout: 15_000,
      });
      return parseClaudeAuthStatusOutput(stdout);
    } catch (error) {
      const stdout = (error as { stdout?: string | Buffer }).stdout;
      if (stdout) return parseClaudeAuthStatusOutput(String(stdout));
      throw error;
    }
  }

  private async pollClaudeLogin(
    loginId: string,
    onEvent: (event: ProviderLoginCompletion & { output?: string }) => void,
  ): Promise<void> {
    const login = this.claudeLogins.get(loginId);
    if (!login || login.checking) return;
    login.checking = true;
    try {
      const status = await this.claudeAuthStatus();
      if (!status.loggedIn) return;
      this.finishClaudeLogin(loginId);
      this.invalidate();
      onEvent({ loginId, success: true, error: null });
    } catch {
      // The official CLI remains authoritative; keep polling while its Terminal login is active.
    } finally {
      const active = this.claudeLogins.get(loginId);
      if (active) active.checking = false;
    }
  }

  private finishClaudeLogin(loginId: string): void {
    const login = this.claudeLogins.get(loginId);
    if (!login) return;
    clearInterval(login.interval);
    clearTimeout(login.timeout);
    this.claudeLogins.delete(loginId);
    void rm(login.directory, { recursive: true, force: true });
  }

  async startOpenRouterLogin(
    authName: string,
    onComplete: (completion: ProviderLoginCompletion) => void,
  ): Promise<ProviderLoginResult> {
    this.invalidate();
    if (process.platform !== "darwin") throw new Error("OpenRouter OAuth key storage currently requires macOS Keychain");
    const loginId = randomUUID();
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== `/callback/${loginId}`) {
        response.writeHead(404).end("Not found");
        return;
      }
      const code = url.searchParams.get("code");
      if (!code) {
        response.writeHead(400, { "content-type": "text/plain" }).end("OpenRouter did not return an authorization code.");
        return;
      }
      try {
        const exchange = await fetch("https://openrouter.ai/api/v1/auth/keys", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
        });
        const body = await exchange.json().catch(() => ({})) as { key?: string; error?: { message?: string }; message?: string };
        if (!exchange.ok || !body.key) throw new Error(body.error?.message ?? body.message ?? `OpenRouter key exchange failed with HTTP ${exchange.status}`);
        await storeCredential(authName, body.key);
        this.invalidate();
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><title>Saddlepoint connected</title><h1>OpenRouter connected</h1><p>You can close this window and return to Saddlepoint.</p>");
        onComplete({ loginId, success: true, error: null });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end(`OpenRouter login failed: ${message}`);
        onComplete({ loginId, success: false, error: message });
      } finally {
        this.finishOpenRouterLogin(loginId);
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Could not allocate an OpenRouter OAuth callback port");
    const callback = `http://localhost:${address.port}/callback/${loginId}`;
    const timer = setTimeout(() => {
      this.finishOpenRouterLogin(loginId);
      onComplete({ loginId, success: false, error: "OpenRouter authorization expired after 10 minutes" });
    }, 10 * 60_000);
    timer.unref?.();
    this.openRouterLogins.set(loginId, { server, verifier, authName, timer });
    const authUrl = new URL("https://openrouter.ai/auth");
    authUrl.searchParams.set("callback_url", callback);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("key_label", "Saddlepoint");
    return { provider: "openrouter", runtime: "api", loginId, method: "oauth-pkce", authUrl: authUrl.toString() };
  }

  cancelOpenRouterLogin(loginId: string): void {
    if (!this.openRouterLogins.has(loginId)) throw new Error(`OpenRouter login '${loginId}' is not active`);
    this.finishOpenRouterLogin(loginId);
  }

  async logoutClaude(): Promise<void> {
    await execFileAsync(resolveExecutable("claude"), ["auth", "logout"], {
      cwd: this.workspace,
      env: providerCliEnvironment(),
      timeout: 15_000,
    });
    this.invalidate();
  }

  async logoutChatGpt(): Promise<void> {
    const client = this.chatGptClient();
    try {
      client.start();
      await client.initialize();
      await client.request("account/logout");
      this.invalidate();
    } finally {
      client.close();
    }
  }

  close(): void {
    for (const client of this.chatGptLogins.values()) client.close();
    this.chatGptLogins.clear();
    for (const loginId of this.claudeLogins.keys()) this.finishClaudeLogin(loginId);
    for (const loginId of this.openRouterLogins.keys()) this.finishOpenRouterLogin(loginId);
  }

  private async chatGptSnapshot(): Promise<{ accounts: ProviderAccount[]; models: ModelCatalogEntry[] }> {
    const client = this.chatGptClient();
    try {
      client.start();
      await client.initialize();
      const account = await client.request<v2.GetAccountResponse>("account/read", { refreshToken: false } satisfies v2.GetAccountParams);
      const models: ModelCatalogEntry[] = [];
      let cursor: string | null = null;
      do {
        const page: v2.ModelListResponse = await client.request<v2.ModelListResponse>("model/list", { cursor, limit: 100, includeHidden: true } satisfies v2.ModelListParams);
        models.push(...page.data.map((model) => ({
          provider: "openai" as const,
          runtime: "codex" as const,
          id: model.model,
          displayName: model.displayName,
          description: model.description,
          isDefault: model.isDefault,
          hidden: model.hidden,
          reasoning: model.supportedReasoningEfforts.map((item) => item.reasoningEffort),
          inputModalities: model.inputModalities,
          detail: {
            defaultReasoningEffort: model.defaultReasoningEffort,
            reasoningDescriptions: Object.fromEntries(model.supportedReasoningEfforts.map((item) => [item.reasoningEffort, item.description])),
            supportsPersonality: model.supportsPersonality,
            serviceTiers: model.serviceTiers,
            multiAgentVersion: model.multiAgentVersion,
          },
        })));
        cursor = page.nextCursor;
      } while (cursor);
      const detail = account.account ?? {};
      const authMethod = account.account?.type ?? null;
      const label = account.account?.type === "chatgpt"
        ? account.account.email ?? `ChatGPT ${account.account.planType}`
        : account.account?.type === "apiKey" ? "OpenAI API key" : "ChatGPT";
      return {
        accounts: [{
          id: "openai:codex",
          provider: "openai",
          runtime: "codex",
          authenticated: account.account !== null || !account.requiresOpenaiAuth,
          authMethod,
          label,
          detail,
          error: null,
        }],
        models,
      };
    } catch (error) {
      return {
        accounts: [{
          id: "openai:codex",
          provider: "openai",
          runtime: "codex",
          authenticated: false,
          authMethod: null,
          label: "ChatGPT",
          detail: {},
          error: error instanceof Error ? error.message : String(error),
        }],
        models: [],
      };
    } finally {
      client.close();
    }
  }

  private async claudeSnapshot(): Promise<{ account: ProviderAccount; models: ModelCatalogEntry[] }> {
    let catalog: ReturnType<typeof query> | undefined;
    try {
      const status = await this.claudeAuthStatus();
      if (!status.loggedIn) {
        return {
          account: {
            id: "anthropic:claude",
            provider: "anthropic",
            runtime: "claude",
            authenticated: false,
            authMethod: status.authMethod ? String(status.authMethod) : null,
            label: "Claude subscription",
            detail: status,
            error: null,
          },
          models: [],
        };
      }
      async function* noMessages() { /* Initialization-only catalog query. */ }
      catalog = query({
        prompt: noMessages(),
        options: {
          cwd: this.workspace,
          tools: [],
          allowedTools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: [],
          permissionMode: "dontAsk",
          pathToClaudeCodeExecutable: resolveClaudeAgentExecutable(),
          env: providerCliEnvironment(),
        },
      });
      const available = await catalog.supportedModels();
      return {
        account: {
          id: "anthropic:claude",
          provider: "anthropic",
          runtime: "claude",
          authenticated: status.loggedIn === true,
          authMethod: status.authMethod ? String(status.authMethod) : null,
          label: status.email ? String(status.email) : "Claude subscription",
          detail: status,
          error: null,
        },
        models: available.map((model) => ({
          provider: "anthropic" as const,
          runtime: "claude" as const,
          id: model.value,
          displayName: model.displayName,
          description: model.description,
          isDefault: model.value === "default",
          hidden: false,
          reasoning: model.supportedEffortLevels ?? [],
          inputModalities: ["text", "image"],
          detail: {
            resolvedModel: model.resolvedModel ?? null,
            supportsEffort: model.supportsEffort ?? false,
            supportsAdaptiveThinking: model.supportsAdaptiveThinking ?? false,
          },
        })),
      };
    } catch (error) {
      return {
        account: {
          id: "anthropic:claude",
          provider: "anthropic",
          runtime: "claude",
          authenticated: false,
          authMethod: null,
          label: "Claude subscription",
          detail: {},
          error: error instanceof Error ? error.message : String(error),
        },
        models: [],
      };
    } finally {
      catalog?.close();
    }
  }

  private async apiAccounts(): Promise<ProviderAccount[]> {
    const identities = new Map<string, { provider: "openai" | "anthropic" | "google" | "openrouter"; auth?: string }>();
    for (const route of Object.values(this.config.routes)) {
      if (route.runtime !== "api" || route.provider === "mock") continue;
      identities.set(`${route.provider}:${route.auth ?? "default"}`, { provider: route.provider, auth: route.auth });
    }
    if (![...identities.values()].some((identity) => identity.provider === "openrouter")) {
      identities.set(`openrouter:${DEFAULT_OPENROUTER_AUTH}`, { provider: "openrouter", auth: DEFAULT_OPENROUTER_AUTH });
    }
    if (![...identities.values()].some((identity) => identity.provider === "google")) {
      identities.set(`google:${DEFAULT_GOOGLE_AUTH}`, { provider: "google", auth: DEFAULT_GOOGLE_AUTH });
    }
    return Promise.all([...identities].map(async ([id, identity]) => {
      const credential = await resolveCredential(identity.auth, identity.provider);
      return {
        id: `${id}:api`,
        provider: identity.provider,
        runtime: "api" as const,
        authenticated: Boolean(credential),
        authMethod: credential ? (identity.auth ? "keychain-or-environment" : "environment") : null,
        label: identity.auth ?? `${identity.provider} API`,
        detail: { authName: identity.auth ?? null },
        error: credential ? null : "Credential not found",
      };
    }));
  }

  private async apiModels(): Promise<ModelCatalogEntry[]> {
    const routes = new Map<string, { name: string; route: SaddlepointConfig["routes"][string] }>();
    for (const [name, route] of Object.entries(this.config.routes)) {
      if (route.runtime !== "api" || route.provider === "mock") continue;
      routes.set(`${route.provider}:${route.auth ?? "default"}:${route.baseUrl ?? "default"}`, { name, route });
    }
    if (![...routes.values()].some(({ route }) => route.provider === "google")) {
      routes.set(`google:${DEFAULT_GOOGLE_AUTH}:default`, {
        name: DEFAULT_GOOGLE_TEMPLATE,
        route: {
          provider: "google",
          runtime: "api",
          model: "gemini-3-pro-preview",
          auth: DEFAULT_GOOGLE_AUTH,
          capabilities: ["text", "vision", "tools", "structured_output"],
        },
      });
    }
    if (![...routes.values()].some(({ route }) => route.provider === "openrouter")) {
      routes.set(`openrouter:${DEFAULT_OPENROUTER_AUTH}:default`, {
        name: DEFAULT_OPENROUTER_TEMPLATE,
        route: {
          provider: "openrouter",
          runtime: "api",
          model: "auto",
          auth: DEFAULT_OPENROUTER_AUTH,
          capabilities: ["text", "vision", "tools", "structured_output"],
        },
      });
    }
    const catalogs = await Promise.all([...routes.values()].map(async ({ name: templateRoute, route }): Promise<ModelCatalogEntry[]> => {
      try {
        const credential = await resolveCredential(route.auth, route.provider);
        if (!credential) return [];
        if (route.provider === "openai") {
          const client = new OpenAI({ apiKey: credential, baseURL: route.baseUrl ?? "https://api.openai.com/v1", timeout: 15_000, maxRetries: 1 });
          const page = await client.models.list();
          return page.data.map((model) => ({
            provider: "openai",
            runtime: "api",
            id: model.id,
            displayName: model.id,
            description: `Owned by ${model.owned_by}`,
            isDefault: false,
            hidden: false,
            reasoning: [],
            inputModalities: ["text"],
            detail: { templateRoute, created: model.created, ownedBy: model.owned_by, shutdownDate: model.shutdown_date ?? null },
          }));
        }
        if (route.provider === "anthropic") {
          const client = new Anthropic({ apiKey: credential, baseURL: route.baseUrl ?? "https://api.anthropic.com", timeout: 15_000, maxRetries: 1 });
          const models: ModelCatalogEntry[] = [];
          for await (const model of client.models.list({ limit: 100 })) {
            const effort = model.capabilities?.effort;
            models.push({
              provider: "anthropic",
              runtime: "api",
              id: model.id,
              displayName: model.display_name,
              description: "",
              isDefault: false,
              hidden: false,
              reasoning: effort?.supported
                ? ["low", "medium", "high", "xhigh", "max"].filter((level) => (effort as any)[level]?.supported)
                : [],
              inputModalities: model.capabilities?.image_input.supported ? ["text", "image"] : ["text"],
              detail: { templateRoute, createdAt: model.created_at, maxInputTokens: model.max_input_tokens, maxOutputTokens: model.max_tokens, capabilities: model.capabilities },
            });
          }
          return models;
        }
        if (route.provider === "google") {
          return googleModels(await googleModelList(credential, route.baseUrl), templateRoute, route.auth ?? null, route.baseUrl ?? GOOGLE_API_BASE_URL);
        }
        const response = await fetch(`${route.baseUrl ?? "https://openrouter.ai/api/v1"}/models`, {
          headers: credential ? { authorization: `Bearer ${credential}` } : undefined,
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error(`OpenRouter models returned HTTP ${response.status}`);
        const body = await response.json() as { data?: any[] };
        return (body.data ?? []).map((model) => ({
          provider: "openrouter" as const,
          runtime: "api" as const,
          id: String(model.id),
          displayName: String(model.name ?? model.id),
          description: String(model.description ?? ""),
          isDefault: false,
          hidden: false,
          reasoning: (model.supported_parameters ?? []).includes("reasoning") ? ["low", "medium", "high"] : [],
          inputModalities: model.architecture?.input_modalities ?? ["text"],
          detail: {
            templateRoute,
            authName: route.auth ?? null,
            baseUrl: route.baseUrl ?? "https://openrouter.ai/api/v1",
            contextLength: model.context_length,
            pricing: model.pricing,
            architecture: model.architecture,
            supportedParameters: model.supported_parameters,
          },
        }));
      } catch {
        return [];
      }
    }));
    return catalogs.flat();
  }

  private chatGptClient(): OpenAiAppServerClient {
    return new OpenAiAppServerClient(
      this.workspace,
      providerCliEnvironment(),
      () => undefined,
      async () => { throw new Error("Unexpected server request while reading Codex account state"); },
      () => undefined,
    );
  }

  private finishOpenRouterLogin(loginId: string): void {
    const login = this.openRouterLogins.get(loginId);
    if (!login) return;
    clearTimeout(login.timer);
    login.server.close();
    this.openRouterLogins.delete(loginId);
  }
}
