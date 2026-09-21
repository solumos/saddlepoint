import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from "electron";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { discoverDaemon, HarnessClient } from "@saddlepoint/client";
import { PROTOCOL_VERSION } from "@saddlepoint/protocol";

app.setName("Saddlepoint");
const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
let mainWindow: BrowserWindow | null = null;
let client: HarnessClient;
let unsubscribe: (() => void) | undefined;
let workspace = path.resolve(process.cwd());
let expectedDaemonBuildId: Promise<string> | undefined;

function argumentValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function workspacePreferencePath(): string {
  return path.join(app.getPath("userData"), "workspace.json");
}

async function validDirectory(candidate: string | undefined): Promise<string | undefined> {
  if (!candidate) return undefined;
  const absolute = path.resolve(candidate);
  try { return (await stat(absolute)).isDirectory() ? absolute : undefined; } catch { return undefined; }
}

async function saveWorkspace(candidate: string): Promise<void> {
  await mkdir(app.getPath("userData"), { recursive: true, mode: 0o700 });
  await writeFile(workspacePreferencePath(), JSON.stringify({ workspace: candidate }, null, 2), { mode: 0o600 });
}

async function resolveWorkspace(): Promise<string> {
  const explicit = await validDirectory(argumentValue("--workspace") ?? process.env.SADDLEPOINT_WORKSPACE ?? process.env.INIT_CWD);
  if (explicit) { await saveWorkspace(explicit); return explicit; }
  try {
    const saved = JSON.parse(await readFile(workspacePreferencePath(), "utf8")) as { workspace?: string };
    const candidate = await validDirectory(saved.workspace);
    if (candidate) return candidate;
  } catch {
    // First launch or a stale preference; ask below.
  }
  if (!app.isPackaged) return path.resolve(process.cwd());
  const selected = await dialog.showOpenDialog({
    title: "Choose a Saddlepoint workspace",
    message: "Sessions, configuration, artifacts, and worktrees will be scoped to this folder.",
    defaultPath: os.homedir(),
    properties: ["openDirectory", "createDirectory"],
  });
  const candidate = selected.canceled ? os.homedir() : selected.filePaths[0] ?? os.homedir();
  await saveWorkspace(candidate);
  return candidate;
}

function daemonEnvironment(): NodeJS.ProcessEnv {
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
  return {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    PATH: [...new Set([...additions, ...current])].join(path.delimiter),
  };
}

async function filesBelow(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(candidate));
    else if (entry.isFile()) files.push(candidate);
  }
  return files;
}

async function daemonBuildId(daemonEntry: string): Promise<string> {
  const daemonDist = path.dirname(daemonEntry);
  const roots = (app.isPackaged
    ? [
        daemonDist,
        path.resolve(daemonDist, "../../core/dist"),
        path.resolve(daemonDist, "../../protocol/dist"),
        path.resolve(daemonDist, "../../codex-protocol/dist"),
      ]
    : [
        daemonDist,
        path.resolve(daemonDist, "../../../packages/core/dist"),
        path.resolve(daemonDist, "../../../packages/protocol/dist"),
        path.resolve(daemonDist, "../../../packages/codex-protocol/dist"),
      ]).sort();
  const hash = createHash("sha256");
  for (const root of roots) {
    for (const file of (await filesBelow(root)).sort()) {
      hash.update(path.relative(root, file));
      hash.update(await readFile(file));
    }
  }
  return hash.digest("hex");
}

async function stopIncompatibleDaemon(candidate: HarnessClient): Promise<void> {
  try { await candidate.rpc("daemon.shutdown"); } catch {
    const pid = candidate.connection.pid;
    if (!pid || pid === process.pid) throw new Error("The existing Saddlepoint daemon is incompatible and could not be stopped safely");
    try { process.kill(pid, "SIGTERM"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!await candidate.health()) return;
  }
  throw new Error("The incompatible Saddlepoint daemon did not stop");
}

async function connect(): Promise<HarnessClient> {
  const daemonEntry = require.resolve("@saddlepoint/daemon");
  expectedDaemonBuildId ??= daemonBuildId(daemonEntry);
  const buildId = await expectedDaemonBuildId;
  let existing: HarnessClient | undefined;
  try {
    const candidate = new HarnessClient(await discoverDaemon(workspace));
    if (await candidate.health()) existing = candidate;
  } catch {
    // No discoverable live daemon; launch below.
  }
  if (existing) {
    if (existing.connection.protocolVersion === PROTOCOL_VERSION && existing.connection.buildId === buildId) {
      await existing.snapshot();
      return existing;
    }
    await stopIncompatibleDaemon(existing);
  }
  const child = spawn(process.execPath, [daemonEntry, "--workspace", workspace, "--port", "0", "--build-id", buildId], {
    cwd: workspace,
    detached: false,
    stdio: ["ignore", "ignore", "pipe"],
    env: daemonEnvironment(),
  });
  const daemonErrors: string[] = [];
  let daemonExit: string | undefined;
  child.stderr.on("data", (chunk: Buffer) => {
    daemonErrors.push(chunk.toString());
    if (daemonErrors.join("").length > 16_000) daemonErrors.shift();
  });
  child.once("error", (error) => { daemonExit = error.message; });
  child.once("exit", (code, signal) => { daemonExit = `exited with ${signal ?? code ?? "unknown status"}`; });
  child.unref();
  for (let attempt = 0; attempt < 300; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      const candidate = new HarnessClient(await discoverDaemon(workspace));
      if (await candidate.health()) return candidate;
    } catch {
      // Keep waiting for the daemon state file.
    }
    if (daemonExit) break;
  }
  const detail = daemonErrors.join("").trim();
  throw new Error(`Unable to launch the Saddlepoint daemon${daemonExit ? `: ${daemonExit}` : " within 30 seconds"}${detail ? `\n${detail.slice(-4_000)}` : ""}`);
}

