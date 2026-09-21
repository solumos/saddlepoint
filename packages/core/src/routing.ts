import type {
  Capability,
  ModelRoute,
  RoutingDecision,
  RoutingProfile,
} from "@saddlepoint/protocol";
import type { SaddlepointConfig } from "./config.js";
import { routeAllowed } from "./model-catalog.js";

export interface RouteRequest {
  profile: string;
  role: string;
  root?: boolean;
  promptOverrides?: Record<string, string>;
  spawnRoute?: string;
  workflowRoute?: string;
  skillRoute?: string;
  requiredCapabilities?: Capability[];
}

export class RouteResolutionError extends Error {}

function ensureAllowed(route: string, profile: RoutingProfile): void {
  if (!routeAllowed(route, profile)) {
    throw new RouteResolutionError(`Route '${route}' is outside profile allowlist`);
  }
}

function ensureCapabilities(name: string, route: ModelRoute, required: Capability[]): void {
  const missing = required.filter((capability) => !route.capabilities.includes(capability));
  if (missing.length > 0) {
    throw new RouteResolutionError(`Route '${name}' lacks capabilities: ${missing.join(", ")}`);
  }
}

export function parseRouteDirectives(prompt: string): { prompt: string; overrides: Record<string, string> } {
  const overrides: Record<string, string> = {};
  const lines = prompt.split("\n");
  const retained: string[] = [];
  for (const line of lines) {
    const match = /^\s*\/route\s+(.+)\s*$/.exec(line);
    if (!match) {
      retained.push(line);
      continue;
    }
    for (const token of (match[1] ?? "").split(/\s+/)) {
      const [role, route] = token.split("=", 2);
      if (role && route) overrides[role] = route;
    }
  }
  return { prompt: retained.join("\n").trim(), overrides };
}

export function resolveRoute(
  config: SaddlepointConfig,
  request: RouteRequest,
  dynamicRoutes: Readonly<Record<string, ModelRoute>> = {},
): RoutingDecision {
  const profile = config.profiles[request.profile];
  if (!profile) throw new RouteResolutionError(`Unknown routing profile '${request.profile}'`);

  const candidates: Array<{ route?: string; source: RoutingDecision["source"] }> = [
    { route: (request.root === false && request.role === "root" ? undefined : request.promptOverrides?.[request.role]) ?? (request.root !== false ? request.promptOverrides?.root : undefined), source: "prompt" },
    { route: request.spawnRoute, source: "spawn" },
    { route: request.workflowRoute, source: "workflow" },
    { route: request.skillRoute, source: "skill" },
    { route: profile.roles[request.role], source: "role" },
    { route: profile.defaultRoute, source: "global" },
  ];

  const selected = candidates.find((candidate) => candidate.route);
  if (!selected?.route) throw new RouteResolutionError("No model route resolved");
  ensureAllowed(selected.route, profile);
  const route = dynamicRoutes[selected.route] ?? config.routes[selected.route];
  if (!route) throw new RouteResolutionError(`Unknown route '${selected.route}'`);
  ensureCapabilities(selected.route, route, request.requiredCapabilities ?? ["text"]);

  return {
    requested: selected.route,
    selected: selected.route,
    source: selected.source,
    fallbacksTried: [],
    capabilities: route.capabilities,
  };
}

export function fallbackRoutes(
  config: SaddlepointConfig,
  profileName: string,
  failedRoute: string,
  dynamicRoutes: Readonly<Record<string, ModelRoute>> = {},
): string[] {
  const profile = config.profiles[profileName];
  if (!profile) return [];
  return (profile.fallbacks[failedRoute] ?? []).filter(
    (route) => (dynamicRoutes[route] || config.routes[route]) && routeAllowed(route, profile),
  );
}
