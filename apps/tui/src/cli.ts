import path from "node:path";
import type { HarnessClient } from "@saddlepoint/client";
import type { ModelRouteCatalog, Session, Snapshot } from "@saddlepoint/protocol";

export interface CliOptions {
  help: boolean;
  workspace: string;
  resume?: string | true;
  continueLatest: boolean;
  model?: string;
  print: boolean;
  prompt?: string;
}

export const CLI_HELP = `Saddlepoint — local, model-agnostic agent harness CLI

Usage:
  saddlepoint [options]
  saddlepoint -p "<prompt>" [options]

Options:
  -w, --workspace <path>     Working directory for new sessions (default: cwd)
  -r, --resume [id-prefix]   Resume a session by id prefix, or the latest session
  -c, --continue             Continue the most recent session in this workspace
  -m, --model <route|model>  Select a model or route override
  -p, --print <prompt>       Run one-shot non-interactively and print the answer
  -h, --help                 Show this help message

In-session shortcuts:
  Shift+Tab   Cycle approval mode (contained → ask all → always approve)
  Ctrl+O      Expand or collapse live actions, tools, and step details
  Ctrl+D ×2   Exit (daemon and running tasks continue in background)
  /resume     Search and switch durable sessions
  /agents     Inspect running agents and switch conversations
  /help       Show all shortcuts and commands
`;

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): CliOptions {
  let help = false;
  let workspaceArg: string | undefined;
  let resume: string | true | undefined;
  let continueLatest = false;
  let model: string | undefined;
  let print = false;
  const positional: string[] = [];

  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === "--") { positional.push(...argv.slice(index + 1)); break; }
    if (token === "-h" || token === "--help") { help = true; continue; }
    if (token === "-c" || token === "--continue") { continueLatest = true; continue; }
    if (token === "-w" || token === "--workspace") {
      const next = argv[index + 1];
      if (!next || next.startsWith("-")) throw new Error(`Missing value for ${token}`);
      workspaceArg = next; index++; continue;
    }
    if (token.startsWith("--workspace=")) { workspaceArg = token.slice("--workspace=".length); continue; }
    if (token === "-m" || token === "--model") {
      const next = argv[index + 1];
      if (!next || next.startsWith("-")) throw new Error(`Missing value for ${token}`);
      model = next; index++; continue;
    }
    if (token.startsWith("--model=")) { model = token.slice("--model=".length); continue; }
    if (token === "-r" || token === "--resume") {
      const next = argv[index + 1];
      if (next && !next.startsWith("-")) { resume = next; index++; }
      else resume = true;
      continue;
    }
    if (token.startsWith("--resume=")) { resume = token.slice("--resume=".length) || true; continue; }
    if (token === "-p" || token === "--print") {
      print = true;
      const next = argv[index + 1];
      if (next && !next.startsWith("-")) { positional.push(next); index++; }
      continue;
    }
    if (token.startsWith("--print=")) {
      print = true;
      const value = token.slice("--print=".length);
      if (value) positional.push(value);
      continue;
    }
    if (token.startsWith("-")) throw new Error(`Unknown option '${token}'. Run 'saddlepoint --help' for usage.`);
    positional.push(token);
  }

  const workspace = path.resolve(workspaceArg ?? env.SADDLEPOINT_WORKSPACE ?? env.INIT_CWD ?? cwd);
  const prompt = positional.length ? positional.join(" ").trim() : undefined;
  if (print && !prompt) throw new Error("Missing prompt for -p / --print. Usage: saddlepoint -p \"<prompt>\"");
  return { help, workspace, resume, continueLatest, model, print, prompt };
}

export function resolveResumeSession(sessions: Session[], options: Pick<CliOptions, "resume" | "continueLatest" | "workspace">): Session | undefined {
  const candidates = sessions
    .filter((item) => item.origin.kind !== "evaluation")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  if (typeof options.resume === "string") {
    const matches = candidates.filter((item) => item.id.startsWith(options.resume as string));
    if (matches.length !== 1) {
      throw new Error(matches.length === 0 ? `Session '${options.resume}' not found` : `Session id prefix '${options.resume}' is ambiguous`);
    }
    return matches[0];
  }
  if (options.continueLatest || options.resume === true) {
    return candidates.find((item) => path.resolve(item.workspace) === path.resolve(options.workspace)) ?? candidates[0];
  }
  return undefined;
}

export function resolveModelRoute(requested: string | undefined, catalog: ModelRouteCatalog): string | undefined {
  if (!requested || requested === "auto") return undefined;
  const exact = catalog.routes.filter((entry) => entry.route === requested || entry.model === requested);
  const matches = exact.length ? exact : catalog.routes.filter((entry) => entry.displayName.toLowerCase() === requested.toLowerCase());
  if (matches.length !== 1) {
    throw new Error(matches.length === 0 ? `Model '${requested}' is not available` : `Model '${requested}' matches multiple routes`);
  }
  return matches[0]!.route;
}

export async function runPrintMode(
  client: Pick<HarnessClient, "createSession" | "snapshot" | "subscribe">,
  options: { prompt: string; workspace: string; route?: string },
  io: { stdout: Pick<NodeJS.WriteStream, "write">; stderr: Pick<NodeJS.WriteStream, "write"> } = process,
): Promise<number> {
  const created = await client.createSession({
    prompt: options.prompt,
    workspace: options.workspace,
    profile: "auto",
    routingProfile: "default",
    routeOverrides: options.route ? { root: options.route } : {},
  });

  const terminal = new Set(["completed", "failed", "cancelled"]);
  const inspect = (snapshot: Snapshot) => {
    const session = snapshot.sessions.find((item) => item.id === created.id);
    const root = snapshot.agents.find((item) => item.id === session?.rootAgentId);
    const pending = snapshot.approvals.find((item) => item.sessionId === created.id && item.status === "pending");
    return { session, root, pending };
  };

  return await new Promise<number>((resolve) => {
    let settled = false;
    let checking = false;
    let pendingCheck = false;
    let unsubscribe: (() => void) | undefined;

    const finish = (code: number, out?: string, err?: string) => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      if (out) io.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
      if (err) io.stderr.write(err.endsWith("\n") ? err : `${err}\n`);
      resolve(code);
    };

    const check = async () => {
      if (settled) return;
      if (checking) { pendingCheck = true; return; }
      checking = true;
      try {
        do {
          pendingCheck = false;
          const snapshot = await client.snapshot();
          const { session, root, pending } = inspect(snapshot);
          if (pending) {
            finish(2, undefined, `Session ${created.id.slice(0, 8)} requires approval (${pending.title}). Resume interactively: saddlepoint --resume ${created.id.slice(0, 8)}`);
            return;
          }
          if (session && terminal.has(session.status)) {
            if (session.status === "completed") finish(0, root?.output ?? "");
            else finish(1, undefined, root?.error ?? `Session ${session.status}`);
            return;
          }
        } while (pendingCheck && !settled);
      } catch (error) {
        finish(1, undefined, error instanceof Error ? error.message : String(error));
      } finally {
        checking = false;
      }
    };

    unsubscribe = client.subscribe(0, (event) => {
      if (event.sessionId === created.id) void check();
    }, (state) => {
      if (state === "open") void check();
    });
    void check();
  });
}
