import { createHash, randomUUID } from "node:crypto";
import {
  access,
  lstat,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  SkillDeleteResult,
  SkillDocument,
  SkillIssue,
  SkillListRequest,
  SkillScope,
  SkillSource,
  SkillSummary,
  SkillValidationResult,
} from "@saddlepoint/protocol";
import YAML from "yaml";

export interface SaddlepointSkillMetadata {
  route?: string;
  role?: string;
  tools?: string[];
  budget?: {
    maxTokens?: number;
    maxCostUsd?: number;
    maxDurationMs?: number;
  };
  subagents?: Record<string, string>;
}

export interface LoadedSkill {
  name: string;
  description?: string;
  path: string;
  body: string;
  content: string;
  digest: string;
  frontmatter: Record<string, unknown>;
  saddlepoint: SaddlepointSkillMetadata;
  source: SkillSource;
  scope: SkillScope;
  editable: boolean;
  precedence: number;
  active: boolean;
  slug?: string;
}

interface ParsedSkill {
  name: string;
  description?: string;
  body: string;
  frontmatter: Record<string, unknown>;
  saddlepoint: SaddlepointSkillMetadata;
}

interface SkillRoot {
  path: string;
  source: SkillSource;
  scope: SkillScope;
  editable: boolean;
  precedence: number;
  managed: boolean;
}

export interface SkillLibraryPolicy {
  disabled?: string[];
  disabledSources?: SkillSource[];
  extraDirs?: string[];
}

export interface SkillRegistryOptions {
  homeDirectory?: string;
  policy?: SkillLibraryPolicy;
}

export class SkillConflictError extends Error {
  constructor(
    message: string,
    readonly expectedDigest: string,
    readonly actualDigest: string,
  ) {
    super(message);
    this.name = "SkillConflictError";
  }
}

const SKILL_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

function stringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const values = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[ ,]+/) : null;
  if (!values || values.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${label} must be a string or an array of non-empty strings`);
  }
  return values.map((item) => item.trim()).filter(Boolean);
}

function optionalNonnegativeNumber(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative number`);
  }
  return value;
}

function metadataFrom(frontmatter: Record<string, unknown>): SaddlepointSkillMetadata {
  const rawMetadata = frontmatter.metadata;
  if (rawMetadata !== undefined && !isRecord(rawMetadata)) throw new Error("metadata must be a mapping");
  const nestedValue = isRecord(rawMetadata) ? rawMetadata.saddlepoint : undefined;
  if (nestedValue !== undefined && !isRecord(nestedValue)) throw new Error("metadata.saddlepoint must be a mapping");
  const directValue = frontmatter.saddlepoint;
  if (directValue !== undefined && !isRecord(directValue)) throw new Error("saddlepoint must be a mapping");
  const nested = isRecord(nestedValue) ? nestedValue : {};
  const direct = isRecord(directValue) ? directValue : {};
  const combined = { ...nested, ...direct };

  // Skills are model-agnostic by default; only explicit Saddlepoint route metadata pins a route.
  const route = optionalString(combined.route ?? frontmatter.route, "saddlepoint.route");
  const role = optionalString(combined.role, "saddlepoint.role");
  const tools = stringArray(combined.tools, "saddlepoint.tools");

  const rawBudget = combined.budget;
  if (rawBudget !== undefined && !isRecord(rawBudget)) throw new Error("saddlepoint.budget must be a mapping");
  const budgetRecord = isRecord(rawBudget) ? rawBudget : {};
  const maxTokens = optionalNonnegativeNumber(budgetRecord.maxTokens, "saddlepoint.budget.maxTokens");
  const maxCostUsd = optionalNonnegativeNumber(budgetRecord.maxCostUsd, "saddlepoint.budget.maxCostUsd");
  const maxDurationMs = optionalNonnegativeNumber(budgetRecord.maxDurationMs, "saddlepoint.budget.maxDurationMs");
  const budget = {
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
  };

  const rawSubagents = combined.subagents;
  if (rawSubagents !== undefined && !isRecord(rawSubagents)) throw new Error("saddlepoint.subagents must be a mapping");
  const subagents = rawSubagents === undefined
    ? undefined
    : Object.fromEntries(Object.entries(rawSubagents).map(([name, value]) => {
      if (typeof value !== "string" || !value.trim()) throw new Error(`saddlepoint.subagents.${name} must be a non-empty string`);
      return [name, value.trim()];
    }));

  return {
    ...(route ? { route } : {}),
    ...(role ? { role } : {}),
    ...(tools ? { tools } : {}),
    ...(Object.keys(budget).length > 0 ? { budget } : {}),
    ...(subagents ? { subagents } : {}),
  };
}

