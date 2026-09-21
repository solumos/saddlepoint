import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LocalMcpToolScaffoldInput, LocalMcpToolScaffoldResult } from "@saddlepoint/protocol";
import { isWithin } from "./permissions.js";

function validateInput(input: LocalMcpToolScaffoldInput): LocalMcpToolScaffoldInput {
  const slug = input.slug.trim();
  const toolName = input.toolName.trim();
  const description = input.description.trim();
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(slug)) {
    throw new Error("Local tool slug must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens");
  }
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(toolName)) {
    throw new Error("Tool name must start with a letter and contain only letters, numbers, underscores, and hyphens");
  }
  if (!description || description.length > 500) throw new Error("Tool description must contain 1 to 500 characters");
  return { slug, toolName, description };
}

async function atomicWrite(file: string, content: string): Promise<void> {
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
  await rename(temporary, file);
}

function serverSource(toolName: string, description: string): string {
  const encodedName = JSON.stringify(toolName);
  const encodedDescription = JSON.stringify(description);
  return `import readline from "node:readline";

const TOOL_NAME = ${encodedName};
const TOOL_DESCRIPTION = ${encodedDescription};
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}

function fail(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\\n");
}

lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); }
  catch { return; }
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    respond(message.id, {
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: TOOL_NAME, version: "0.1.0" },
    });
    return;
  }
  if (message.method === "ping") { respond(message.id, {}); return; }
  if (message.method === "tools/list") {
    respond(message.id, { tools: [{
      name: TOOL_NAME,
      description: TOOL_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "Text to process" } },
        required: ["text"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }] });
    return;
  }
  if (message.method === "tools/call") {
    if (message.params?.name !== TOOL_NAME) { fail(message.id, -32602, "Unknown tool"); return; }
    // Replace this example implementation with the local operation your tool should perform.
    const text = String(message.params?.arguments?.text ?? "");
    respond(message.id, { content: [{ type: "text", text }] });
    return;
  }
  fail(message.id, -32601, "Method not found");
});
`;
}

export async function scaffoldLocalMcpTool(
  workspace: string,
  rawInput: LocalMcpToolScaffoldInput,
): Promise<LocalMcpToolScaffoldResult> {
  const input = validateInput(rawInput);
  const canonicalWorkspace = await realpath(path.resolve(workspace));
  const toolsRoot = path.join(canonicalWorkspace, ".saddlepoint", "tools");
  await mkdir(toolsRoot, { recursive: true, mode: 0o700 });
  const canonicalToolsRoot = await realpath(toolsRoot);
  if (!isWithin(canonicalWorkspace, canonicalToolsRoot)) throw new Error("Local tools directory resolves outside the workspace");

  const directory = path.join(canonicalToolsRoot, input.slug);
  if (!isWithin(canonicalToolsRoot, directory)) throw new Error("Local tool path resolves outside the tools directory");
  await mkdir(directory, { mode: 0o700 });
  try {
    const entrypoint = path.join(directory, "server.mjs");
    await atomicWrite(entrypoint, serverSource(input.toolName, input.description));
    await atomicWrite(path.join(directory, "README.md"), `# ${input.toolName}\n\n${input.description}\n\nEdit \`server.mjs\` to implement the tool, then reconnect the provider in Saddlepoint.\n`);
    return {
      serverName: input.slug,
      directory,
      entrypoint,
      config: {
        transport: "stdio",
        command: process.execPath,
        args: [entrypoint],
        env: {},
        cwd: directory,
        enabled: true,
        reconnect: true,
      },
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
