import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { lstat, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PermissionEnvelope } from "@saddlepoint/protocol";
import { agentProcessEnvironment } from "./executables.js";
import { assertToolAllowed, isWithin } from "./permissions.js";
import type { RuntimeToolDefinition } from "./providers/index.js";

const execFileAsync = promisify(execFile);

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let source = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        const after = normalized[i + 2];
        if (after === "/") { source += "(?:.*/)?"; i += 2; }
        else { source += ".*"; i += 1; }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else if (ch === "{") {
      const end = normalized.indexOf("}", i + 1);
      if (end > i + 1) {
        const parts = normalized.slice(i + 1, end).split(",").map((part) => part.replace(/[.+^$|()[\]\\]/g, "\\$&"));
        source += `(?:${parts.join("|")})`;
        i = end;
      } else {
        source += "\\{";
      }
    } else if (/[.+^$|()[\]\\]/.test(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  source += "$";
  return new RegExp(source);
}

async function walkFiles(
  root: string,
  base: string,
  options: { maxFiles: number; skipNodeModules: boolean; signal: AbortSignal },
  collected: Array<{ absolute: string; relative: string }> = [],
): Promise<Array<{ absolute: string; relative: string }>> {
  if (options.signal.aborted || collected.length >= options.maxFiles) return collected;
  let entries;
  try {
    entries = (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return collected;
  }
  for (const entry of entries) {
    if (options.signal.aborted || collected.length >= options.maxFiles) break;
    if (entry.name === ".git" || (options.skipNodeModules && entry.name === "node_modules")) continue;
    const absolute = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await walkFiles(absolute, base, options, collected);
    } else if (entry.isFile()) {
      collected.push({ absolute, relative: path.relative(base, absolute).split(path.sep).join("/") });
    }
  }
  return collected;
}

async function fallbackSearch(
  target: string,
  canonicalWorkspace: string,
  query: string,
  options: { glob?: string; literal: boolean; limit: number; signal: AbortSignal },
): Promise<Array<{ path: string; line: number; column: number; text: string }>> {
  const details = await stat(target);
  const files = details.isFile()
    ? [{ absolute: target, relative: path.relative(canonicalWorkspace, target).split(path.sep).join("/") }]
    : await walkFiles(target, canonicalWorkspace, { maxFiles: 4000, skipNodeModules: true, signal: options.signal });
  const globRegex = options.glob ? globToRegExp(options.glob.includes("/") ? options.glob : `**/${options.glob}`) : undefined;
  const matcher = options.literal ? undefined : new RegExp(query);
  const matches: Array<{ path: string; line: number; column: number; text: string }> = [];
  for (const file of files) {
    if (options.signal.aborted || matches.length >= options.limit) break;
    if (globRegex && !globRegex.test(file.relative)) continue;
    let fileStat;
    try { fileStat = await stat(file.absolute); } catch { continue; }
    if (fileStat.size > 10_000_000) continue;
    let raw: Buffer;
    try { raw = await readFile(file.absolute); } catch { continue; }
    if (raw.subarray(0, 8192).includes(0)) continue;
    const lines = raw.toString("utf8").split("\n");
    for (let idx = 0; idx < lines.length && matches.length < options.limit; idx += 1) {
      const lineText = lines[idx]!;
      let col = -1;
      if (options.literal) col = lineText.indexOf(query);
      else {
        const hit = matcher!.exec(lineText);
        if (hit) col = hit.index;
      }
      if (col >= 0) {
        matches.push({
          path: file.relative && !file.relative.startsWith("..") && !path.isAbsolute(file.relative) ? file.relative : file.absolute,
          line: idx + 1,
          column: col + 1,
          text: lineText.slice(0, 2_000),
        });
      }
    }
  }
  return matches;
}

function seatbeltLiteral(value: string): string {
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) throw new Error("Sandbox path contains an unsupported character");
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

function sandboxRule(effect: "allow" | "deny", operation: string, roots: string[]): string {
  if (roots.length === 0) return "";
  return `(${effect} ${operation} ${roots.map((root) => `(subpath ${seatbeltLiteral(path.resolve(root))})`).join(" ")})`;
}

function shellSandboxProfile(permission: PermissionEnvelope, temporaryDirectory: string): string {
  const home = os.homedir();
  const systemReadRoots = [
    "/System", "/usr", "/bin", "/sbin", "/dev", "/private/etc", "/Library/Apple", "/opt/homebrew", "/usr/local",
    path.join(home, ".bun"), path.join(home, ".asdf"), path.join(home, ".volta"), path.join(home, ".local", "bin"), path.join(home, ".cargo", "bin"),
  ];
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    sandboxRule("deny", "file-read-data", ["/Users", "/Volumes", path.dirname(temporaryDirectory)]),
    sandboxRule("allow", "file-read-data", [...systemReadRoots, ...permission.readPaths, temporaryDirectory]),
    sandboxRule("allow", "file-write*", [...permission.writePaths, temporaryDirectory]),
  ].filter(Boolean).join("\n");
}

