import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface WorktreeResult {
  workspace: string;
  sourceWorkspace: string;
  isolated: boolean;
  repository?: string;
  branch?: string;
  baseCommit?: string;
  reason?: string;
}

export interface WorktreeMergeResult {
  changed: boolean;
  targetWorkspace: string;
  commit?: string;
  files?: string[];
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 20 * 1024 * 1024 });
  return stdout.trim();
}

export class WorktreeManager {
  constructor(private readonly root: string) {}

  async create(sourceWorkspace: string, agentId: string): Promise<WorktreeResult> {
    try {
      const repository = await git(sourceWorkspace, ["rev-parse", "--show-toplevel"]);
      const baseCommit = await git(sourceWorkspace, ["rev-parse", "HEAD"]);
      const short = agentId.slice(0, 12);
      const branch = `saddlepoint/${short}`;
      const target = path.join(this.root, short);
      await mkdir(this.root, { recursive: true });
      await git(repository, ["worktree", "add", "-b", branch, target, baseCommit]);
      return { workspace: target, sourceWorkspace, isolated: true, repository, branch, baseCommit };
    } catch (error) {
      return { workspace: sourceWorkspace, sourceWorkspace, isolated: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async merge(worktree: WorktreeResult, targetWorkspace: string, agentId: string): Promise<WorktreeMergeResult> {
    if (!worktree.isolated || !worktree.baseCommit || !worktree.branch) throw new Error("Agent does not have an isolated worktree");
    const sourceRepository = await git(worktree.workspace, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const targetRepository = await git(targetWorkspace, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (sourceRepository !== targetRepository) {
      throw new Error("Worktree and merge target do not belong to the same Git repository");
    }
    const targetDirty = await git(targetWorkspace, ["status", "--porcelain", "--untracked-files=no"]);
    if (targetDirty) throw new Error("Merge target has uncommitted changes; commit or stash them before merging this agent");

    const sourceDirty = await git(worktree.workspace, ["status", "--porcelain"]);
    if (sourceDirty) {
      await git(worktree.workspace, ["add", "-A"]);
      await git(worktree.workspace, [
        "-c", "user.name=Saddlepoint",
        "-c", "user.email=saddlepoint@localhost",
        "commit", "--no-verify", "-m", `Saddlepoint agent ${agentId.slice(0, 12)}`,
      ]);
    }
    const head = await git(worktree.workspace, ["rev-parse", "HEAD"]);
    if (head === worktree.baseCommit) return { changed: false, targetWorkspace, files: [] };
    const files = (await git(worktree.workspace, ["diff", "--name-only", `${worktree.baseCommit}..${head}`])).split("\n").filter(Boolean);
    const patch = await git(worktree.workspace, ["diff", "--binary", `${worktree.baseCommit}..${head}`]);
    if (!patch) return { changed: false, targetWorkspace, files: [] };
    const patchPath = path.join(this.root, `${agentId.slice(0, 12)}.patch`);
    await writeFile(patchPath, `${patch}\n`, { mode: 0o600 });
    await git(targetWorkspace, ["apply", "--3way", "--check", patchPath]);
    await git(targetWorkspace, ["apply", "--3way", "--index", patchPath]);
    try {
      await git(targetWorkspace, [
        "-c", "user.name=Saddlepoint",
        "-c", "user.email=saddlepoint@localhost",
        "commit", "--no-verify", "-m", `Merge Saddlepoint agent ${agentId.slice(0, 12)}`,
      ]);
    } catch (error) {
      await git(targetWorkspace, ["reset"]);
      await git(targetWorkspace, ["apply", "--reverse", patchPath]).catch(() => undefined);
      throw error;
    }
    return { changed: true, targetWorkspace, commit: await git(targetWorkspace, ["rev-parse", "HEAD"]), files };
  }

  async cleanup(worktree: WorktreeResult): Promise<void> {
    if (!worktree.isolated || !worktree.repository || !worktree.branch) throw new Error("Agent does not have an isolated worktree");
    const dirty = await git(worktree.workspace, ["status", "--porcelain"]);
    if (dirty) throw new Error("Worktree still has uncommitted changes");
    await git(worktree.repository, ["worktree", "remove", worktree.workspace]);
    await git(worktree.repository, ["branch", "-D", worktree.branch]);
  }

  async discard(worktree: WorktreeResult, agentId: string): Promise<void> {
    if (!worktree.isolated || !worktree.repository || !worktree.branch) return;
    await git(worktree.repository, ["worktree", "remove", "--force", worktree.workspace]).catch(() => undefined);
    await git(worktree.repository, ["branch", "-D", worktree.branch]).catch(() => undefined);
    await rm(path.join(this.root, `${agentId.slice(0, 12)}.patch`), { force: true }).catch(() => undefined);
  }
}
