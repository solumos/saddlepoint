import { spawn } from "node:child_process";
import { agentProcessEnvironment, resolveExecutable } from "../executables.js";
import type { AgentRuntime, RuntimeRequest, RuntimeResult } from "./runtime.js";
import { allText, zeroUsage } from "./runtime.js";

function runProcess(command: string, args: string[], request: RuntimeRequest): Promise<RuntimeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: request.workspace,
      env: agentProcessEnvironment(request.permission.allowSecrets, {
        ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}),
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    request.signal.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (request.signal.aborted) return reject(new Error("Agent cancelled"));
      if (code !== 0) return reject(new Error(stderr.join("") || `${command} exited ${code}`));
      const raw = stdout.join("").trim();
      let text = raw;
      let usage = zeroUsage();
      try {
        const parsed = JSON.parse(raw);
        text = parsed.result ?? parsed.output_text ?? parsed.message ?? raw;
        usage = {
          inputTokens: Number(parsed.usage?.input_tokens ?? parsed.usage?.inputTokens ?? 0),
          outputTokens: Number(parsed.usage?.output_tokens ?? parsed.usage?.outputTokens ?? 0),
          costUsd: Number(parsed.total_cost_usd ?? 0),
        };
      } catch {
        // Some CLI versions emit plain text even when JSON output was requested.
      }
      request.onDelta(text);
      resolve({ text, usage, extensions: { command } });
    });
  });
}

export class ClaudeCliRuntime implements AgentRuntime {
  readonly kind = "claude" as const;
  run(request: RuntimeRequest): Promise<RuntimeResult> {
    const prompt = `${request.system}\n\n${allText(request.messages)}`;
    return runProcess(resolveExecutable("claude"), ["-p", prompt, "--model", request.route.model, "--output-format", "json"], request);
  }
}