async function executeShell(
  command: string,
  timeoutMs: number,
  context: ToolContext,
  sandboxMode: "required" | "disabled",
): Promise<{ stdout: string; stderr: string }> {
  const environment = agentProcessEnvironment(context.permission.allowSecrets);
  if (sandboxMode === "disabled") {
    return execFileAsync("/bin/sh", ["-c", command], {
      cwd: context.workspace,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      signal: context.signal,
      env: environment,
    });
  }
  if (process.platform !== "darwin") throw new Error("shell.exec requires an OS sandbox, but no supported adapter is available on this platform");
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-shell-"));
  try {
    const canonicalTemporaryDirectory = await realpath(temporaryDirectory);
    const canonicalPermission: PermissionEnvelope = {
      ...context.permission,
      readPaths: await Promise.all(context.permission.readPaths.map(canonicalRoot)),
      writePaths: await Promise.all(context.permission.writePaths.map(canonicalRoot)),
    };
    return await execFileAsync("/usr/bin/sandbox-exec", ["-p", shellSandboxProfile(canonicalPermission, canonicalTemporaryDirectory), "/bin/sh", "-c", command], {
      cwd: context.workspace,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      signal: context.signal,
      env: { ...environment, TMPDIR: canonicalTemporaryDirectory },
    });
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export interface ToolContext {
  workspace: string;
  permission: PermissionEnvelope;
  signal: AbortSignal;
  requestInput?(title: string, detail: Record<string, unknown>): Promise<unknown>;
}

export interface ToolEntry {
  definition: RuntimeToolDefinition;
  mutating: boolean;
  idempotent: boolean;
  externalSideEffect: boolean;
  destructive: boolean;
  risk: "read" | "workspace_write" | "command" | "external" | "destructive";
  execute(input: any, context: ToolContext): Promise<unknown>;
}

function pathInput(input: any, workspace: string): string {
  const candidate = path.resolve(workspace, String(input.path ?? "."));
  return candidate;
}

async function canonicalRoot(root: string): Promise<string> {
  try { return await realpath(root); } catch { return path.resolve(root); }
}

async function readableTarget(permission: PermissionEnvelope, candidate: string): Promise<string> {
  const resolved = await realpath(candidate);
  const roots = await Promise.all(permission.readPaths.map(canonicalRoot));
  if (!roots.some((root) => isWithin(root, resolved))) throw new Error(`Read path is outside permission envelope: ${candidate}`);
  return resolved;
}

async function writableTarget(permission: PermissionEnvelope, candidate: string): Promise<string> {
  const existing = await lstat(candidate).catch(() => null);
  if (existing?.isSymbolicLink()) throw new Error(`Refusing to write through a symbolic link: ${candidate}`);
  const resolved = existing ? await realpath(candidate) : path.join(await realpath(path.dirname(candidate)), path.basename(candidate));
  const roots = await Promise.all(permission.writePaths.map(canonicalRoot));
  if (!roots.some((root) => isWithin(root, resolved))) throw new Error(`Write path is outside permission envelope: ${candidate}`);
  return resolved;
}

function privateIp(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19));
  }
  if (isIP(address) === 6) {
    const normalized = address.toLowerCase();
    return normalized === "::" || normalized === "::1"
      || normalized.startsWith("fc") || normalized.startsWith("fd")
      || /^fe[89ab]/.test(normalized)
      || normalized.startsWith("ff")
      || normalized.startsWith("::ffff:") && privateIp(normalized.slice(7));
  }
  return true;
}

