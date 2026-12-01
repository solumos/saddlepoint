import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  ProviderAccountManager,
  claudeLoginScript,
  geminiLoginScript,
  parseClaudeAuthStatusOutput,
  readGeminiCliAuthStatus,
} from "../src/index.js";

const temporary: string[] = [];

async function waitForRemoval(file: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try { await readFile(file); } catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Temporary Claude login file was not removed: ${file}`);
}

afterEach(async () => {
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("provider accounts", () => {
  it("parses Claude's documented logged-out status without treating exit code 1 as malformed", () => {
    expect(parseClaudeAuthStatusOutput('{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}')).toMatchObject({
      loggedIn: false,
      authMethod: "none",
      apiProvider: "firstParty",
    });
    expect(() => parseClaudeAuthStatusOutput('{"authMethod":"none"}')).toThrow("did not include loggedIn");
  });

  it("quotes the official Claude CLI path in the Terminal login script", () => {
    const script = claudeLoginScript("/Applications/Claude's CLI/claude");
    expect(script).toContain("exec '/Applications/Claude'\"'\"'s CLI/claude' auth login --claudeai");
    expect(script).not.toContain("/usr/bin/script");
  });

  it("opens the official Claude login in Terminal, observes authentication, and cleans up", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-provider-account-test-"));
    temporary.push(workspace);
    const statuses = [
      { loggedIn: false, authMethod: "none" },
      { loggedIn: true, authMethod: "claude.ai", email: "connected@example.test" },
    ];
    let commandFile = "";
    let command = "";
    let complete!: () => void;
    const completed = new Promise<void>((resolve) => { complete = resolve; });
    const events: Array<{ success: boolean; error: string | null; output?: string }> = [];
    const manager = new ProviderAccountManager(DEFAULT_CONFIG, workspace, {
      platform: "darwin",
      claudeExecutable: "/Applications/Claude's CLI/claude",
      claudeLoginPollMs: 5,
      claudeAuthStatus: async () => statuses.shift() ?? { loggedIn: true, authMethod: "claude.ai" },
      openClaudeLogin: async (file) => {
        commandFile = file;
        command = await readFile(file, "utf8");
      },
    });

    const result = await manager.startClaudeLogin((event) => {
      events.push(event);
      if (event.success) complete();
    });
    await completed;

    expect(result).toMatchObject({ provider: "anthropic", runtime: "claude", method: "cli-browser" });
    expect(command).toContain("auth login --claudeai");
    expect(events).toEqual([
      expect.objectContaining({ success: false, error: null, output: expect.stringContaining("Terminal") }),
      expect.objectContaining({ success: true, error: null }),
    ]);
    await waitForRemoval(commandFile);
    manager.close();
  });

  it("reads Gemini CLI OAuth status without exposing token material and supports logout", async () => {
    const geminiDir = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-gemini-auth-test-"));
    temporary.push(geminiDir);
    expect(await readGeminiCliAuthStatus(geminiDir)).toEqual({ loggedIn: false });

    await writeFile(path.join(geminiDir, "oauth_creds.json"), JSON.stringify({
      access_token: "secret-access-token",
      refresh_token: "secret-refresh-token",
    }));
    await writeFile(path.join(geminiDir, "google_accounts.json"), JSON.stringify({ active: "user@example.test" }));
    await writeFile(path.join(geminiDir, "settings.json"), JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }));

    const status = await readGeminiCliAuthStatus(geminiDir);
    expect(status).toEqual({
      loggedIn: true,
      authMethod: "oauth-personal",
      email: "user@example.test",
    });
    expect(JSON.stringify(status)).not.toContain("secret-");

    const manager = new ProviderAccountManager(DEFAULT_CONFIG, geminiDir, { geminiConfigDir: geminiDir });
    await manager.logoutGemini();
    expect(await readGeminiCliAuthStatus(geminiDir)).toEqual({ loggedIn: false });
    manager.close();
  });

  it("opens the official Gemini CLI login in Terminal, observes authentication, and cleans up", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-gemini-login-test-"));
    temporary.push(workspace);
    const script = geminiLoginScript("/opt/homebrew/bin/gemini");
    expect(script).toContain("unset GEMINI_API_KEY GOOGLE_API_KEY");
    expect(script).toContain("exec '/opt/homebrew/bin/gemini'");

    const statuses = [
      { loggedIn: false },
      { loggedIn: true, authMethod: "oauth-personal", email: "gemini@example.test" },
    ];
    let commandFile = "";
    let command = "";
    let complete!: () => void;
    const completed = new Promise<void>((resolve) => { complete = resolve; });
    const events: Array<{ success: boolean; error: string | null; output?: string }> = [];
    const manager = new ProviderAccountManager(DEFAULT_CONFIG, workspace, {
      platform: "darwin",
      geminiExecutable: "/opt/homebrew/bin/gemini",
      geminiLoginPollMs: 5,
      geminiAuthStatus: async () => statuses.shift() ?? { loggedIn: true, authMethod: "oauth-personal", email: "gemini@example.test" },
      openGeminiLogin: async (file) => {
        commandFile = file;
        command = await readFile(file, "utf8");
      },
    });

    const result = await manager.startGeminiLogin((event) => {
      events.push(event);
      if (event.success) complete();
    });
    await completed;

    expect(result).toMatchObject({ provider: "google", runtime: "gemini", method: "cli-browser" });
    expect(command).toContain("unset GEMINI_API_KEY GOOGLE_API_KEY");
    expect(events).toEqual([
      expect.objectContaining({ success: false, error: null, output: expect.stringContaining("Terminal") }),
      expect.objectContaining({ success: true, error: null }),
    ]);
    await waitForRemoval(commandFile);

    const snapshot = await manager.snapshot(true);
    const geminiAccount = snapshot.accounts.find((account) => account.id === "google:gemini");
    expect(geminiAccount).toMatchObject({
      provider: "google",
      runtime: "gemini",
      authenticated: true,
      authMethod: "oauth-personal",
      label: "gemini@example.test",
    });
    expect(snapshot.models.some((model) => model.provider === "google" && model.runtime === "gemini" && model.id === "gemini-2.5-pro")).toBe(true);
    // All four API-key providers are always discoverable in accounts.
    for (const provider of ["openai", "anthropic", "google", "openrouter"] as const) {
      expect(snapshot.accounts.some((account) => account.provider === provider && account.runtime === "api")).toBe(true);
    }
    manager.close();
  });
});
