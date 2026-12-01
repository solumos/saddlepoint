import assert from "node:assert/strict";
import test from "node:test";
import { AvailableModelRouteSchema, type ModelRoute } from "@saddlepoint/protocol";
import { modelOptions, withModelOption, withModelPool } from "../src/model-options.js";

const routes: Record<string, ModelRoute> = {
  low: { provider: "openai", runtime: "api", model: "test", reasoning: "low", auth: "api-key", capabilities: ["text"] },
  high: { provider: "openai", runtime: "api", model: "test", reasoning: "high", auth: "api-key", capabilities: ["text"] },
  claude: { provider: "anthropic", runtime: "claude", model: "sonnet", capabilities: ["text"] },
};
const config = { routes, profiles: { default: { defaultRoute: "high", allowedRoutes: [], roles: {} } } };
const catalog = Object.entries(routes).map(([name, definition]) => AvailableModelRouteSchema.parse({ ...definition, route: name, templateRoute: name, source: "configured", displayName: definition.model, reasoning: ["low", "high"] }));

test("model pool deduplicates efforts, preserves the default and stores exact enabled variants", () => {
  const options = modelOptions(catalog, config, "default");
  assert.equal(options.filter((option) => option.entry.provider === "openai").length, 2);
  assert.equal(options.filter((option) => option.savedDefault).length, 1);
  const high = options.find((option) => option.savedDefault)!;
  assert.equal(withModelOption(config, high).routeName, "high");
  assert.throws(() => withModelPool(config, "default", options, []), /at least one/);
  assert.throws(() => withModelPool(config, "default", options, options.filter((option) => !option.savedDefault).map((option) => option.id)), /saved default/);
  const next = withModelPool(config, "default", options, [high.id]);
  assert.deepEqual(next.profiles.default.allowedRoutes, ["high"]);
  assert.equal(next.profiles.default.allowDiscoveredModels, false);
  assert.equal(next.profiles.default.automaticReasoning, false);
  assert.deepEqual(modelOptions(catalog, next, "default").filter((option) => option.enabled).map((option) => option.id), [high.id]);
  assert.deepEqual(config.profiles.default.allowedRoutes, [], "input remains untouched");

  const claude = options.find((option) => option.entry.provider === "anthropic" && option.definition.reasoning === "high")!;
  const saved = withModelOption(config, claude);
  assert.equal(saved.config.routes[saved.routeName].reasoning, "high");
  assert.equal(saved.config.routes.claude.reasoning, undefined, "existing route is not overwritten");
  assert.equal(withModelOption(saved.config, claude).routeName, saved.routeName);
  const defaultOnly = modelOptions(catalog, { ...config, profiles: { default: { ...config.profiles.default, defaultRoute: "claude" } } }, "default").find((option) => option.savedDefault)!;
  assert.equal(defaultOnly.definition.reasoning, undefined, "provider default is distinct from an explicit effort");
});