async function assertPublicUrl(url: URL, permission: PermissionEnvelope): Promise<void> {
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP(S) URLs are allowed");
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  const allowed = permission.networkHosts.includes("*") || permission.networkHosts.some((host) => host.toLowerCase() === hostname);
  if (!allowed) throw new Error(`Network host '${hostname}' is not permitted`);
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new Error(`Private network host '${hostname}' is not permitted`);
  }
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((item) => privateIp(item.address))) {
    throw new Error(`Private or unresolved network host '${hostname}' is not permitted`);
  }
}

async function fetchPublic(initial: URL, permission: PermissionEnvelope, signal: AbortSignal): Promise<Response> {
  let url = initial;
  for (let redirects = 0; redirects <= 10; redirects += 1) {
    await assertPublicUrl(url, permission);
    const response = await fetch(url, { signal, redirect: "manual", headers: { "user-agent": "Saddlepoint/0.1" } });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    if (redirects === 10) throw new Error("HTTP redirect limit exceeded");
    url = new URL(location, url);
  }
  throw new Error("HTTP redirect limit exceeded");
}

async function limitedText(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = Math.min(value.byteLength, limit - size);
    chunks.push(value.subarray(0, remaining));
    size += remaining;
    if (remaining < value.byteLength) await reader.cancel("Saddlepoint response size limit reached");
  }
  if (size >= limit) await reader.cancel("Saddlepoint response size limit reached").catch(() => undefined);
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

