import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, ProviderAccountManager, claudeLoginScript, parseClaudeAuthStatusOutput } from "../src/index.js";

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
});
