import type { AgentRuntime, RuntimeRequest, RuntimeResult } from "./runtime.js";
import { allText } from "./runtime.js";

export class MockRuntime implements AgentRuntime {
  readonly kind = "mock" as const;

  async run(request: RuntimeRequest): Promise<RuntimeResult> {
    const source = allText(request.messages);
    const imageCount = request.messages.reduce((count, message) => count + message.content.filter((item) => item.type === "image").length, 0);
    const delegated: string[] = [];
    const pattern = /^(?:user:\s*)?delegate(?:\[([^\]]+)\])?:\s*(.+)$/gim;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source))) {
      const attributes = Object.fromEntries((match[1] ?? "role=general")
        .split(",")
        .map((part) => part.trim().split("=", 2))
        .filter((entry): entry is [string, string] => entry.length === 2));
      const result = await request.executeTool("spawn_agent", {
        task: match[2] ?? "Delegated task",
        role: attributes.role ?? "general",
        route: attributes.route,
      }, `mock-${delegated.length + 1}`);
      delegated.push(JSON.stringify(result));
    }

    const models = /\blist-models\b/i.test(source)
      ? await request.executeTool("list_models", {}, "mock-list-models")
      : null;

    const writeResult = /\bwrite-workspace-file\b/i.test(source)
      ? await request.executeTool("filesystem.write", { path: "contained.txt", content: "written by mock runtime\n" }, "mock-write-workspace")
      : null;

    const repeatedWrite = /\brepeat-workspace-write\b/i.test(source)
      ? await (async () => {
        const first = await request.executeTool("filesystem.write", { path: "repeated.txt", content: "written once\n" }, "mock-repeat-workspace");
        const replay = await request.executeTool("filesystem.write", { path: "repeated.txt", content: "written once\n" }, "mock-repeat-workspace");
        return [first, replay];
      })()
      : null;

    const nonIdempotentCall = /\bnon-idempotent-call\b/i.test(source)
      ? await request.executeTool("shell.exec", { command: "printf should-not-replay" }, "mock-non-idempotent")
      : null;

    const recordedContext = /\brecord-context\b/i.test(source)
      ? await (async () => {
        await request.executeTool("record_context", {
          kind: "decision",
          title: "Use durable context",
          content: "Provider-neutral records are the source of truth after a reset.",
          data: { verified: true },
        }, "mock-record-context");
        await request.executeTool("create_handoff", {
          summary: "Continue from the durable context record.",
          target: "reviewer",
          decisions: ["Keep raw history recoverable"],
          verifiedFacts: ["The context record committed"],
          openWork: ["Review the handoff"],
        }, "mock-create-handoff");
        return request.executeTool("get_context", { eventLimit: 10 }, "mock-get-context");
      })()
      : null;

    const lazyTool = /\blazy-tool-discovery\b/i.test(source)
      ? await (async () => {
        const catalog = await request.executeTool("list_tools", { query: "mcp.fixture.tool19" }, "mock-list-tools");
        const result = await request.executeTool("invoke_tool", { name: "mcp.fixture.tool19", input: { value: "from lazy discovery" } }, "mock-invoke-tool");
        return { catalog, result };
      })()
      : null;

    const lazySkillMatch = source.match(/\bread-skill:([A-Za-z0-9_-]+)\b/i);
    const lazySkill = lazySkillMatch
      ? await (async () => {
        const catalog = await request.executeTool("list_skills", { query: lazySkillMatch[1] }, "mock-list-skills");
        const document = await request.executeTool("read_skill", { name: lazySkillMatch[1] }, "mock-read-skill");
        return { catalog, document };
      })()
      : null;

    const orderedTasks = /\bordered-task-list\b/i.test(source)
      ? await (async () => {
        const started = await request.executeTool("update_task_list", {
          explanation: "Break the work into two ordered steps.",
          tasks: [
            { step: "Inspect the requested state", status: "pending" },
            { step: "Verify the finished state", status: "pending" },
          ],
        }, "mock-task-list-start") as { tasks: Array<{ id: string; step: string; status: string }> };
        const advanced = await request.executeTool("update_task_list", {
          explanation: "The first step is complete; take the next item.",
          tasks: [
            { ...started.tasks[0], status: "completed" },
            { ...started.tasks[1], status: "pending" },
          ],
        }, "mock-task-list-advance") as { tasks: Array<{ id: string; step: string; status: string }> };
        return request.executeTool("update_task_list", {
          explanation: "All ordered work is complete.",
          tasks: advanced.tasks.map((task) => ({ ...task, status: "completed" })),
        }, "mock-task-list-complete");
      })()
      : null;

    const unfinishedTasks = /\bunfinished-task-list\b/i.test(source)
      ? await request.executeTool("update_task_list", {
        explanation: "Record work that will remain unfinished when this deterministic Agent exits.",
        tasks: [
          { step: "Current unfinished item", status: "pending" },
          { step: "Later unfinished item", status: "pending" },
        ],
      }, "mock-task-list-unfinished")
      : null;

    let approval = "";
    if (/\brequest-approval\b/i.test(source) && request.checkpoint?.mockApprovalRequested !== true) {
      request.onCheckpoint({ ...(request.checkpoint ?? {}), mockApprovalRequested: true });
      const approved = await request.requestApproval("command", "Allow mock command", { command: "mock mutation" });
      approval = `Approval was ${approved ? "granted" : "declined"}.\n`;
    }

    const isPlan = request.system.includes("enforced plan mode");
    const progressive = /\bprogressive-response\b/i.test(source);
    const text = isPlan
      ? `# Proposed plan\n\n1. Inspect the requested workspace and constraints.\n2. Execute the task through scoped agents and tools.\n3. Verify outputs and report evidence.\n\nPrompt received: ${source.slice(0, 600)}`
        : progressive
        ? "I’m checking the **first condition**.\n\n## Result\n\n- First condition passed.\n- Final verification passed."
        : /\bpolicy-check\b/i.test(source)
        ? `Policy: ${JSON.stringify({
          planning: request.system.includes("Form a concise plan before acting"),
          evaluation: request.system.includes("independent reviewer agent"),
          delegationDisabled: request.system.includes("Delegation is disabled"),
          contract: request.system.includes("Task contract:"),
        })}`
        : /\bdurable-context-check\b/i.test(source) && request.system.includes("Durable session context")
        ? "Durable context restored from the provider-neutral session record."
        : recordedContext
        ? `Recorded durable context:\n${JSON.stringify(recordedContext)}`
        : unfinishedTasks
        ? `Leaving task list unfinished:\n${JSON.stringify(unfinishedTasks)}`
        : orderedTasks
        ? `Ordered task list completed:\n${JSON.stringify(orderedTasks)}`
        : lazySkill
        ? `Lazy skill loaded:\n${JSON.stringify(lazySkill)}`
        : lazyTool
        ? `Lazy tool completed:\n${JSON.stringify(lazyTool)}`
        : nonIdempotentCall
        ? `Command completed:\n${JSON.stringify(nonIdempotentCall)}`
        : repeatedWrite
        ? `Repeated workspace write completed:\n${JSON.stringify(repeatedWrite)}`
        : writeResult
        ? `Workspace write completed:\n${JSON.stringify(writeResult)}`
        : models
        ? `Available models:\n${JSON.stringify(models)}`
        : delegated.length > 0
        ? `Completed orchestration with ${delegated.length} delegated agent(s).\n${delegated.join("\n")}`
        : `${approval}${imageCount > 0 ? `Images received: ${imageCount}.\n` : ""}Saddlepoint local demo completed the task.\n\n${source.slice(0, 1_200)}`;
    if (progressive) {
      request.onDelta("I’m checking the **first condition**.", { messageId: "mock-progress-1", phase: "commentary" });
      request.onDelta("## Result\n\n- First condition passed.\n- Final verification passed.", { messageId: "mock-progress-2", phase: "final_answer" });
    } else request.onDelta(text);
    return {
      text,
      usage: {
        inputTokens: Math.ceil(source.length / 4),
        outputTokens: Math.ceil(text.length / 4),
        costUsd: 0,
      },
      extensions: { mock: true },
    };
  }
}
