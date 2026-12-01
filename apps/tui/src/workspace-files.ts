import { readdir } from "node:fs/promises";
import path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".saddlepoint", "coverage", ".next", "build"]);

export async function listWorkspaceFiles(workspace: string, limit = 400): Promise<string[]> {
  const results: string[] = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > 5 || results.length >= limit) return;
    let entries;
    try {
      entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= limit) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        await walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        results.push(path.relative(workspace, path.join(dir, entry.name)).split(path.sep).join("/"));
      }
    }
  };
  await walk(workspace, 0);
  return results;
}

export interface MentionFragment {
  start: number;
  end: number;
  query: string;
}

export function atMentionFragment(input: string): MentionFragment | null {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(input);
  if (!match) return null;
  const query = match[1] ?? "";
  const end = input.length;
  const start = end - query.length - 1;
  return { start, end, query };
}

export function replaceAtMention(input: string, fragment: MentionFragment, replacement: string): string {
  const before = input.slice(0, fragment.start);
  const after = input.slice(fragment.end);
  const sep = after.startsWith(" ") ? "" : " ";
  return `${before}@${replacement}${sep}${after}`;
}
