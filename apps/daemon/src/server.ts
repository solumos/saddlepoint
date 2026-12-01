import { AdjudicationConfigSchema, resolveCredential } from "@saddlepoint/core";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import {
  AgentCommandSchema,
  EventPageRequestSchema,
  CapabilityCatalogRequestSchema,
  CreateSessionInputSchema,
  DeleteSessionInputSchema,
  LocalMcpToolScaffoldInputSchema,
  PROTOCOL_VERSION,
  SkillCreateInputSchema,
  SkillDeleteInputSchema,
  SkillDuplicateInputSchema,
  SkillListRequestSchema,
  SkillReadInputSchema,
  SkillUpdateInputSchema,
  SkillValidateInputSchema,
  StartEvalInputSchema,
  StartWorkflowInputSchema,
  TryToolInputSchema,
  type HarnessEvent,
  type RpcRequest,
  type RpcResponse,
} from "@saddlepoint/protocol";
import { buildCapabilityCatalog, buildModelRouteCatalog, deleteCredential, HarnessEngine, ProviderAccountManager, saveConfig, scaffoldLocalMcpTool, SaddlepointConfigSchema, StateStore, storeCredential, type SaddlepointConfig } from "@saddlepoint/core";

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
  response.end(data);
}

export interface DaemonServerOptions {
  config: SaddlepointConfig;
  stateDirectory: string;
  configPath: string | null;
  workspace: string;
  portOverride?: number;
  buildId: string;
}

export class DaemonServer {
  private readonly token = randomBytes(32).toString("base64url");
  private readonly store: StateStore;
  private readonly engine: HarnessEngine;
  private readonly providers: ProviderAccountManager;
  private readonly sockets = new Set<WebSocket>();
  private readonly server;
  private readonly websocket = new WebSocketServer({ noServer: true });
  private stopping?: Promise<void>;

