import { ReasoningEffortSchema, type AvailableModelRoute, type ModelRoute } from "@saddlepoint/protocol";
import { DEFAULT_API_AUTH_BY_PROVIDER, orderModelRoutes, type ConfigDocument } from "./settings.js";

export interface ModelOption {
  id: string;
  entry: AvailableModelRoute;
  definition: ModelRoute;
  enabled: boolean;
  savedDefault: boolean;
}

const identity = (route: ModelRoute) => JSON.stringify([route.provider, route.runtime, route.model, route.auth, route.baseUrl, route.temperature, route.maxOutputTokens, route.reasoning]);

/** Each connection/model/effort appears once, even when discovery expands several templates. */
export function modelOptions(catalog: AvailableModelRoute[], config: ConfigDocument, profileName: string): ModelOption[] {
  const profile = config.profiles[profileName];
  const allowed: string[] = profile.allowedRoutes ?? [];
  const result = new Map<string, ModelOption>();
  const ordered = orderModelRoutes(catalog).sort((a, b) => Number(b.source === "configured") - Number(a.source === "configured"));
  for (const entry of ordered) {
    const template = config.routes[entry.templateRoute] ?? {};
    const defaultAuth = entry.source === "discovered" && entry.runtime === "api" && !template.auth
      ? DEFAULT_API_AUTH_BY_PROVIDER[entry.provider]
      : undefined;
    const base: ModelRoute = { ...template, provider: entry.provider, runtime: entry.runtime, model: entry.model, capabilities: entry.capabilities,
      ...(defaultAuth ? { auth: defaultAuth } : {}) };
    const effective = entry.source === "configured" ? config.routes[entry.route]?.reasoning : entry.routingMetadata?.defaultReasoning;
    const supported = (entry.reasoning ?? []).filter((effort): effort is NonNullable<ModelRoute["reasoning"]> => ReasoningEffortSchema.safeParse(effort).success)
      .filter((effort) => entry.provider !== "anthropic" || !["minimal", "ultra"].includes(effort))
      .filter((effort) => entry.runtime !== "claude" || effort !== "none");
    const efforts = [...new Set([...(supported.length ? supported : [undefined]), effective])] as Array<ModelRoute["reasoning"]>;
    const routeEnabled = entry.source === "discovered" && profile.allowDiscoveredModels === false ? allowed.includes(entry.route)
      : !allowed.length || allowed.includes(entry.route) || allowed.includes(entry.templateRoute)
        || (profile.allowDiscoveredModels !== false && entry.templateRoute.startsWith("provider/"));
    for (const reasoning of efforts) {
      const definition = { ...base, reasoning };
      const id = identity(definition);
      const savedDefault = entry.route === profile.defaultRoute && reasoning === effective;
      const enabled = routeEnabled && (profile.automaticReasoning !== false || reasoning === effective);
      const previous = result.get(id);
      if (!previous || savedDefault || (entry.source === "configured" && config.routes[entry.route]?.reasoning === reasoning && !previous.savedDefault)) {
        result.set(id, { id, entry, definition, enabled: enabled || previous?.enabled === true, savedDefault: savedDefault || previous?.savedDefault === true });
      } else if (enabled) previous.enabled = true;
    }
  }
  return [...result.values()];
}

/** Reuse matching configured variants; never overwrite another route or its credentials. */
export function withModelOption(config: ConfigDocument, option: ModelOption): { config: ConfigDocument; routeName: string } {
  const exact = config.routes[option.entry.route];
  const found = exact && identity(exact) === option.id ? option.entry.route
    : Object.keys(config.routes).find((name) => identity(config.routes[name]) === option.id);
  if (found) return { config, routeName: found };
  const slug = `${option.entry.provider}-${option.entry.runtime}-${option.entry.model}-${option.definition.reasoning ?? "default"}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  let routeName = slug;
  for (let n = 2; config.routes[routeName]; n++) routeName = `${slug}-${n}`;
  return { config: { ...config, routes: { ...config.routes, [routeName]: option.definition } }, routeName };
}

export function withModelPool(config: ConfigDocument, profileName: string, options: ModelOption[], selected: string[]): ConfigDocument {
  const chosen = options.filter((option) => selected.includes(option.id));
  if (!chosen.length) throw new Error("Keep at least one model and effort enabled");
  const profile = config.profiles[profileName];
  const required = [profile.defaultRoute, ...Object.values(profile.roles ?? {})] as string[];
  for (const name of required) {
    if (!chosen.some((option) => option.id === identity(config.routes[name]))) {
      throw new Error(`${name} is a saved default or role route; change it before disabling it`);
    }
  }
  let next = config;
  const allowedRoutes = [...required];
  for (const option of chosen) {
    const saved = withModelOption(next, option);
    next = saved.config;
    allowedRoutes.push(saved.routeName);
  }
  return { ...next, profiles: { ...next.profiles, [profileName]: { ...profile,
    allowedRoutes: [...new Set(allowedRoutes)], allowDiscoveredModels: false, automaticReasoning: false,
  } } };
}
