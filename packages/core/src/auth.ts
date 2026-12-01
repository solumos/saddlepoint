import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_PROVIDER_AUTH_NAMES: Record<string, string> = {
  openai: "openai-api",
  anthropic: "anthropic-api",
  google: "google-api",
  openrouter: "openrouter-api",
  typesafe: "typesafe-api",
};

export function defaultAuthNameForProvider(provider: string): string | undefined {
  return DEFAULT_PROVIDER_AUTH_NAMES[provider];
}

function environmentName(authName: string): string {
  return authName.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
}

export async function resolveCredential(authName: string | undefined, provider: string): Promise<string | undefined> {
  const effectiveAuth = authName ?? defaultAuthNameForProvider(provider);
  const names = [
    effectiveAuth ? environmentName(effectiveAuth) : undefined,
    provider === "openai" ? "OPENAI_API_KEY" : undefined,
    provider === "anthropic" ? "ANTHROPIC_API_KEY" : undefined,
    provider === "google" ? "GEMINI_API_KEY" : undefined,
    provider === "google" ? "GOOGLE_API_KEY" : undefined,
    provider === "openrouter" ? "OPENROUTER_API_KEY" : undefined,
    provider === "typesafe" ? "TYPESAFE_API_KEY" : undefined,
  ].filter((name): name is string => Boolean(name));
  for (const name of names) {
    if (process.env[name]) return process.env[name];
  }
  if (process.platform !== "darwin" || !effectiveAuth) return undefined;
  try {
    const { stdout } = await execFileAsync("security", ["find-generic-password", "-s", `saddlepoint:${effectiveAuth}`, "-w"], {
      timeout: 5_000,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function storeCredential(authName: string, value: string): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Keychain credential storage is currently supported on macOS only");
  if (!authName.trim() || !value) throw new Error("Credential name and value are required");
  await execFileAsync("security", [
    "add-generic-password", "-U", "-s", `saddlepoint:${authName}`,
    "-a", process.env.USER ?? "saddlepoint", "-w", value,
  ], { timeout: 10_000 });
}

export async function deleteCredential(authName: string): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Keychain credential storage is currently supported on macOS only");
  await execFileAsync("security", ["delete-generic-password", "-s", `saddlepoint:${authName}`], { timeout: 10_000 });
}
