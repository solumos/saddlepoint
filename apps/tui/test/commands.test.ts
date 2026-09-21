import assert from "node:assert/strict";
import test from "node:test";
import { buildTuiFollowupCommand, suggestionWindow, tuiCommandMatches } from "../src/commands.js";

test("TUI suggestions share GUI commands and retain operational commands", () => {
  assert.deepEqual(tuiCommandMatches("dan", "followup").map((item) => item.id), ["dangerous"]);
  assert.equal(tuiCommandMatches("", "followup").some((item) => item.id === "workflow"), false);
  assert.equal(tuiCommandMatches("workf", "task").some((item) => item.id === "workflow"), true);
  assert.equal(tuiCommandMatches("sess", "followup").some((item) => item.id === "sessions"), true);
  assert.equal(tuiCommandMatches("yolo", "task")[0]?.id, "dangerous");
});

test("suggestion windows keep keyboard selection visible", () => {
  const values = Array.from({ length: 12 }, (_, index) => index);
  assert.deepEqual(suggestionWindow(values, 0, 4), { items: [0, 1, 2, 3], start: 0 });
  assert.deepEqual(suggestionWindow(values, 7, 4), { items: [5, 6, 7, 8], start: 5 });
  assert.deepEqual(suggestionWindow(values, 11, 4), { items: [8, 9, 10, 11], start: 8 });
});

test("follow-up commands include only explicit composer overrides", () => {
  assert.deepEqual(buildTuiFollowupCommand("Continue", {
    images: [], tools: [], skills: [],
  }), { type: "steer", message: "Continue", images: [] });

  assert.deepEqual(buildTuiFollowupCommand("Use the reviewer", {
    images: [], route: "provider/model", capabilityMode: "all", tools: [], skills: ["review"], approvalMode: "unrestricted",
  }), {
    type: "steer", message: "Use the reviewer", images: [], route: "provider/model",
    capabilityMode: "all", skills: ["review"], approvalMode: "unrestricted",
  });

  assert.deepEqual(buildTuiFollowupCommand("Use exact tools", {
    images: [], capabilityMode: "custom", tools: ["filesystem.read"], skills: [],
  }), {
    type: "steer", message: "Use exact tools", images: [], capabilityMode: "custom",
    tools: ["filesystem.read"], skills: [],
  });
});