function decodeHtml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number.parseInt(code, 10)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function searchResultUrl(value: string): string {
  const decoded = decodeHtml(value);
  try {
    const parsed = new URL(decoded, "https://duckduckgo.com");
    return parsed.searchParams.get("uddg") ?? parsed.toString();
  } catch {
    return decoded;
  }
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

function boundedText(value: string, maxBytes = 200_000): { text: string; truncated: boolean; bytes: number } {
  const bytes = Buffer.byteLength(value);
  if (bytes <= maxBytes) return { text: value, truncated: false, bytes };
  return { text: Buffer.from(value).subarray(0, maxBytes).toString("utf8"), truncated: true, bytes };
}

export class ToolRegistry {
  private readonly entries = new Map<string, ToolEntry>();
  private toolConfig: Record<string, { enabled: boolean; sandbox?: "required" | "disabled" }> = {};
  private shellSandbox: "required" | "disabled" = "required";

  constructor() {
    this.registerBuiltins();
  }

  register(entry: ToolEntry): void {
    this.entries.set(entry.definition.name, entry);
  }

  configure(config: Record<string, { enabled: boolean; sandbox?: "required" | "disabled" }>): void {
    this.toolConfig = config;
    this.shellSandbox = config["shell.exec"]?.sandbox ?? config.shell?.sandbox ?? "required";
  }

  unregister(name: string): void {
    this.entries.delete(name);
  }

  unregisterPrefix(prefix: string): void {
    for (const name of this.entries.keys()) if (name.startsWith(prefix)) this.entries.delete(name);
  }

  definitions(permission: PermissionEnvelope): RuntimeToolDefinition[] {
    return [...this.entries.values()]
      .filter((entry) => {
        if (!this.enabled(entry.definition.name)) return false;
        try { assertToolAllowed(permission, entry.definition.name); return true; } catch { return false; }
      })
      .map((entry) => entry.definition);
  }

  catalog(): Array<Pick<ToolEntry, "definition" | "mutating" | "idempotent" | "externalSideEffect" | "destructive" | "risk"> & { enabled: boolean }> {
    return [...this.entries.values()].map((entry) => ({
      definition: entry.definition,
      mutating: entry.mutating,
      idempotent: entry.idempotent,
      externalSideEffect: entry.externalSideEffect,
      destructive: entry.destructive,
      risk: entry.risk,
      enabled: this.enabled(entry.definition.name),
    }));
  }

  get(name: string): ToolEntry | undefined {
    return this.enabled(name) ? this.entries.get(name) : undefined;
  }

  async execute(name: string, input: unknown, context: ToolContext): Promise<unknown> {
    assertToolAllowed(context.permission, name);
    if (!this.enabled(name)) throw new Error(`Tool '${name}' is disabled by harness configuration`);
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`Unknown tool '${name}'`);
    return entry.execute(input, context);
  }

  private enabled(name: string): boolean {
    const exact = this.toolConfig[name];
    if (exact) return exact.enabled;
    const group = this.toolConfig[name.split(".")[0] ?? name];
    return group?.enabled ?? true;
  }

  private registerBuiltins(): void {
    this.register({
      definition: { name: "filesystem.read", description: "Read a bounded UTF-8 line range. Continue with nextStartLine instead of loading a large file at once.", inputSchema: objectSchema({
        path: { type: "string" },
        startLine: { type: "integer", minimum: 1 },
        lineCount: { type: "integer", minimum: 1, maximum: 2000 },
        maxBytes: { type: "integer", minimum: 1, maximum: 1000000 },
      }, ["path"]) },
      mutating: false,
      idempotent: true,
      externalSideEffect: false,
      destructive: false,
      risk: "read",
      execute: async (input, context) => {
        const target = await readableTarget(context.permission, pathInput(input, context.workspace));
        const details = await stat(target);
        if (!details.isFile()) throw new Error(`Not a file: ${target}`);
        if (details.size > 50_000_000) throw new Error("File exceeds the 50 MB direct-read limit; use repository.search to locate a smaller range");
        const lines = (await readFile(target, "utf8")).split("\n");
        const startLine = Math.max(1, Math.floor(Number(input.startLine) || 1));
        const lineCount = Math.min(2000, Math.max(1, Math.floor(Number(input.lineCount) || 400)));
        const maxBytes = Math.min(1_000_000, Math.max(1, Math.floor(Number(input.maxBytes) || 200_000)));
        const selected = lines.slice(startLine - 1, startLine - 1 + lineCount).join("\n");
        const bounded = boundedText(selected, maxBytes);
        const consumedLines = bounded.text === selected ? Math.min(lineCount, Math.max(0, lines.length - startLine + 1)) : bounded.text.split("\n").length;
        const endLine = consumedLines === 0 ? startLine - 1 : startLine + consumedLines - 1;
        const truncated = bounded.truncated || endLine < lines.length;
        return { path: target, startLine, endLine, totalLines: lines.length, content: bounded.text, truncated, nextStartLine: truncated ? endLine + 1 : null };
      },
    });
    this.register({
      definition: { name: "filesystem.list", description: "List a bounded page of a permitted directory", inputSchema: objectSchema({
        path: { type: "string" }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 1000 },
      }) },
      mutating: false,
      idempotent: true,
      externalSideEffect: false,
      destructive: false,
      risk: "read",
      execute: async (input, context) => {
        const target = await readableTarget(context.permission, pathInput(input, context.workspace));
        const entries = (await readdir(target, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name));
        const offset = Math.max(0, Math.floor(Number(input.offset) || 0));
        const limit = Math.min(1000, Math.max(1, Math.floor(Number(input.limit) || 200)));
        return {
          path: target,
          entries: entries.slice(offset, offset + limit).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other" })),
          total: entries.length,
          offset,
          nextOffset: offset + limit < entries.length ? offset + limit : null,
        };
      },
    });
    this.register({
      definition: { name: "filesystem.glob", description: "Find files matching a glob pattern within a permitted directory (e.g. '**/*.ts', 'src/**/*.test.*')", inputSchema: objectSchema({
        pattern: { type: "string", minLength: 1 },
        path: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      }, ["pattern"]) },
      mutating: false,
      idempotent: true,
      externalSideEffect: false,
      destructive: false,
      risk: "read",
      execute: async (input, context) => {
        const target = await readableTarget(context.permission, pathInput(input, context.workspace));
        const canonicalWorkspace = await canonicalRoot(context.workspace);
        const limit = Math.min(500, Math.max(1, Math.floor(Number(input.limit) || 200)));
        const pattern = String(input.pattern).trim();
        const regex = globToRegExp(pattern.includes("/") ? pattern : `**/${pattern}`);
        const allFiles = await walkFiles(target, target, {
          maxFiles: 8000,
          skipNodeModules: !pattern.includes("node_modules"),
          signal: context.signal,
        });
        const matched: string[] = [];
        for (const file of allFiles) {
          if (!regex.test(file.relative)) continue;
          const relWorkspace = path.relative(canonicalWorkspace, file.absolute).split(path.sep).join("/");
          matched.push(relWorkspace && !relWorkspace.startsWith("..") && !path.isAbsolute(relWorkspace) ? relWorkspace : file.absolute);
          if (matched.length >= limit) break;
        }
        return { path: target, pattern, files: matched, truncated: matched.length >= limit, limit };
      },
    });
    this.register({
      definition: { name: "repository.search", description: "Search permitted repository text with ripgrep (or built-in fallback) and return bounded structured matches", inputSchema: objectSchema({
        query: { type: "string", minLength: 1 },
        path: { type: "string" },
        glob: { type: "string" },
        literal: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      }, ["query"]) },
      mutating: false,
      idempotent: true,
      externalSideEffect: false,
      destructive: false,
      risk: "read",
      execute: async (input, context) => {
        const target = await readableTarget(context.permission, pathInput(input, context.workspace));
        const canonicalWorkspace = await canonicalRoot(context.workspace);
        const details = await stat(target);
        const limit = Math.min(500, Math.max(1, Math.floor(Number(input.limit) || 100)));
        const args = ["--json", "--hidden", "--glob", "!.git", "--max-filesize", "10M"];
        if (input.literal !== false) args.push("--fixed-strings");
        if (typeof input.glob === "string" && input.glob.trim()) args.push("--glob", input.glob.trim());
        args.push(String(input.query), target);
        let stdout = "";
        try {
          ({ stdout } = await execFileAsync("rg", args, {
            cwd: details.isDirectory() ? target : path.dirname(target),
            signal: context.signal,
            maxBuffer: 5_000_000,
            env: agentProcessEnvironment(context.permission.allowSecrets),
          }));
        } catch (error) {
          const failure = error as Error & { code?: number | string; stdout?: string };
          if (failure.code === "ENOENT") {
            const matches = await fallbackSearch(target, canonicalWorkspace, String(input.query), {
              glob: typeof input.glob === "string" && input.glob.trim() ? input.glob.trim() : undefined,
              literal: input.literal !== false,
              limit,
              signal: context.signal,
            });
            return { query: input.query, path: target, matches, truncated: matches.length === limit, limit };
          }
          if (failure.code !== 1 && failure.code !== "1") throw error;
          stdout = failure.stdout ?? "";
        }
        const matches: Array<{ path: string; line: number; column: number; text: string }> = [];
        for (const line of stdout.split("\n")) {
          if (!line || matches.length >= limit) continue;
          const event = JSON.parse(line) as { type?: string; data?: any };
          if (event.type !== "match") continue;
          const data = event.data;
          const first = data.submatches?.[0];
          const absoluteMatchPath = String(data.path?.text ?? "");
          const relativeMatchPath = path.relative(canonicalWorkspace, absoluteMatchPath);
          matches.push({
            path: relativeMatchPath && !relativeMatchPath.startsWith("..") && !path.isAbsolute(relativeMatchPath) ? relativeMatchPath : absoluteMatchPath,
            line: Number(data.line_number ?? 0),
            column: Number(first?.start ?? 0) + 1,
            text: String(data.lines?.text ?? "").replace(/\n$/, "").slice(0, 2_000),
          });
        }
        return { query: input.query, path: target, matches, truncated: matches.length === limit, limit };
      },
    });
    this.register({
      definition: { name: "filesystem.write", description: "Write a UTF-8 file within the permitted workspace", inputSchema: objectSchema({ path: { type: "string" }, content: { type: "string" } }, ["path", "content"]) },
      mutating: true,
      idempotent: true,
      externalSideEffect: false,
      destructive: false,
      risk: "workspace_write",
      execute: async (input, context) => {
        const target = await writableTarget(context.permission, pathInput(input, context.workspace));
        await writeFile(target, String(input.content), "utf8");
        return { path: target, bytes: Buffer.byteLength(String(input.content)) };
      },
    });
    this.register({
      definition: { name: "filesystem.replace", description: "Apply an exact, reviewable text replacement without rewriting unrelated file content", inputSchema: objectSchema({
        path: { type: "string" }, oldText: { type: "string", minLength: 1 }, newText: { type: "string" }, replaceAll: { type: "boolean" },
      }, ["path", "oldText", "newText"]) },
      mutating: true,
      idempotent: true,
      externalSideEffect: false,
      destructive: false,
      risk: "workspace_write",
      execute: async (input, context) => {
        const candidate = pathInput(input, context.workspace);
        const readable = await readableTarget(context.permission, candidate);
        const target = await writableTarget(context.permission, candidate);
        const content = await readFile(readable, "utf8");
        const oldText = String(input.oldText);
        const newText = String(input.newText);
        const occurrences = content.split(oldText).length - 1;
        if (occurrences === 0) {
          if (newText && content.includes(newText)) return { path: target, replacements: 0, alreadyApplied: true };
          throw new Error("Exact replacement text was not found");
        }
        if (!input.replaceAll && occurrences !== 1) throw new Error(`Exact replacement is ambiguous: found ${occurrences} occurrences`);
        const updated = input.replaceAll ? content.split(oldText).join(newText) : content.replace(oldText, newText);
        await writeFile(target, updated, "utf8");
        return { path: target, replacements: input.replaceAll ? occurrences : 1, alreadyApplied: false };
      },
    });
    this.register({
      definition: { name: "shell.exec", description: "Execute a shell command in the agent workspace", inputSchema: objectSchema({ command: { type: "string" }, timeoutMs: { type: "number" } }, ["command"]) },
      mutating: true,
      idempotent: false,
      externalSideEffect: false,
      destructive: false,
      risk: "command",
      execute: async (input, context) => {
        const { stdout, stderr } = await executeShell(
          String(input.command),
          Math.min(Number(input.timeoutMs ?? 120_000), 600_000),
          context,
          this.shellSandbox,
        );
        const out = boundedText(stdout, 500_000);
        const err = boundedText(stderr, 200_000);
        return { stdout: out.text, stderr: err.text, truncated: out.truncated || err.truncated, stdoutBytes: out.bytes, stderrBytes: err.bytes };
      },
    });
    for (const [name, args, mutating] of [
      ["git.status", ["status", "--short", "--branch"], false],
      ["git.diff", ["diff", "--"], false],
    ] as const) {
      this.register({
        definition: { name, description: `Run ${name.replace(".", " ")}`, inputSchema: objectSchema({}) },
        mutating,
        idempotent: true,
        externalSideEffect: false,
        destructive: false,
        risk: "read",
        execute: async (_input, context) => {
          const { stdout, stderr } = await execFileAsync("git", [...args], {
            cwd: context.workspace,
            signal: context.signal,
            env: agentProcessEnvironment(context.permission.allowSecrets),
          });
          const out = boundedText(stdout, 500_000);
          const err = boundedText(stderr, 200_000);
          return { stdout: out.text, stderr: err.text, truncated: out.truncated || err.truncated, stdoutBytes: out.bytes, stderrBytes: err.bytes };
        },
      });
    }
    this.register({
      definition: { name: "web.fetch", description: "Fetch a public HTTP(S) page", inputSchema: objectSchema({ url: { type: "string" }, maxBytes: { type: "number" } }, ["url"]) },
      mutating: false,
      idempotent: true,
      externalSideEffect: false,
      destructive: false,
      risk: "read",
      execute: async (input, context) => {
        const url = new URL(String(input.url));
        const response = await fetchPublic(url, context.permission, context.signal);
        if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
        const requestedMax = Number(input.maxBytes ?? 1_000_000);
        const max = Number.isFinite(requestedMax) ? Math.max(1, Math.min(requestedMax, 5_000_000)) : 1_000_000;
        const text = await limitedText(response, max);
        return { url: response.url, status: response.status, contentType: response.headers.get("content-type"), text, truncated: Buffer.byteLength(text) >= max, maxBytes: max };
      },
    });
    this.register({
      definition: { name: "web.search", description: "Search the web through DuckDuckGo's HTML endpoint", inputSchema: objectSchema({ query: { type: "string" }, limit: { type: "number" } }, ["query"]) },
      mutating: false,
      idempotent: true,
      externalSideEffect: false,
      destructive: false,
      risk: "read",
      execute: async (input, context) => {
        const allowed = context.permission.networkHosts.includes("*") || context.permission.networkHosts.includes("html.duckduckgo.com");
        if (!allowed) throw new Error("Web search network access is not permitted");
        const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(String(input.query))}`;
        const response = await fetch(url, { signal: context.signal, headers: { "user-agent": "Saddlepoint/0.1" } });
        if (!response.ok) throw new Error(`Search failed with HTTP ${response.status}`);
        const html = await response.text();
        const results: Array<{ title: string; url: string }> = [];
        const regex = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>(.*?)<\/a>/g;
        const requestedLimit = Number(input.limit ?? 8);
        const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(Math.floor(requestedLimit), 20)) : 8;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(html)) && results.length < limit) {
          results.push({
            title: decodeHtml((match[2] ?? "").replace(/<[^>]+>/g, "")),
            url: searchResultUrl(match[1] ?? ""),
          });
        }
        return { query: input.query, results };
      },
    });
  }
}
