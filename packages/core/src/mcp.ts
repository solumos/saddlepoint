import {
  Client,
  ClientCredentialsProvider,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type CacheEntry,
  type CacheKey,
  type ResponseCacheStore,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { SaddlepointConfig } from "./config.js";
import type { StateStore } from "./store.js";
import type { ToolContext, ToolRegistry } from "./tools.js";

type McpServerConfig = SaddlepointConfig["mcpServers"][string];

export interface McpServerStatus {
  server: string;
  transport: "stdio" | "streamable-http" | "sse";
  status: "connecting" | "connected" | "disconnected" | "error";
  tools: number;
  resources: number;
  resourceTemplates: number;
  prompts: number;
  attempts: number;
  error?: string;
  serverInfo?: { name: string; version: string };
  protocolEra?: "modern" | "legacy";
}

interface McpConnection {
  config: McpServerConfig;
  client?: Client;
  status: McpServerStatus;
  resources: unknown[];
  resourceTemplates: unknown[];
  prompts: unknown[];
  reconnectTimer?: ReturnType<typeof setTimeout>;
  generation: number;
  callQueue: Promise<void>;
  activeContext?: ToolContext;
}

class DurableMcpResponseCache implements ResponseCacheStore {
  constructor(private readonly store: StateStore) {}
  private key(key: CacheKey): string { return JSON.stringify([key.method, key.params ?? "", key.partition ?? ""]); }
  get(key: CacheKey): CacheEntry | undefined { return this.store.getMcpCache(this.key(key)); }
  set(key: CacheKey, entry: { value: string; expiresAt?: number; scope?: "public" | "private" }): number {
    return this.store.setMcpCache(this.key(key), key.method, entry);
  }
  delete(key: CacheKey): void { this.store.deleteMcpCache(this.key(key)); }
  evict(method: string): void { this.store.evictMcpCache(method); }
  clear(): void { this.store.evictMcpCache(); }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function expandEnvironment(value: string): string {
  return value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_match, name: string) => process.env[name] ?? "");
}

export class McpManager {
  private readonly connections = new Map<string, McpConnection>();
  private registry?: ToolRegistry;
  private closed = false;
  private readonly responseCache: DurableMcpResponseCache;

  constructor(store: StateStore) {
    this.responseCache = new DurableMcpResponseCache(store);
  }

  async initialize(config: SaddlepointConfig, registry: ToolRegistry): Promise<Array<{ server: string; tools: number; error?: string }>> {
    await this.close();
    this.closed = false;
    this.registry = registry;
    const enabled = Object.entries(config.mcpServers).filter(([, server]) => server.enabled);
    return Promise.all(enabled.map(async ([name, server]) => {
      const connection: McpConnection = {
        config: server,
        status: {
          server: name,
          transport: server.transport ?? "stdio",
          status: "connecting",
          tools: 0,
          resources: 0,
          resourceTemplates: 0,
          prompts: 0,
          attempts: 0,
        },
        resources: [],
        resourceTemplates: [],
        prompts: [],
        generation: 0,
        callQueue: Promise.resolve(),
      };
      this.connections.set(name, connection);
      try {
        await this.connect(name, connection);
        return { server: name, tools: connection.status.tools };
      } catch (error) {
        return { server: name, tools: 0, error: errorText(error) };
      }
    }));
  }

  list(): McpServerStatus[] {
    return [...this.connections.values()].map((connection) => ({ ...connection.status }));
  }

  async reconnect(name: string): Promise<McpServerStatus> {
    const connection = this.requireConnection(name);
    if (connection.reconnectTimer) clearTimeout(connection.reconnectTimer);
    connection.reconnectTimer = undefined;
    connection.generation += 1;
    await connection.client?.close().catch(() => undefined);
    connection.client = undefined;
    await this.connect(name, connection);
    return { ...connection.status };
  }

  async listResources(name: string): Promise<unknown[]> {
    const connection = this.requireConnection(name);
    await this.refreshCatalogs(connection);
    return [...connection.resources];
  }

  async listResourceTemplates(name: string): Promise<unknown[]> {
    const connection = this.requireConnection(name);
    await this.refreshCatalogs(connection);
    return [...connection.resourceTemplates];
  }

  async listPrompts(name: string): Promise<unknown[]> {
    const connection = this.requireConnection(name);
    await this.refreshCatalogs(connection);
    return [...connection.prompts];
  }

  async readResource(name: string, uri: string, signal?: AbortSignal): Promise<unknown> {
    return this.requireClient(name).readResource({ uri }, { signal });
  }

