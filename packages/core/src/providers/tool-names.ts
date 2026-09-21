import { createHash } from "node:crypto";
import type { RuntimeToolDefinition } from "./runtime.js";

const VALID_TOOL_NAME = /^[a-zA-Z0-9_-]+$/;

function readableName(name: string, maxLength: number): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "__").slice(0, maxLength);
  return sanitized || "tool";
}

function hashedName(name: string, maxLength: number, attempt = 0): string {
  const hash = createHash("sha256").update(attempt ? `${name}:${attempt}` : name).digest("hex").slice(0, 10);
  const base = readableName(name, maxLength);
  return `${base.slice(0, Math.max(1, maxLength - hash.length - 1))}_${hash}`;
}

export class ProviderToolNameMap {
  private readonly canonicalToWire = new Map<string, string>();
  private readonly wireToCanonical = new Map<string, string>();

  constructor(definitions: RuntimeToolDefinition[], private readonly maxLength = 64) {
    const names = [...new Set(definitions.map((definition) => definition.name))];

    for (const name of names.filter((candidate) => VALID_TOOL_NAME.test(candidate) && candidate.length <= maxLength).sort()) {
      this.assign(name, name);
    }
    for (const name of names.filter((candidate) => !this.canonicalToWire.has(candidate)).sort()) {
      let wireName = readableName(name, maxLength);
      for (let attempt = 0; this.wireToCanonical.has(wireName); attempt += 1) {
        wireName = hashedName(name, maxLength, attempt);
      }
      this.assign(name, wireName);
    }
  }

  toWire(canonicalName: string): string {
    return this.canonicalToWire.get(canonicalName) ?? readableName(canonicalName, this.maxLength);
  }

  toCanonical(wireName: string): string {
    return this.wireToCanonical.get(wireName) ?? wireName;
  }

  private assign(canonicalName: string, wireName: string): void {
    this.canonicalToWire.set(canonicalName, wireName);
    this.wireToCanonical.set(wireName, canonicalName);
  }
}
