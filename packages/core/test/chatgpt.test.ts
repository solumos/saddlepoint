import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, SaddlepointConfigSchema } from "../src/config.js";
import { buildModelRouteCatalog } from "../src/model-catalog.js";
import { ProviderAccountManager } from "../src/providers/accounts.js";
import { OpenAiAppServerClient, ChatGptRuntime } from "../src/providers/chatgpt.js";
import { runtimeFor } from "../src/providers/index.js";

vi.mock("../src/auth.js", () => ({ resolveCredential: async () => undefined }));
afterEach(() => vi.restoreAllMocks());

function fixture() {
  const clients: any[] = [];
  vi.spyOn(OpenAiAppServerClient.prototype, "start").mockImplementation(function () { clients.push(this); });
  const initialize = vi.spyOn(OpenAiAppServerClient.prototype, "initialize").mockResolvedValue();
  const close = vi.spyOn(OpenAiAppServerClient.prototype, "close").mockImplementation(() => undefined);
  const request = vi.spyOn(OpenAiAppServerClient.prototype, "request");
  const manager = new ProviderAccountManager({ ...DEFAULT_CONFIG, routes: {} }, "/tmp", {
    claudeAuthStatus: async () => ({ loggedIn: false }),
  });
  return { clients, initialize, close, request, manager };
}

describe("ChatGPT subscription", () => {
  it.each(["browser", "device-code"] as const)("completes %s sign-in and releases its connection", async (method) => {
    const { clients, request, close, manager } = fixture();
    const complete = vi.fn();
    request.mockResolvedValue(method === "browser"
      ? { type: "chatgpt", loginId: "login-1", authUrl: "https://auth.openai.com/test" }
      : { type: "chatgptDeviceCode", loginId: "login-1", verificationUrl: "https://auth.openai.com/device", userCode: "TEST-CODE" });
    const result = await manager.startChatGptLogin(method, complete);
    expect(result).toMatchObject({ provider: "openai", runtime: "codex", loginId: "login-1", method });
    expect(request).toHaveBeenCalledWith("account/login/start", method === "browser"
      ? { type: "chatgpt", codexStreamlinedLogin: true, useHostedLoginSuccessPage: true, appBrand: "chatgpt" }
      : { type: "chatgptDeviceCode" });
    if (method === "device-code") expect(result.userCode).toBe("TEST-CODE");
    const event = { method: "account/login/completed", params: { loginId: "login-1", success: true, error: null } };
    clients[0].onNotification(event);
    clients[0].onNotification(event);
    expect(complete).toHaveBeenCalledExactlyOnceWith(event.params);
    expect(close).toHaveBeenCalledTimes(1);
    await expect(manager.cancelChatGptLogin("login-1")).rejects.toThrow("not active");
    manager.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("cleans up failed initialization, cancellation, and unexpected process exit", async () => {
    const { clients, initialize, request, close, manager } = fixture();
    initialize.mockRejectedValueOnce(new Error("CLI unavailable"));
    await expect(manager.startChatGptLogin("browser", vi.fn())).rejects.toThrow("CLI unavailable");
    expect(close).toHaveBeenCalledTimes(1);
    request.mockResolvedValue({ type: "chatgpt", loginId: "login-2", authUrl: "https://auth.openai.com/test" });
    await manager.startChatGptLogin("browser", vi.fn());
    request.mockRejectedValueOnce(new Error("cancel failed"));
    await expect(manager.cancelChatGptLogin("login-2")).rejects.toThrow("cancel failed");
    await expect(manager.cancelChatGptLogin("login-2")).rejects.toThrow("not active");
    expect(close).toHaveBeenCalledTimes(2);
    const complete = vi.fn();
    await manager.startChatGptLogin("browser", complete);
    clients.at(-1).onExit(new Error("process exited"));
    expect(complete).toHaveBeenCalledExactlyOnceWith({ loginId: "login-2", success: false, error: "process exited" });
    manager.close();
    expect(close).toHaveBeenCalledTimes(3);
  });

  it("discovers subscription models, routes them without an API key, and refreshes after logout", async () => {
    const { request, manager } = fixture();
    let loggedIn = true;
    const model = {
      model: "test-subscription-model", displayName: "Subscription model", description: "Test", isDefault: true, hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }], defaultReasoningEffort: "high", inputModalities: ["text", "image"],
    };
    request.mockImplementation(async (method, params: any) => {
      if (method === "account/read") return { account: loggedIn ? { type: "chatgpt", email: "user@example.test", planType: "pro" } : null, requiresOpenaiAuth: true };
      if (method === "model/list") return { data: loggedIn ? [{ ...model, model: params.cursor ? "second-model" : model.model }] : [], nextCursor: loggedIn && !params.cursor ? "next" : null };
      if (method === "account/logout") { loggedIn = false; return {}; }
      throw new Error(`Unexpected request ${method}`);
    });
    const snapshot = await manager.snapshot();
    expect(snapshot.accounts.find((account) => account.runtime === "codex")).toMatchObject({ authenticated: true, authMethod: "chatgpt" });
    expect(snapshot.models.map((entry) => entry.id)).toEqual([model.model, "second-model"]);
    const { catalog, dynamicRoutes } = buildModelRouteCatalog(DEFAULT_CONFIG, snapshot);
    const entry = catalog.routes.find((route) => route.model === model.model)!;
    expect(entry.routingMetadata).toMatchObject({ authenticated: true, billing: "subscription", capabilityEvidence: true });
    expect(entry.capabilities).toContain("vision");
    expect(dynamicRoutes[entry.route]?.auth).toBeUndefined();
    expect(runtimeFor(dynamicRoutes[entry.route]!)).toBeInstanceOf(ChatGptRuntime);
    expect(() => SaddlepointConfigSchema.parse({ ...DEFAULT_CONFIG, routes: { ...DEFAULT_CONFIG.routes, ...dynamicRoutes } })).not.toThrow();
    await manager.logoutChatGpt();
    const after = await manager.snapshot();
    expect(after.accounts.find((account) => account.runtime === "codex")?.authenticated).toBe(false);
    expect(after.models).toEqual([]);
    manager.close();
  });

  it("reports an unavailable CLI without breaking other provider discovery", async () => {
    const { initialize, close, manager } = fixture();
    initialize.mockRejectedValue(new Error("codex not installed"));
    const snapshot = await manager.snapshot();
    expect(snapshot.accounts.find((account) => account.runtime === "codex")).toMatchObject({ authenticated: false, error: "codex not installed" });
    expect(snapshot.accounts.some((account) => account.provider === "anthropic")).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    manager.close();
  });
});