function parseSkill(content: string, skillPath: string): ParsedSkill {
  const opening = /^---\r?\n/.exec(content);
  let frontmatter: Record<string, unknown> = {};
  let body = content;
  if (opening) {
    const rest = content.slice(opening[0].length);
    const closing = /\r?\n---(?:\r?\n|$)/.exec(rest);
    if (!closing) throw new Error("Frontmatter is missing its closing '---' delimiter");
    const parsed = YAML.parse(rest.slice(0, closing.index));
    if (parsed !== null && parsed !== undefined && !isRecord(parsed)) throw new Error("Skill frontmatter must be a YAML mapping");
    frontmatter = isRecord(parsed) ? parsed : {};
    body = rest.slice(closing.index + closing[0].length);
  } else if (/^---(?:\r?\n|$)/.test(content)) {
    throw new Error("Frontmatter must begin with a line containing only '---'");
  }

  const rawName = frontmatter.name ?? path.basename(path.dirname(skillPath)) ?? path.basename(skillPath, ".md");
  if (typeof rawName !== "string" || !rawName.trim()) throw new Error("Skill name must be a non-empty string");
  const description = optionalString(frontmatter.description, "description");
  if (!body.trim()) throw new Error("Skill body is empty");
  return {
    name: rawName.trim(),
    ...(description ? { description } : {}),
    body: body.trim(),
    frontmatter,
    saddlepoint: metadataFrom(frontmatter),
  };
}

export function skillContentDigest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function summaryOf(skill: LoadedSkill): SkillSummary {
  return {
    name: skill.name,
    ...(skill.description ? { description: skill.description } : {}),
    path: skill.path,
    source: skill.source,
    scope: skill.scope,
    editable: skill.editable,
    digest: skill.digest,
    precedence: skill.precedence,
    active: skill.active,
    ...(skill.slug ? { slug: skill.slug } : {}),
    ...(skill.saddlepoint.route ? { route: skill.saddlepoint.route } : {}),
    ...(skill.saddlepoint.role ? { role: skill.saddlepoint.role } : {}),
    tools: [...(skill.saddlepoint.tools ?? [])],
    budget: { ...(skill.saddlepoint.budget ?? {}) },
  };
}

function documentOf(skill: LoadedSkill): SkillDocument {
  return { ...summaryOf(skill), content: skill.content };
}

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

