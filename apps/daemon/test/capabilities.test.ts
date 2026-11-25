import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CapabilityCatalogSchema, EventPageSchema, LocalMcpToolScaffoldResultSchema, SessionSchema, SnapshotSchema, type RpcResponse } from "@saddlepoint/protocol";
import { DEFAULT_CONFIG, type SaddlepointConfig } from "@saddlepoint/core";
import { DaemonServer } from "../src/server.js";

const TEST_CONFIG: SaddlepointConfig = {
  ...DEFAULT_CONFIG,
  daemon: { host: "127.0.0.1", port: 47831 },
  routes: {
    "test-mock": {
      provider: "mock",
      runtime: "mock",
      model: "deterministic-test",
      capabilities: ["text", "tools", "structured_output"],
    },
  },
  profiles: {
    default: {
      defaultRoute: "test-mock",
      roles: {},
      allowedRoutes: ["test-mock"],
      allowDiscoveredModels: true,
      fallbacks: {},
      maxConcurrency: 1,
      budget: { maxTokens: 10_000 },
    },
  },
  tools: { ...DEFAULT_CONFIG.tools, shell: { enabled: false, sandbox: "required" } },
};

test("capabilities.catalog requires daemon authentication and returns the live tool registry", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-daemon-capabilities-"));
  const server = new DaemonServer({
    config: TEST_CONFIG,
    stateDirectory: path.join(directory, ".saddlepoint"),
    configPath: null,
    workspace: directory,
    portOverride: 0,
    buildId: "capability-catalog-test",
  });
  let started = false;
  try {
    const connection = await server.start();
    started = true;
    const url = `http://${connection.host}:${connection.port}/rpc`;
    const request = { id: "catalog", method: "capabilities.catalog", params: { limit: 500 } };

    const denied = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    assert.equal(denied.status, 401);

    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    assert.equal(response.status, 200);
    const rpc = await response.json() as RpcResponse<unknown>;
    assert.equal(rpc.error, undefined);
    const catalog = CapabilityCatalogSchema.parse(rpc.result);
    assert.ok(catalog.tools.length > 0);
    const filesystemRead = catalog.tools.find((tool) => tool.name === "filesystem.read");
    assert.ok(filesystemRead);
    assert.equal(filesystemRead.source, "builtin");
    assert.equal(filesystemRead.enabled, true);
    assert.equal(filesystemRead.risk, "read");
    assert.equal(filesystemRead.mutating, false);
    assert.equal(filesystemRead.idempotent, true);
    assert.equal(filesystemRead.externalSideEffect, false);
    assert.equal(filesystemRead.destructive, false);
    assert.equal(filesystemRead.inputSchema.type, "object");
    assert.equal(catalog.tools.find((tool) => tool.name === "shell.exec")?.enabled, false);

    const enabledOnly = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        id: "enabled-only",
        method: "capabilities.catalog",
        params: { query: "shell.exec", includeDisabled: false },
      }),
    });
    const enabledRpc = await enabledOnly.json() as RpcResponse<unknown>;
    const enabledCatalog = CapabilityCatalogSchema.parse(enabledRpc.result);
    assert.equal(enabledCatalog.totalTools, 0);
    assert.deepEqual(enabledCatalog.tools, []);

    const pageRequest = { id: "page", method: "events.page", params: { sessionId: "missing", limit: 5 } };
    const unauthenticatedPage = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(pageRequest) });
    assert.equal(unauthenticatedPage.status, 401);
    const pageResponse = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json" }, body: JSON.stringify(pageRequest) });
    const page = await pageResponse.json() as RpcResponse<unknown>;
    assert.equal(page.error, undefined);
    assert.deepEqual(EventPageSchema.parse(page.result), { events: [], nextBefore: null });
    const invalidPage = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json" }, body: JSON.stringify({ ...pageRequest, params: { sessionId: "missing", limit: 501 } }) });
    assert.ok((await invalidPage.json() as RpcResponse<unknown>).error);

  } finally {
    if (started) await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("local MCP scaffolds are registered atomically and direct trials use durable sessions", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "saddlepoint-daemon-local-tool-"));
  const server = new DaemonServer({
    config: structuredClone(TEST_CONFIG),
    stateDirectory: path.join(directory, ".saddlepoint"),
    configPath: null,
    workspace: directory,
    portOverride: 0,
    buildId: "local-tool-test",
  });
  let started = false;
  try {
    const connection = await server.start();
    started = true;
    const url = `http://${connection.host}:${connection.port}/rpc`;
    const rpc = async <T>(id: string, method: string, params?: unknown): Promise<T> => {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json" },
        body: JSON.stringify({ id, method, params }),
      });
      assert.equal(response.status, 200);
      const body = await response.json() as RpcResponse<T>;
      assert.equal(body.error, undefined);
      return body.result as T;
    };

    const scaffold = LocalMcpToolScaffoldResultSchema.parse(await rpc("scaffold", "mcp.local.scaffold", {
      slug: "local-echo",
      toolName: "echo_text",
      description: "Echo text from a generated local MCP tool.",
    }));
    assert.equal(scaffold.serverName, "local-echo");
    assert.equal(scaffold.config.transport, "stdio");

    const trial = SessionSchema.parse(await rpc("trial", "tools.try", {
      tool: "filesystem.read",
      input: { path: ".saddlepoint/tools/local-echo/README.md" },
      workspace: directory,
      approvalMode: "unrestricted",
    }));
    const snapshotUrl = `http://${connection.host}:${connection.port}/snapshot`;
    let status = trial.status;
    for (let attempt = 0; attempt < 100 && !["completed", "failed", "cancelled"].includes(status); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const response = await fetch(snapshotUrl, { headers: { authorization: `Bearer ${connection.token}` } });
      const snapshot = SnapshotSchema.parse(await response.json());
      status = snapshot.sessions.find((session) => session.id === trial.id)?.status ?? status;
    }
    assert.equal(status, "completed");
  } finally {
    if (started) await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