async function createWindow(): Promise<void> {
  unsubscribe?.();
  unsubscribe = undefined;
  client = await connect();
  nativeTheme.themeSource = "dark";
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    titleBarStyle: "hiddenInset",
    backgroundColor: "#0b0d10",
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  await mainWindow.loadFile(path.join(app.getAppPath(), "dist", "renderer", "index.html"));
  const initial = await client.snapshot();
  unsubscribe = client.subscribe(initial.lastSequence, (event) => mainWindow?.webContents.send("harness:event", event));
  mainWindow.on("closed", () => {
    unsubscribe?.();
    unsubscribe = undefined;
    mainWindow = null;
  });
}

ipcMain.handle("harness:snapshot", () => client.snapshot());
ipcMain.handle("harness:rpc", (_event, method: string, params: unknown) => client.rpc(method, params));
ipcMain.handle("harness:connection", () => ({ baseUrl: client.baseUrl, token: client.connection.token, workspace }));
ipcMain.handle("workspace:choose", async () => {
  const options = {
    title: "Choose a Saddlepoint workspace",
    defaultPath: workspace,
    properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">,
  };
  const selected = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
  if (selected.canceled || !selected.filePaths[0]) return null;
  const candidate = path.resolve(selected.filePaths[0]);
  await saveWorkspace(candidate);
  setImmediate(() => {
    app.relaunch({ args: ["--workspace", candidate] });
    app.exit(0);
  });
  return candidate;
});
ipcMain.handle("dialog:directory", async (_event, defaultPath?: string) => {
  const options = {
    title: "Choose a working directory for this session",
    message: "The session and all of its agents will run from this folder.",
    defaultPath: await validDirectory(defaultPath) ?? workspace,
    properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">,
  };
  const selected = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
  return selected.canceled || !selected.filePaths[0] ? null : path.resolve(selected.filePaths[0]);
});
ipcMain.handle("dialog:images", async () => {
  const result = await dialog.showOpenDialog(mainWindow!, {
    title: "Attach images",
    message: "Choose PNG, JPEG, GIF, or WebP files. Saddlepoint validates each image before sending it to a model.",
    defaultPath: workspace,
    // Electron 35 can leave every file unopenable in the macOS panel when
    // multiSelections is enabled. The renderer accumulates repeated picks.
    properties: ["openFile"],
  });
  return result.canceled ? [] : result.filePaths;
});
ipcMain.handle("skills:reveal", async () => {
  const directory = path.join(workspace, ".saddlepoint", "skills");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const error = await shell.openPath(directory);
  if (error) throw new Error(error);
  return { path: directory };
});
ipcMain.handle("shell:openExternal", async (_event, url: string) => {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("Only HTTP(S) links can be opened");
  await shell.openExternal(parsed.toString());
  return { ok: true };
});
ipcMain.handle("voice:speak", async (_event, text: string) => {
  await execFileAsync("say", [text.slice(0, 10_000)]);
  return { ok: true };
});
ipcMain.handle("voice:dictate", async () => {
  const helper = app.isPackaged
    ? path.join(process.resourcesPath, "assets", "SpeechHelper")
    : path.join(app.getAppPath(), "assets", "SpeechHelper.swift");
  const { stdout } = await execFileAsync(app.isPackaged ? helper : "swift", app.isPackaged ? [] : [helper], {
    timeout: 35_000,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
});

app.whenReady().then(async () => {
  workspace = await resolveWorkspace();
  await createWindow();
}).catch((error) => dialog.showErrorBox("Saddlepoint failed to start", error instanceof Error ? error.message : String(error)));
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) void createWindow(); });
app.on("before-quit", () => unsubscribe?.());