  constructor(private readonly options: DaemonServerOptions) {
    this.store = new StateStore(path.join(options.stateDirectory, "state.sqlite"));
    this.engine = new HarnessEngine(options.config, this.store, options.stateDirectory);
    this.providers = new ProviderAccountManager(options.config, options.workspace);
    const initialCatalog = buildModelRouteCatalog(options.config, { accounts: [], models: [], checkedAt: new Date().toISOString() });
    this.engine.setModelRouteCatalog(initialCatalog.catalog, initialCatalog.dynamicRoutes);
    this.server = createServer((request, response) => void this.handleHttp(request, response));
    this.server.on("upgrade", (request, socket, head) => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (url.pathname !== "/events" || url.searchParams.get("token") !== this.token) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      this.websocket.handleUpgrade(request, socket, head, (ws) => this.websocket.emit("connection", ws, request));
    });
    this.websocket.on("connection", (socket, request) => {
      this.sockets.add(socket);
      const url = new URL(request.url ?? "/", "http://localhost");
      const since = Number(url.searchParams.get("since") ?? 0);
      for (const event of this.store.eventsSince(Number.isFinite(since) ? since : 0)) socket.send(JSON.stringify(event));
      socket.on("close", () => this.sockets.delete(socket));
    });
    this.store.events.on("event", (event: HarnessEvent) => {
      const encoded = JSON.stringify(event);
      for (const socket of this.sockets) if (socket.readyState === WebSocket.OPEN) socket.send(encoded);
    });
  }

  async start(): Promise<{ host: string; port: number; token: string }> {
    await mkdir(this.options.stateDirectory, { recursive: true, mode: 0o700 });
    await this.refreshModelCatalog(true);
    await this.engine.initialize(this.options.workspace);
    const host = this.options.config.daemon.host;
    const port = this.options.portOverride ?? this.options.config.daemon.port;
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => resolve());
    });
    const address = this.server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    await writeFile(path.join(this.options.stateDirectory, "daemon.json"), JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      buildId: this.options.buildId,
      pid: process.pid,
      host,
      port: actualPort,
      token: this.token,
      configPath: this.options.configPath,
      startedAt: new Date().toISOString(),
    }, null, 2), { mode: 0o600 });
    return { host, port: actualPort, token: this.token };
  }

  async stop(): Promise<void> {
    this.stopping ??= this.stopOnce();
    return this.stopping;
  }

  private async stopOnce(): Promise<void> {
    for (const socket of this.sockets) socket.close(1001, "Daemon shutting down");
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.engine.shutdown();
    this.providers.close();
    this.store.close();
  }

  private authenticated(request: IncomingMessage, url: URL): boolean {
    const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    return bearer === this.token || url.searchParams.get("token") === this.token;
  }

  private async refreshModelCatalog(force = false): Promise<{ snapshot: Awaited<ReturnType<ProviderAccountManager["snapshot"]>> }> {
    const snapshot = await this.providers.snapshot(force);
    const materialized = buildModelRouteCatalog(this.options.config, snapshot);
    this.engine.setModelRouteCatalog(materialized.catalog, materialized.dynamicRoutes);
    return { snapshot };
  }

  private providerChanged(): void {
    this.providers.invalidate();
    void this.refreshModelCatalog(true).catch((error) => {
      this.store.appendEvent("system.notice", { message: "Model catalog refresh failed", error: error instanceof Error ? error.message : String(error) });
    });
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    response.setHeader("access-control-allow-origin", "null");
    response.setHeader("access-control-allow-headers", "authorization, content-type");
    if (request.method === "OPTIONS") { response.writeHead(204); response.end(); return; }
    if (url.pathname === "/health") { json(response, 200, { ok: true, protocolVersion: PROTOCOL_VERSION, buildId: this.options.buildId }); return; }
    if (!this.authenticated(request, url)) { json(response, 401, { error: "Unauthorized" }); return; }
    try {
      if (request.method === "GET" && url.pathname === "/snapshot") {
        json(response, 200, this.store.snapshot());
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/artifacts/")) {
        const id = url.pathname.slice("/artifacts/".length);
        const artifact = this.store.listArtifacts().find((item) => item.id === id);
        if (!artifact) { json(response, 404, { error: "Artifact not found" }); return; }
        const data = await readFile(artifact.path);
        response.writeHead(200, { "content-type": artifact.mediaType, "content-length": data.byteLength });
        response.end(data);
        return;
      }
      if (request.method === "POST" && url.pathname === "/rpc") {
        const rpc = await readBody(request) as RpcRequest;
        json(response, 200, await this.dispatch(rpc));
        return;
      }
      json(response, 404, { error: "Not found" });
    } catch (error) {
      json(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async dispatch(request: RpcRequest): Promise<RpcResponse> {
    try {
      let result: unknown;
      switch (request.method) {
        case "daemon.shutdown": {
          result = { ok: true };
          setImmediate(() => void this.stop().finally(() => process.exit(0)));
          break;
        }
        case "snapshot.get": result = this.store.snapshot(); break;
        case "config.get": {
          const settings = AdjudicationConfigSchema.parse(this.options.config.adjudication ?? {});
          result = { config: this.options.config, path: this.options.configPath, routing: { enabled: settings.enabled, model: settings.model, credentialConfigured: Boolean(await resolveCredential(settings.auth, "typesafe")) } };
          break;
        }
        case "config.update": {
          const next = SaddlepointConfigSchema.parse((request.params as { config: unknown }).config);
          const configPath = this.options.configPath ?? path.join(this.options.workspace, "saddlepoint.yaml");
          await saveConfig(configPath, next);
          for (const key of Object.keys(this.options.config)) delete (this.options.config as Record<string, unknown>)[key];
          Object.assign(this.options.config, next);
          this.options.configPath = configPath;
          await this.engine.reloadConfiguration(this.options.workspace);
          this.providers.invalidate();
          await this.refreshModelCatalog(true);
          this.store.appendEvent("system.notice", { message: "Configuration updated", configPath, note: "Routes, profiles, tools, skills, workflows, and MCP servers were reloaded. Restart only to change the daemon binding." });
          result = { config: next, path: configPath };
          break;
        }
        case "auth.set": {
          const params = request.params as { name: string; value: string };
          await storeCredential(params.name, params.value);
          this.providers.invalidate();
          await this.refreshModelCatalog(true);
          this.store.appendEvent("system.notice", { message: "Credential stored in macOS Keychain", auth: params.name });
          result = { ok: true };
          break;
        }
        case "auth.delete": {
          const params = request.params as { name: string };
          await deleteCredential(params.name);
          this.providers.invalidate();
          await this.refreshModelCatalog(true);
          this.store.appendEvent("system.notice", { message: "Credential removed from macOS Keychain", auth: params.name });
          result = { ok: true };
          break;
        }
        case "providers.status": result = (await this.refreshModelCatalog()).snapshot; break;
        case "routes.catalog": {
          const params = (request.params ?? {}) as { profile?: string; refresh?: boolean };
          await this.refreshModelCatalog(params.refresh === true);
          result = this.engine.modelRouteCatalog(params.profile);
          break;
        }
        case "capabilities.catalog": {
          const params = CapabilityCatalogRequestSchema.parse(request.params ?? {});
          result = buildCapabilityCatalog(this.options.config, this.engine.skills, this.engine.tools, this.engine.mcp, params);
          break;
        }
        case "provider.login.start": {
          const params = request.params as { provider: string; runtime: string; method?: "browser" | "device-code" };
          if (params.provider === "openai" && params.runtime === "codex") {
            result = await this.providers.startChatGptLogin(params.method ?? "browser", (completion) => {
              this.providerChanged();
              this.store.appendEvent("system.notice", { message: completion.success ? "ChatGPT login completed" : "ChatGPT login failed", provider: "openai", runtime: "codex", ...completion });
            });
          } else if (params.provider === "anthropic" && params.runtime === "claude") {
            result = await this.providers.startClaudeLogin((event) => {
              if (!event.output) this.providerChanged();
              this.store.appendEvent("system.notice", {
                message: event.output ? "Claude login output" : event.success ? "Claude login completed" : "Claude login failed",
                provider: "anthropic", runtime: "claude", ...event,
              });
            });
          } else if (params.provider === "google" && params.runtime === "gemini") {
            result = await this.providers.startGeminiLogin((event) => {
              if (!event.output) this.providerChanged();
              this.store.appendEvent("system.notice", {
                message: event.output ? "Gemini login output" : event.success ? "Gemini login completed" : "Gemini login failed",
                provider: "google", runtime: "gemini", ...event,
              });
            });
          } else if (params.provider === "openrouter" && params.runtime === "api") {
            const authName = String((request.params as { authName?: string }).authName ?? "openrouter-api");
            result = await this.providers.startOpenRouterLogin(authName, (completion) => {
              this.providerChanged();
              this.store.appendEvent("system.notice", {
                message: completion.success ? "OpenRouter login completed" : "OpenRouter login failed",
                provider: "openrouter", runtime: "api", authName, ...completion,
              });
            });
          } else throw new Error("Interactive login is available for ChatGPT, Claude, Gemini and OpenRouter runtimes");
          break;
        }
        case "provider.login.cancel": {
          const params = request.params as { loginId: string; runtime?: string };
          if (params.runtime === "claude") this.providers.cancelClaudeLogin(params.loginId);
          else if (params.runtime === "gemini") this.providers.cancelGeminiLogin(params.loginId);
          else if (params.runtime === "api") this.providers.cancelOpenRouterLogin(params.loginId);
          else if (params.runtime === "codex") await this.providers.cancelChatGptLogin(params.loginId);
          else throw new Error("Unknown interactive login runtime");
          result = { ok: true };
          break;
        }
        case "provider.logout": {
          const params = request.params as { provider: string; runtime: string };
          if (params.provider === "openai" && params.runtime === "codex") await this.providers.logoutChatGpt();
          else if (params.provider === "anthropic" && params.runtime === "claude") await this.providers.logoutClaude();
          else if (params.provider === "google" && params.runtime === "gemini") await this.providers.logoutGemini();
          else throw new Error("Unknown subscription runtime");
          await this.refreshModelCatalog(true);
          this.store.appendEvent("system.notice", { message: "Provider account logged out", provider: params.provider, runtime: params.runtime });
          result = { ok: true };
          break;
        }
        case "skills.list": {
          const params = SkillListRequestSchema.parse(request.params ?? {});
          result = this.engine.skills.summaries(params);
          break;
        }
        case "skills.read": {
          const params = SkillReadInputSchema.parse(request.params);
          result = this.engine.skills.read(params.path);
          break;
        }
        case "skills.validate": {
          const params = SkillValidateInputSchema.parse(request.params);
          result = this.engine.skills.validate(params.content, params.slug);
          break;
        }
        case "skills.create": {
          const params = SkillCreateInputSchema.parse(request.params);
          result = await this.engine.skills.create(params.slug, params.content);
          break;
        }
        case "skills.update": {
          const params = SkillUpdateInputSchema.parse(request.params);
          result = await this.engine.skills.update(params.slug, params.content, params.expectedDigest);
          break;
        }
        case "skills.duplicate": {
          const params = SkillDuplicateInputSchema.parse(request.params);
          result = await this.engine.skills.duplicate(params.sourcePath, params.slug, params.name, params.expectedDigest);
          break;
        }
        case "skills.delete": {
          const params = SkillDeleteInputSchema.parse(request.params);
          result = await this.engine.skills.delete(params.slug, params.expectedDigest);
          break;
        }
        case "skills.issues": result = this.engine.skills.issues(); break;
        case "tools.try": result = await this.engine.tryTool(TryToolInputSchema.parse(request.params)); break;
        case "mcp.local.scaffold": {
          const params = LocalMcpToolScaffoldInputSchema.parse(request.params);
          if (this.options.config.mcpServers[params.slug]) throw new Error(`MCP provider '${params.slug}' is already configured`);
          const scaffold = await scaffoldLocalMcpTool(this.options.workspace, params);
          const configPath = this.options.configPath ?? path.join(this.options.workspace, "saddlepoint.yaml");
          let persisted = false;
          try {
            const next = SaddlepointConfigSchema.parse({
              ...this.options.config,
              mcpServers: { ...this.options.config.mcpServers, [scaffold.serverName]: scaffold.config },
            });
            await saveConfig(configPath, next);
            persisted = true;
            for (const key of Object.keys(this.options.config)) delete (this.options.config as Record<string, unknown>)[key];
            Object.assign(this.options.config, next);
            this.options.configPath = configPath;
            await this.engine.reloadConfiguration(this.options.workspace);
            this.store.appendEvent("system.notice", {
              message: "Local MCP tool created",
              server: scaffold.serverName,
              directory: scaffold.directory,
            });
            result = scaffold;
          } catch (error) {
            if (!persisted) await rm(scaffold.directory, { recursive: true, force: true });
            throw error;
          }
          break;
        }
        case "mcp.status": result = this.engine.mcp.list(); break;
        case "mcp.reconnect": result = await this.engine.mcp.reconnect(String((request.params as { server: string }).server)); break;
        case "mcp.resources": result = await this.engine.mcp.listResources(String((request.params as { server: string }).server)); break;
        case "mcp.resourceTemplates": result = await this.engine.mcp.listResourceTemplates(String((request.params as { server: string }).server)); break;
        case "mcp.resource.read": {
          const params = request.params as { server: string; uri: string };
          result = await this.engine.mcp.readResource(params.server, params.uri);
          break;
        }
        case "mcp.prompts": result = await this.engine.mcp.listPrompts(String((request.params as { server: string }).server)); break;
        case "mcp.prompt.get": {
          const params = request.params as { server: string; prompt: string; arguments?: Record<string, string> };
          result = await this.engine.mcp.getPrompt(params.server, params.prompt, params.arguments);
          break;
        }
        case "workflows.list": result = this.engine.workflowRegistry.list().map(({ document, path: workflowPath }) => ({ ...document, path: workflowPath })); break;
        case "workflow.start": result = await this.engine.startWorkflow(StartWorkflowInputSchema.parse(request.params)); break;
        case "evals.list": result = this.engine.evalRegistry.list().map(({ document, path: evalPath, digest }) => ({ ...document, path: evalPath, digest })); break;
        case "eval.start": result = this.engine.evaluations.start(StartEvalInputSchema.parse(request.params)); break;
        case "eval.get": {
          const params = request.params as { evalRunId: string };
          result = { run: this.store.getEvalRun(params.evalRunId) ?? null, trials: this.store.listEvalTrials(params.evalRunId) };
          break;
        }
        case "eval.runs": result = this.store.listEvalRuns((request.params as { suiteId?: string } | undefined)?.suiteId); break;
        case "eval.cancel": result = { cancelled: this.engine.evaluations.cancel(String((request.params as { evalRunId: string }).evalRunId)) }; break;
        case "events.page": {
          const params = EventPageRequestSchema.parse(request.params);
          result = this.store.eventPage(params.sessionId, params.before, params.limit);
          break;
        }
        case "events.list": {
          const params = request.params as { since?: number; sessionId?: string } | undefined;
          result = this.store.eventsSince(params?.since ?? 0, params?.sessionId);
          break;
        }
        case "context.get": {
          const params = request.params as { sessionId: string; sinceSequence?: number; eventLimit?: number; includeOutputs?: boolean };
          result = this.engine.providerContext(String(params.sessionId), {
            sinceSequence: params.sinceSequence,
            eventLimit: params.eventLimit,
            includeOutputs: params.includeOutputs,
          });
          break;
        }
        case "session.create": {
          await this.refreshModelCatalog();
          result = await this.engine.createSession(CreateSessionInputSchema.parse(request.params));
          break;
        }
        case "session.delete": {
          const params = DeleteSessionInputSchema.parse(request.params);
          result = { deleted: await this.engine.deleteSession(params.sessionId) };
          break;
        }
        case "plan.resolve": {
          const params = request.params as { approvalId: string; approved: boolean };
          result = await this.engine.approvePlan(params.approvalId, params.approved);
          break;
        }
        case "approval.resolve": {
          const params = request.params as { approvalId: string; approved: boolean; response?: unknown; alwaysApprove?: boolean };
          await this.engine.resolveApproval(params.approvalId, params.approved, params.response ?? null, { alwaysApprove: params.alwaysApprove === true });
          result = { ok: true };
          break;
        }
        case "agent.command": {
          const params = request.params as { agentId: string; command: unknown };
          const command = AgentCommandSchema.parse(params.command);
          if (["steer", "fork", "reassign"].includes(command.type)) await this.refreshModelCatalog();
          result = await this.engine.commandAgent(params.agentId, command);
          break;
        }
        default: throw new Error(`Unknown RPC method '${request.method}'`);
      }
      return { id: request.id, result };
    } catch (error) {
      return { id: request.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } };
    }
  }
}
