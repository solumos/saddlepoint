import type {
  CapabilityCatalog,
  McpConnectionSummary,
  ToolSummary,
} from "@saddlepoint/protocol";
import type { SaddlepointConfig } from "./config.js";
import type { McpManager, McpServerStatus } from "./mcp.js";
import type { SkillRegistry } from "./skills.js";
import type { ToolRegistry } from "./tools.js";

interface NormalizedCapabilityCatalogRequest {
  query: string;
  includeDisabled: boolean;
  offset: number;
  limit: number;
}

function serverForTool(name: string, servers: string[]): string | undefined {
  return servers
    .sort((left, right) => right.length - left.length)
    .find((server) => name.startsWith(`mcp.${server}.`));
}

function summarizeTool(
  entry: ReturnType<ToolRegistry["catalog"]>[number],
  mcpServers: string[],
): ToolSummary {
  const mcpServer = entry.definition.name.startsWith("mcp.")
    ? serverForTool(entry.definition.name, [...mcpServers])
    : undefined;
  return {
    name: entry.definition.name,
    description: entry.definition.description,
    source: mcpServer ? "mcp" : "builtin",
    enabled: entry.enabled,
    risk: entry.risk,
    mutating: entry.mutating,
    idempotent: entry.idempotent,
    externalSideEffect: entry.externalSideEffect,
    destructive: entry.destructive,
    inputSchema: entry.definition.inputSchema,
    ...(mcpServer ? { mcpServer } : {}),
  };
}

function summarizeConnection(
  server: string,
  config: SaddlepointConfig["mcpServers"][string],
  current?: McpServerStatus,
): McpConnectionSummary {
  const catalog = current
    ? {
      tools: current.tools,
      resources: current.resources,
      resourceTemplates: current.resourceTemplates,
      prompts: current.prompts,
    }
    : { tools: 0, resources: 0, resourceTemplates: 0, prompts: 0 };
  return {
    server,
    transport: config.transport ?? "stdio",
    enabled: config.enabled,
    status: config.enabled ? (current?.status ?? "disconnected") : "disabled",
    catalog,
    attempts: current?.attempts ?? 0,
    ...(current?.error ? { error: current.error } : {}),
    ...(current?.serverInfo ? { serverInfo: current.serverInfo } : {}),
    ...(current?.protocolEra ? { protocolEra: current.protocolEra } : {}),
  };
}

export function buildCapabilityCatalog(
  config: SaddlepointConfig,
  skills: SkillRegistry,
  tools: ToolRegistry,
  mcp: McpManager,
  request: NormalizedCapabilityCatalogRequest,
): CapabilityCatalog {
  const query = request.query.trim().toLowerCase();
  const matches = (...values: Array<string | undefined>): boolean => !query
    || values.some((value) => value?.toLowerCase().includes(query));

  const skillSummaries = skills.summaries({ query: request.query, includeShadowed: true });
  const skillIssues = skills.issues()
    .filter((issue) => matches(issue.path, issue.error, issue.source, issue.scope));

  const serverNames = Object.keys(config.mcpServers);
  const toolMatches = tools.catalog()
    .map((entry) => summarizeTool(entry, serverNames))
    .filter((tool) => request.includeDisabled || tool.enabled)
    .filter((tool) => matches(tool.name, tool.description, tool.source, tool.mcpServer))
    .sort((left, right) => left.name.localeCompare(right.name));
  const offset = Math.min(request.offset, toolMatches.length);
  const selectedTools = toolMatches.slice(offset, offset + request.limit);

  const currentConnections = new Map(mcp.list().map((status) => [status.server, status]));
  const mcpConnections = Object.entries(config.mcpServers)
    .map(([server, serverConfig]) => summarizeConnection(server, serverConfig, currentConnections.get(server)))
    .filter((connection) => request.includeDisabled || connection.enabled)
    .filter((connection) => matches(connection.server, connection.transport, connection.status))
    .sort((left, right) => left.server.localeCompare(right.server));

  return {
    skills: skillSummaries,
    skillIssues,
    tools: selectedTools,
    mcpConnections,
    totalTools: toolMatches.length,
    offset,
    nextToolOffset: offset + request.limit < toolMatches.length ? offset + request.limit : null,
    generatedAt: new Date().toISOString(),
  };
}
