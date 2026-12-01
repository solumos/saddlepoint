import { describe, expect, it } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeStreamTracker } from "../src/providers/claude.js";

const streamEvent = (uuid: string, event: Record<string, unknown>) => ({
  type: "stream_event",
  uuid,
  event,
}) as unknown as SDKMessage;

describe("ClaudeStreamTracker", () => {
  it("assigns one stable messageId across content_block_delta chunks with distinct SDK uuids", () => {
    const tracker = new ClaudeStreamTracker();
    expect(tracker.consume(streamEvent("u0", { type: "message_start", message: { id: "msg_01" } }))).toBeUndefined();
    const first = tracker.consume(streamEvent("u1", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "I" } }));
    const second = tracker.consume(streamEvent("u2", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "'ll expl" } }));
    const third = tracker.consume(streamEvent("u3", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ore." } }));
    expect(first).toEqual({ text: "I", messageId: "msg_01:0" });
    expect(second).toEqual({ text: "'ll expl", messageId: "msg_01:0" });
    expect(third).toEqual({ text: "ore.", messageId: "msg_01:0" });

    expect(tracker.consume(streamEvent("u4", { type: "message_stop" }))).toBeUndefined();
    expect(tracker.consume(streamEvent("u5", { type: "message_start", message: { id: "msg_02" } }))).toBeUndefined();
    const next = tracker.consume(streamEvent("u6", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Next message" } }));
    expect(next).toEqual({ text: "Next message", messageId: "msg_02:0" });
  });

  it("keeps a stable fallback messageId even if message_start is omitted", () => {
    const tracker = new ClaudeStreamTracker();
    const a = tracker.consume(streamEvent("u1", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } }));
    const b = tracker.consume(streamEvent("u2", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } }));
    expect(a?.messageId).toBe("u1:0");
    expect(b?.messageId).toBe("u1:0");
  });
});
