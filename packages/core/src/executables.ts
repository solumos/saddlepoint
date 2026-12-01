import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

function executable(candidate: string): boolean {
  if (!existsSync(candidate)) return false;
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve user-installed provider CLIs even when Saddlepoint was launched from
 * Finder, where macOS supplies a much smaller PATH than an interactive shell.
 */
export function findExecutable(name: string): string | null {
  const override = process.env[`SADDLEPOINT_${name.toUpperCase()}_BIN`]
    ?? process.env[`${name.toUpperCase()}_BIN`];
  if (override) {
    const absolute = path.resolve(override);
    if (!executable(absolute)) throw new Error(`${name} executable override is not executable: ${absolute}`);
    return absolute;
  }

  const home = os.homedir();
  const candidates = [
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((directory) => path.join(directory, name)),
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    path.join(home, ".local", "bin", name),
    path.join(home, ".claude", "local", name),
    path.join(home, ".asdf", "shims", name),
    path.join(home, ".volta", "bin", name),
    path.join(home, ".bun", "bin", name),
  ];
  return candidates.find(executable) ?? null;
}

export function resolveExecutable(name: string): string {
  return findExecutable(name) ?? name;
}

/** Resolve the SDK-matched native Claude binary, including electron-builder's asar-unpacked location. */
export function resolveClaudeAgentExecutable(): string {
  const platform = process.platform === "win32" ? "win32" : process.platform;
  const architecture = process.arch === "arm64" ? "arm64" : "x64";
  const packages = [
    `@anthropic-ai/claude-agent-sdk-${platform}-${architecture}`,
    `@anthropic-ai/claude-agent-sdk-${platform}-${architecture}-musl`,
  ];
  try {
    const localRequire = createRequire(import.meta.url);
    const sdkRequire = createRequire(localRequire.resolve("@anthropic-ai/claude-agent-sdk"));
    for (const packageName of packages) {
      try {
        const packageJson = sdkRequire.resolve(`${packageName}/package.json`);
        const packaged = packageJson.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
        const candidate = path.join(path.dirname(packaged), process.platform === "win32" ? "claude.exe" : "claude");
        if (executable(candidate)) return candidate;
      } catch {
        // Try the next platform package or the user's Claude installation.
      }
    }
  } catch {
    // The SDK package itself is unavailable; fall back to the regular resolver.
  }
  return resolveExecutable("claude");
}

export function providerCliEnvironment(): NodeJS.ProcessEnv {
  const home = os.homedir();
  const additions = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local"),
    path.join(home, ".asdf", "shims"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".bun", "bin"),
  ];
  const current = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  return { ...process.env, PATH: [...new Set([...additions, ...current])].join(path.delimiter) };
}

const SAFE_AGENT_ENVIRONMENT = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "__CF_USER_TEXT_ENCODING",
] as const;

/**
 * Build an environment for a model-controlled process. Provider discovery and
 * login use providerCliEnvironment; agent runtimes and tools get this narrower
 * view so daemon credentials are absent unless the Session explicitly grants
 * their environment-variable names through allowSecrets.
 */
export function agentProcessEnvironment(
  allowSecrets: string[] = [],
  additions: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const source = providerCliEnvironment();
  const environment: NodeJS.ProcessEnv = { PATH: source.PATH };
  for (const name of SAFE_AGENT_ENVIRONMENT) {
    if (source[name] !== undefined) environment[name] = source[name];
  }
  for (const name of allowSecrets) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid secret environment variable name '${name}'`);
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  for (const [name, value] of Object.entries(additions)) {
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

/** Protect imported CLI credential stores without depending on a particular harness. */
export function credentialDirectories(home = os.homedir()): string[] {
  return readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink())
      && existsSync(path.join(home, entry.name, "auth.json")))
    .map((entry) => path.join(home, entry.name));
}
