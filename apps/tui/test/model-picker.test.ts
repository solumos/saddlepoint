import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import React from "react";
import { render } from "ink";
import { AvailableModelRouteSchema } from "@saddlepoint/protocol";
import { ModelPicker } from "../src/model-picker.js";
import { modelOptions, withModelPool } from "../src/model-options.js";
import { clean } from "../src/navigation.js";

for (const columns of [52, 100]) test(`nested provider/model/effort toggles, search, cancellation and failed-save retry at ${columns} columns`, async () => {
  const config = { routes: {
    astra: { provider: "openai", runtime: "api", model: "astra", reasoning: "high", capabilities: ["text"] },
    claude: { provider: "anthropic", runtime: "claude", model: "sonnet", capabilities: ["text"] },
  }, profiles: { default: { defaultRoute: "astra", allowedRoutes: [], roles: {} } } };
  const catalog = Object.entries(config.routes).map(([route, definition]) => AvailableModelRouteSchema.parse({ ...definition, route, templateRoute: route, source: "configured", displayName: definition.model, reasoning: ["low", "high"] }));
  const options = modelOptions(catalog, config, "default");
  const stdin = new PassThrough(); Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = new PassThrough(); Object.assign(stdout, { columns, rows: 15, isTTY: true });
  let frame = "";
  stdout.on("data", (data) => { const text = clean(String(data)); if (text.includes("ROUTING-MODELS")) frame = text; });
  let saved: any;
  let fail = true;
  let cancelled = false;
  const app = render(React.createElement(ModelPicker, { kind: "routing-models", options, active: true, height: 15, message: "Default must stay enabled",
    onSelect: async () => { throw new Error("not single select"); },
    onSave: async (selected) => { const next = withModelPool(config, "default", options, selected); if (fail) { fail = false; throw new Error("Test save failed"); } saved = next; },
    onCancel: () => { cancelled = true; },
  }), { stdin: stdin as any, stdout: stdout as any, debug: true, patchConsole: false, exitOnCtrlC: false });
  const press = async (key: string) => { stdin.write(key); await delay(40); };
  try {
    await delay(100);
    assert.match(frame, /› \[x\] ▸ anthropic/);
    await press(" "); assert.match(frame, /› \[ \] ▸ anthropic/);
    await press("\u001b[B"); await press("\u001b[C"); await press("\u001b[B");
    assert.match(frame, /›   \[x\] ▸ astra/);
    await press("\u001b[C"); await press("\u001b[B");
    assert.match(frame, /›     \[x\] low/);
    await press(" "); assert.match(frame, /\[-\] ▾ openai/); assert.match(frame, /›     \[ \] low/);
    await press("\r"); assert.match(frame, /Test save failed/);
    assert.equal(saved, undefined);
    await press("\r"); assert.deepEqual(saved.profiles.default.allowedRoutes, ["astra"]);
    await press("\u001b[B"); await press(" "); await press("\r");
    assert.match(frame, /Keep at least one/);
    await press(" ");
    await press("sonnet"); assert.match(frame, /sonnet/); assert.doesNotMatch(frame, /▾ openai/);
    await press(" "); assert.match(frame, /› \[x\] ▾ anthropic/, "group toggle includes children even during search");
    assert.ok(frame.split("\n").length <= 16, frame);
    await press("\u001b"); assert.equal(cancelled, true);
  } finally { app.unmount(); app.cleanup(); stdin.destroy(); stdout.destroy(); }
});