  async getPrompt(name: string, prompt: string, args: Record<string, string> = {}, signal?: AbortSignal): Promise<unknown> {
    return this.requireClient(name).getPrompt({ name: prompt, arguments: args }, { signal });
  }

  async close(): Promise<void> {
    this.closed = true;
    const closing: Promise<unknown>[] = [];
    for (const [name, connection] of this.connections) {
      if (connection.reconnectTimer) clearTimeout(connection.reconnectTimer);
      connection.generation += 1;
      if (connection.client) closing.push(connection.client.close().catch(() => undefined));
      this.registry?.unregisterPrefix(`mcp.${name}.`);
    }
    this.connections.clear();
    await Promise.all(closing);
  }

  private async connect(name: string, connection: McpConnection): Promise<void> {
    const generation = ++connection.generation;
    connection.status = { ...connection.status, status: "connecting", attempts: connection.status.attempts + 1, error: undefined };
    const client = new Client({ name: "saddlepoint", version: "0.1.0" }, {
      capabilities: { elicitation: { form: {}, url: {} }, roots: { listChanged: false } },
      versionNegotiation: { mode: "auto", probe: { timeoutMs: 2_000, maxRetries: 0 } },
      inputRequired: { autoFulfill: true, maxRounds: 10 },
      responseCacheStore: this.responseCache,
      cachePartition: name,
      defaultCacheTtlMs: 0,
      listMaxPages: 64,
      listChanged: {
        tools: { onChanged: (error, tools) => {
          if (error) connection.status = { ...connection.status, error: error.message };
          else if (tools) this.registerTools(name, connection, tools as any[]);
        } },
        resources: { onChanged: (error, resources) => {
          if (error) connection.status = { ...connection.status, error: error.message };
          else if (resources) {
            connection.resources = resources;
            connection.status = { ...connection.status, resources: resources.length };
          }
        } },
        prompts: { onChanged: (error, prompts) => {
          if (error) connection.status = { ...connection.status, error: error.message };
          else if (prompts) {
            connection.prompts = prompts;
            connection.status = { ...connection.status, prompts: prompts.length };
          }
        } },
      },
    });
    client.setRequestHandler("elicitation/create", async (request) => {
      const context = connection.activeContext;
      if (!context?.requestInput) return { action: "decline" as const };
      const response = await context.requestInput(`MCP '${name}' requests input`, {
        server: name,
        request: request.params as unknown as Record<string, unknown>,
      });
      if (response === null || response === undefined || response === false) return { action: "decline" as const };
      if (typeof response === "object" && !Array.isArray(response) && "action" in response) return response as any;
      const content = typeof response === "object" && !Array.isArray(response)
        ? ((response as Record<string, unknown>).answers ?? response)
        : { value: response };
      return { action: "accept" as const, content: content as Record<string, unknown> };
    });
    client.setRequestHandler("roots/list", async () => {
      const roots = connection.activeContext?.permission.readPaths ?? [];
      return { roots: roots.map((root) => ({ uri: pathToFileURL(root).toString(), name: path.basename(root) || root })) };
    });
    client.onclose = () => {
      if (this.closed || generation !== connection.generation) return;
      connection.client = undefined;
      connection.status = { ...connection.status, status: "disconnected", error: "Connection closed" };
      if (connection.config.reconnect) this.scheduleReconnect(name, connection);
    };
    client.onerror = (error) => {
      if (generation === connection.generation) connection.status = { ...connection.status, error: error.message };
    };
    connection.client = client;
    try {
      const config = connection.config;
      if ("command" in config) {
        await client.connect(new StdioClientTransport({
          command: config.command,
          args: config.args,
          env: Object.fromEntries(Object.entries(config.env).map(([key, value]) => [key, expandEnvironment(value)])),
          cwd: config.cwd,
          stderr: "pipe",
        }));
      } else if (config.transport === "streamable-http") {
        const oauth = config.oauth;
        const clientSecret = oauth ? process.env[oauth.clientSecretEnv] : undefined;
        if (oauth && !clientSecret) throw new Error(`MCP OAuth secret environment variable '${oauth.clientSecretEnv}' is not set`);
        await client.connect(new StreamableHTTPClientTransport(new URL(config.url), {
          authProvider: oauth ? new ClientCredentialsProvider({
            clientId: oauth.clientId,
            clientSecret: clientSecret!,
            scope: oauth.scope,
            clientName: "Saddlepoint",
            expectedIssuer: oauth.expectedIssuer,
          }) : undefined,
          onInsufficientScope: oauth ? "throw" : undefined,
          requestInit: { headers: Object.fromEntries(Object.entries(config.headers).map(([key, value]) => [key, expandEnvironment(value)])) },
          reconnectionOptions: {
            initialReconnectionDelay: 500,
            maxReconnectionDelay: 30_000,
            reconnectionDelayGrowFactor: 1.7,
            maxRetries: 5,
          },
        }));
      } else if (config.transport === "sse") {
        await client.connect(new SSEClientTransport(new URL(config.url), {
          requestInit: { headers: Object.fromEntries(Object.entries(config.headers).map(([key, value]) => [key, expandEnvironment(value)])) },
        }));
      }
      if (generation !== connection.generation) return;
      const info = client.getServerVersion();
      connection.status = {
        ...connection.status,
        status: "connected",
        protocolEra: client.getProtocolEra(),
        ...(info ? { serverInfo: { name: info.name, version: info.version } } : {}),
      };
      await Promise.all([this.refreshTools(name, connection), this.refreshCatalogs(connection)]);
    } catch (error) {
      if (generation === connection.generation) {
        connection.status = { ...connection.status, status: "error", error: errorText(error) };
        connection.client = undefined;
        if (connection.config.reconnect) this.scheduleReconnect(name, connection);
      }
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  private async refreshTools(name: string, connection: McpConnection): Promise<void> {
    const client = this.requireClient(name);
    const page = await client.listTools(undefined, { cacheMode: "refresh" });
    this.registerTools(name, connection, page.tools);
  }

  private registerTools(name: string, connection: McpConnection, tools: any[]): void {
    this.registry?.unregisterPrefix(`mcp.${name}.`);
    for (const tool of tools) {
      this.registry?.register({
        definition: {
          name: `mcp.${name}.${tool.name}`,
          description: tool.description ?? `MCP tool ${tool.name} from ${name}`,
          inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
        },
        mutating: tool.annotations?.readOnlyHint !== true,
        idempotent: tool.annotations?.readOnlyHint === true || tool.annotations?.idempotentHint === true,
        externalSideEffect: tool.annotations?.readOnlyHint !== true && tool.annotations?.openWorldHint !== false,
        destructive: tool.annotations?.destructiveHint === true,
        risk: tool.annotations?.readOnlyHint === true
          ? "read"
          : tool.annotations?.destructiveHint === true
            ? "destructive"
            : "external",
        execute: async (input, context) => this.withInteractionContext(connection, context, () => this.requireClient(name).callTool(
          { name: tool.name, arguments: input as Record<string, unknown> },
          { signal: context.signal, resetTimeoutOnProgress: true, maxTotalTimeout: 10 * 60_000 },
        )),
      });
    }
    connection.status = { ...connection.status, tools: tools.length };
  }

  private async refreshCatalogs(connection: McpConnection): Promise<void> {
    const client = connection.client;
    if (!client || connection.status.status !== "connected") return;
    const capabilities = client.getServerCapabilities();
    if (capabilities?.resources) {
      connection.resources = (await client.listResources(undefined, { cacheMode: "refresh" })).resources;
      connection.resourceTemplates = (await client.listResourceTemplates(undefined, { cacheMode: "refresh" })).resourceTemplates;
    }
    if (capabilities?.prompts) {
      connection.prompts = (await client.listPrompts(undefined, { cacheMode: "refresh" })).prompts;
    }
    connection.status = {
      ...connection.status,
      resources: connection.resources.length,
      resourceTemplates: connection.resourceTemplates.length,
      prompts: connection.prompts.length,
    };
  }

  private scheduleReconnect(name: string, connection: McpConnection): void {
    if (this.closed || connection.reconnectTimer) return;
    const delay = Math.min(30_000, 500 * (2 ** Math.min(connection.status.attempts, 6)));
    connection.reconnectTimer = setTimeout(() => {
      connection.reconnectTimer = undefined;
      void this.connect(name, connection).catch(() => undefined);
    }, delay);
    connection.reconnectTimer.unref?.();
  }

  private withInteractionContext<T>(connection: McpConnection, context: ToolContext, operation: () => Promise<T>): Promise<T> {
    const execution = connection.callQueue.catch(() => undefined).then(async () => {
      if (context.signal.aborted) throw context.signal.reason ?? new Error("MCP tool call cancelled");
      connection.activeContext = context;
      try { return await operation(); }
      finally { connection.activeContext = undefined; }
    });
    connection.callQueue = execution.then(() => undefined, () => undefined);
    return execution;
  }

  private requireConnection(name: string): McpConnection {
    const connection = this.connections.get(name);
    if (!connection) throw new Error(`Unknown MCP server '${name}'`);
    return connection;
  }

  private requireClient(name: string): Client {
    const connection = this.requireConnection(name);
    if (!connection.client || connection.status.status !== "connected") throw new Error(`MCP server '${name}' is not connected`);
    return connection.client;
  }
}
