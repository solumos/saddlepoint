import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Artifact } from "@saddlepoint/protocol";
import type { StateStore } from "./store.js";

export class ArtifactStore {
  constructor(private readonly root: string, private readonly store: StateStore) {}

  async put(input: {
    sessionId: string;
    agentId?: string | null;
    kind: Artifact["kind"];
    title: string;
    mediaType: string;
    data: Uint8Array | string;
  }): Promise<Artifact> {
    const bytes = typeof input.data === "string" ? Buffer.from(input.data) : Buffer.from(input.data);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const directory = path.join(this.root, sha256.slice(0, 2));
    const filePath = path.join(directory, sha256);
    await mkdir(directory, { recursive: true });
    try {
      await readFile(filePath);
    } catch {
      await writeFile(filePath, bytes, { mode: 0o600 });
    }
    const artifact: Artifact = {
      id: randomUUID(),
      sessionId: input.sessionId,
      agentId: input.agentId ?? null,
      kind: input.kind,
      title: input.title,
      mediaType: input.mediaType,
      path: filePath,
      size: bytes.byteLength,
      sha256,
      createdAt: new Date().toISOString(),
    };
    this.store.saveArtifact(artifact);
    this.store.appendEvent("artifact.created", { artifact }, input.sessionId, input.agentId ?? null);
    return artifact;
  }

  async deleteFilesIfUnreferenced(artifacts: Artifact[]): Promise<void> {
    const referenced = new Set(this.store.listArtifacts().map((artifact) => artifact.path));
    const artifactRoot = `${path.resolve(this.root)}${path.sep}`;
    await Promise.allSettled(artifacts
      .filter((artifact) => !referenced.has(artifact.path) && path.resolve(artifact.path).startsWith(artifactRoot))
      .map((artifact) => rm(artifact.path, { force: true })));
  }
}