async function exists(candidate: string): Promise<boolean> {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function writeTemporary(target: string, content: string): Promise<string> {
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  return temporary;
}

export class SkillRegistry {
  private readonly selectedSkills = new Map<string, LoadedSkill>();
  private allSkills: LoadedSkill[] = [];
  private errors: SkillIssue[] = [];
  private workspace?: string;
  private managedRoot?: string;
  private policy: Required<SkillLibraryPolicy>;
  private operation: Promise<void> = Promise.resolve();

  constructor(private readonly options: SkillRegistryOptions = {}) {
    this.policy = {
      disabled: [...(options.policy?.disabled ?? [])],
      disabledSources: [...(options.policy?.disabledSources ?? [])],
      extraDirs: [...(options.policy?.extraDirs ?? [])],
    };
  }

  configure(policy: SkillLibraryPolicy = {}): void {
    this.policy = {
      disabled: [...(policy.disabled ?? [])],
      disabledSources: [...(policy.disabledSources ?? [])],
      extraDirs: [...(policy.extraDirs ?? [])],
    };
  }

  async load(workspace: string): Promise<void> {
    await this.exclusive(() => this.loadNow(workspace));
  }

  get(name: string): LoadedSkill | undefined {
    return this.selectedSkills.get(name);
  }

  list(): LoadedSkill[] {
    return [...this.allSkills];
  }

  summaries(request: Required<SkillListRequest>): SkillSummary[] {
    const query = request.query.trim().toLowerCase();
    return this.allSkills
      .filter((skill) => request.includeShadowed || skill.active)
      .map(summaryOf)
      .filter((skill) => !query || [skill.name, skill.description, skill.path, skill.source, skill.scope, skill.slug]
        .some((value) => value?.toLowerCase().includes(query)));
  }

  issues(): SkillIssue[] {
    return [...this.errors];
  }

  read(skillPath: string): SkillDocument {
    const absolute = path.resolve(skillPath);
    const skill = this.allSkills.find((item) => path.resolve(item.path) === absolute);
    if (!skill) throw new Error("Skill is not in the current registry");
    return documentOf(skill);
  }

  validate(content: string, slug = "draft"): SkillValidationResult {
    const skillPath = this.managedPathForValidation(slug);
    if (!SKILL_SLUG.test(slug)) {
      return {
        valid: false,
        issues: [{
          path: skillPath,
          error: "Skill slug must contain only lowercase letters, numbers, and hyphens, and must start and end with a letter or number",
          source: "workspace",
          scope: "workspace",
        }],
      };
    }
    try {
      const parsed = parseSkill(content, skillPath);
      return {
        valid: true,
        issues: [],
        skill: summaryOf({
          ...parsed,
          path: skillPath,
          content,
          digest: skillContentDigest(content),
          source: "workspace",
          scope: "workspace",
          editable: true,
          precedence: 0,
          active: true,
          slug,
        }),
      };
    } catch (error) {
      return {
        valid: false,
        issues: [{
          path: skillPath,
          error: error instanceof Error ? error.message : String(error),
          source: "workspace",
          scope: "workspace",
        }],
      };
    }
  }

  async create(slug: string, content: string): Promise<SkillDocument> {
    return this.exclusive(async () => {
      this.assertValid(slug, content);
      const { target } = await this.managedTarget(slug, true);
      if (await exists(target)) throw new Error(`Workspace skill '${slug}' already exists`);
      const temporary = await writeTemporary(target, content);
      try {
        await link(temporary, target);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      await this.loadNow(this.requireWorkspace());
      return this.read(target);
    });
  }

  async update(slug: string, content: string, expectedDigest: string): Promise<SkillDocument> {
    return this.exclusive(async () => {
      this.assertValid(slug, content);
      const { target } = await this.managedTarget(slug, false);
      const actualContent = await this.readManagedFile(target);
      this.assertDigest(slug, expectedDigest, skillContentDigest(actualContent));
      const temporary = await writeTemporary(target, content);
      try {
        const latestDigest = skillContentDigest(await this.readManagedFile(target));
        this.assertDigest(slug, expectedDigest, latestDigest);
        await rename(temporary, target);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      await this.loadNow(this.requireWorkspace());
      return this.read(target);
    });
  }

  async duplicate(sourcePath: string, slug: string, name?: string, expectedDigest?: string): Promise<SkillDocument> {
    return this.exclusive(async () => {
      const source = this.read(sourcePath);
      if (expectedDigest !== undefined) this.assertDigest(source.name, expectedDigest, source.digest);
      const parsed = parseSkill(source.content, source.path);
      const frontmatter = { ...parsed.frontmatter, name: name?.trim() || slug };
      const content = `---\n${YAML.stringify(frontmatter, { lineWidth: 0 }).trimEnd()}\n---\n${parsed.body.trim()}\n`;
      this.assertValid(slug, content);
      const { target } = await this.managedTarget(slug, true);
      if (await exists(target)) throw new Error(`Workspace skill '${slug}' already exists`);
      const temporary = await writeTemporary(target, content);
      try {
        await link(temporary, target);
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      await this.loadNow(this.requireWorkspace());
      return this.read(target);
    });
  }

  async delete(slug: string, expectedDigest: string): Promise<SkillDeleteResult> {
    return this.exclusive(async () => {
      const { directory, target } = await this.managedTarget(slug, false);
      const actualDigest = skillContentDigest(await this.readManagedFile(target));
      this.assertDigest(slug, expectedDigest, actualDigest);
      const tombstone = path.join(directory, `.SKILL.md.${randomUUID()}.deleted`);
      await rename(target, tombstone);
      await unlink(tombstone);
      await rmdir(directory).catch(() => undefined);
      await this.loadNow(this.requireWorkspace());
      return { deleted: true, path: target, digest: actualDigest };
    });
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.operation.then(work, work);
    this.operation = result.then(() => undefined, () => undefined);
    return result;
  }

  private requireWorkspace(): string {
    if (!this.workspace) throw new Error("Skill registry has not been loaded for a workspace");
    return this.workspace;
  }

  private managedPathForValidation(slug: string): string {
    if (!SKILL_SLUG.test(slug)) return path.join(this.managedRoot ?? ".saddlepoint/skills", "<invalid-slug>", "SKILL.md");
    return path.join(this.managedRoot ?? path.join(this.workspace ?? process.cwd(), ".saddlepoint", "skills"), slug, "SKILL.md");
  }

  private assertValid(slug: string, content: string): void {
    if (!SKILL_SLUG.test(slug)) {
      throw new Error("Skill slug must contain only lowercase letters, numbers, and single hyphens, and must start and end with a letter or number");
    }
    const validation = this.validate(content, slug);
    if (!validation.valid) throw new Error(validation.issues.map((issue) => issue.error).join("; "));
  }

  private assertDigest(label: string, expectedDigest: string, actualDigest: string): void {
    if (expectedDigest !== actualDigest) {
      throw new SkillConflictError(
        `Skill '${label}' changed since it was read (expected ${expectedDigest}, found ${actualDigest})`,
        expectedDigest,
        actualDigest,
      );
    }
  }

  private roots(workspace: string): SkillRoot[] {
    const home = path.resolve(this.options.homeDirectory ?? os.homedir());
    const expandDir = (dir: string) => {
      const trimmed = dir.trim();
      if (trimmed === "~") return home;
      if (trimmed.startsWith("~/")) return path.join(home, trimmed.slice(2));
      return path.resolve(workspace, trimmed);
    };
    const extraRoots: SkillRoot[] = this.policy.extraDirs.map((dir) => ({
      path: expandDir(dir),
      source: "shared",
      scope: "global",
      editable: false,
      precedence: 5,
      managed: false,
    }));
    return [
      { path: path.join(workspace, ".saddlepoint", "skills"), source: "workspace", scope: "workspace", editable: true, precedence: 0, managed: true },
      { path: path.join(workspace, "skills"), source: "workspace", scope: "workspace", editable: false, precedence: 1, managed: false },
      { path: path.join(workspace, ".agents", "skills"), source: "shared", scope: "workspace", editable: false, precedence: 2, managed: false },
      { path: path.join(workspace, ".claude", "skills"), source: "claude", scope: "workspace", editable: false, precedence: 3, managed: false },
      { path: path.join(workspace, ".codex", "skills"), source: "codex", scope: "workspace", editable: false, precedence: 3, managed: false },
      { path: path.join(workspace, ".cursor", "skills"), source: "cursor", scope: "workspace", editable: false, precedence: 3, managed: false },
      { path: path.join(home, ".agents", "skills"), source: "shared", scope: "global", editable: false, precedence: 4, managed: false },
      { path: path.join(home, ".claude", "skills"), source: "claude", scope: "global", editable: false, precedence: 5, managed: false },
      { path: path.join(home, ".codex", "skills"), source: "codex", scope: "global", editable: false, precedence: 5, managed: false },
      { path: path.join(home, ".cursor", "skills"), source: "cursor", scope: "global", editable: false, precedence: 5, managed: false },
      ...extraRoots,
      { path: fileURLToPath(new URL("../skills", import.meta.url)), source: "builtin", scope: "global", editable: false, precedence: 6, managed: false },
    ];
  }

  private async loadNow(workspace: string): Promise<void> {
    const canonicalWorkspace = await realpath(path.resolve(workspace));
    this.workspace = canonicalWorkspace;
    this.managedRoot = path.join(canonicalWorkspace, ".saddlepoint", "skills");
    this.selectedSkills.clear();
    this.allSkills = [];
    this.errors = [];
    const disabledNames = new Set(this.policy.disabled);
    const disabledSources = new Set(this.policy.disabledSources);

    for (const root of this.roots(canonicalWorkspace)) {
      if (!(await exists(root.path))) continue;
      let resolvedRoot = root.path;
      if (root.managed) {
        try {
          const existingRoot = await this.existingManagedRoot(canonicalWorkspace);
          if (!existingRoot) continue;
          resolvedRoot = existingRoot;
          this.managedRoot = existingRoot;
        } catch (error) {
          this.errors.push({
            path: root.path,
            error: error instanceof Error ? error.message : String(error),
            source: root.source,
            scope: root.scope,
          });
          continue;
        }
      }
      let skillPaths: string[];
      try {
        skillPaths = root.managed ? await this.findManagedSkillFiles(resolvedRoot) : await this.findSkillFiles(resolvedRoot);
      } catch (error) {
        this.errors.push({
          path: resolvedRoot,
          error: error instanceof Error ? error.message : String(error),
          source: root.source,
          scope: root.scope,
        });
        continue;
      }
      for (const skillPath of skillPaths) {
        try {
          const content = await readFile(skillPath, "utf8");
          const parsed = parseSkill(content, skillPath);
          const muted = disabledSources.has(root.source) || disabledNames.has(parsed.name);
          const active = !muted && !this.selectedSkills.has(parsed.name);
          const slug = root.managed ? path.basename(path.dirname(skillPath)) : undefined;
          const loaded: LoadedSkill = {
            ...parsed,
            path: skillPath,
            content,
            digest: skillContentDigest(content),
            source: root.source,
            scope: root.scope,
            editable: root.editable,
            precedence: root.precedence,
            active,
            ...(slug ? { slug } : {}),
          };
          this.allSkills.push(loaded);
          if (active) this.selectedSkills.set(loaded.name, loaded);
        } catch (error) {
          this.errors.push({
            path: skillPath,
            error: error instanceof Error ? error.message : String(error),
            source: root.source,
            scope: root.scope,
          });
        }
      }
    }
  }

  private async findManagedSkillFiles(root: string): Promise<string[]> {
    const output: string[] = [];
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory() || !SKILL_SLUG.test(entry.name)) continue;
      const skillPath = path.join(root, entry.name, "SKILL.md");
      try {
        const details = await lstat(skillPath);
        if (!details.isSymbolicLink() && details.isFile()) output.push(skillPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return output;
  }

  private async findSkillFiles(root: string, depth = 0): Promise<string[]> {
    if (depth > 5) return [];
    const output: string[] = [];
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.name.startsWith(".")) continue;
      const candidate = path.join(root, entry.name);
      if (entry.isDirectory()) {
        const canonical = path.join(candidate, "SKILL.md");
        if (await exists(canonical)) output.push(canonical);
        else output.push(...await this.findSkillFiles(candidate, depth + 1));
      } else if (entry.isFile() && (entry.name === "SKILL.md" || entry.name.endsWith(".skill.md"))) {
        output.push(candidate);
      }
    }
    return output;
  }

  private async ensureManagedRoot(): Promise<string> {
    const workspace = this.requireWorkspace();
    let current = workspace;
    for (const segment of [".saddlepoint", "skills"]) {
      const candidate = path.join(current, segment);
      try {
        const details = await lstat(candidate);
        if (details.isSymbolicLink() || !details.isDirectory()) throw new Error(`Managed skill path is not a real directory: ${candidate}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await mkdir(candidate, { mode: 0o700 });
      }
      const canonical = await realpath(candidate);
      if (!contained(workspace, canonical)) throw new Error(`Managed skill root escapes the workspace: ${candidate}`);
      current = canonical;
    }
    this.managedRoot = current;
    return current;
  }

  private async existingManagedRoot(workspace: string): Promise<string | null> {
    let current = workspace;
    for (const segment of [".saddlepoint", "skills"]) {
      const candidate = path.join(current, segment);
      let details;
      try {
        details = await lstat(candidate);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      if (details.isSymbolicLink() || !details.isDirectory()) throw new Error(`Managed skill path is not a real directory: ${candidate}`);
      const canonical = await realpath(candidate);
      if (!contained(workspace, canonical)) throw new Error(`Managed skill root escapes the workspace: ${candidate}`);
      current = canonical;
    }
    return current;
  }

  private async managedTarget(slug: string, createDirectory: boolean): Promise<{ directory: string; target: string }> {
    if (!SKILL_SLUG.test(slug)) {
      throw new Error("Skill slug must contain only lowercase letters, numbers, and single hyphens, and must start and end with a letter or number");
    }
    const root = await this.ensureManagedRoot();
    const directory = path.resolve(root, slug);
    if (!contained(root, directory)) throw new Error("Managed skill path escapes the skills directory");
    try {
      const details = await lstat(directory);
      if (details.isSymbolicLink() || !details.isDirectory()) throw new Error(`Workspace skill path is not a real directory: ${directory}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!createDirectory) throw new Error(`Workspace skill '${slug}' does not exist`);
      await mkdir(directory, { mode: 0o700 });
    }
    const canonicalDirectory = await realpath(directory);
    if (!contained(root, canonicalDirectory)) throw new Error(`Workspace skill '${slug}' escapes the managed skills directory`);
    return { directory: canonicalDirectory, target: path.join(canonicalDirectory, "SKILL.md") };
  }

  private async readManagedFile(target: string): Promise<string> {
    const details = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new Error(`Workspace skill does not exist: ${target}`);
      throw error;
    });
    if (details.isSymbolicLink() || !details.isFile()) throw new Error(`Managed skill document is not a regular file: ${target}`);
    const root = await this.ensureManagedRoot();
    const canonical = await realpath(target);
    if (!contained(root, canonical)) throw new Error(`Managed skill document escapes the skills directory: ${target}`);
    return readFile(canonical, "utf8");
  }
}
