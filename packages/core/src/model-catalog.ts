import type {
  AvailableModelRoute,
  Capability,
  ModelCatalogEntry,
  ModelRoute,
  ModelRouteCatalog,
  ProviderSnapshot,
  RoutingProfile,
} from "@saddlepoint/protocol";
import type { SaddlepointConfig } from "./config.js";

const MODEL_ROUTE_PREFIX = "model/";
const PROVIDER_TEMPLATE_PREFIX = "provider/";

export function providerTemplateRoute(provider: string, runtime: string): string {
  return `${PROVIDER_TEMPLATE_PREFIX}${encodeURIComponent(provider)}/${encodeURIComponent(runtime)}`;
}

export function modelRouteId(templateRoute: string, model: string): string {
  return `${MODEL_ROUTE_PREFIX}${encodeURIComponent(templateRoute)}/${encodeURIComponent(model)}`;
}

export function parseModelRouteId(route: string): { templateRoute: string; model: string } | null {
  if (!route.startsWith(MODEL_ROUTE_PREFIX)) return null;
  const separator = route.indexOf("/", MODEL_ROUTE_PREFIX.length);
  if (separator < 0) return null;
  try {
    const templateRoute = decodeURIComponent(route.slice(MODEL_ROUTE_PREFIX.length, separator));
    const model = decodeURIComponent(route.slice(separator + 1));
    return templateRoute && model ? { templateRoute, model } : null;
  } catch {
    return null;
  }
}

export function routeTemplate(route: string): string {
  return parseModelRouteId(route)?.templateRoute ?? route;
}

export function routeAllowed(route: string, profile: RoutingProfile): boolean {
  const template = routeTemplate(route);
  if (!profile.allowDiscoveredModels && template !== route) return profile.allowedRoutes.includes(route);
  return profile.allowedRoutes.length === 0
    || profile.allowedRoutes.includes(route)
    || profile.allowedRoutes.includes(template)
    || (profile.allowDiscoveredModels && template.startsWith(PROVIDER_TEMPLATE_PREFIX));
}

export function recoverModelRoute(config: SaddlepointConfig, route: string): ModelRoute | undefined {
  const configured = config.routes[route];
  if (configured) return configured;
  const parsed = parseModelRouteId(route);
  const template = parsed ? config.routes[parsed.templateRoute] : undefined;
  return parsed && template ? { ...template, model: parsed.model } : undefined;
}

function modelCapabilities(template: ModelRoute, model: ModelCatalogEntry): Capability[] {
  const capabilities = new Set(template.capabilities);
  const reliableModalities = model.runtime === "codex" || model.provider === "anthropic"
    || model.provider === "google" || model.provider === "openrouter";
  if (reliableModalities) {
    const vision = model.inputModalities.some((item) => item === "image" || item === "vision");
    if (vision) capabilities.add("vision");
    else capabilities.delete("vision");
  }
  if (model.provider === "openrouter") {
    const advertised = Array.isArray(model.detail.supportedParameters)
      ? new Set(model.detail.supportedParameters.map(String))
      : null;
    if (advertised) {
      if (advertised.has("tools")) capabilities.add("tools");
      else capabilities.delete("tools");
      if (advertised.has("structured_outputs") || advertised.has("response_format")) capabilities.add("structured_output");
      else capabilities.delete("structured_output");
    }
  }
  capabilities.add("text");
  return [...capabilities];
}

function discoveredTemplate(model: ModelCatalogEntry): ModelRoute {
  const capabilities = new Set<Capability>(["text", "tools"]);
  if (model.inputModalities.some((item) => item === "image" || item === "vision")) capabilities.add("vision");
  const auth = typeof model.detail.authName === "string" ? model.detail.authName : undefined;
  const baseUrl = typeof model.detail.baseUrl === "string" ? model.detail.baseUrl : undefined;
  return {
    provider: model.provider,
    runtime: model.runtime,
    model: model.id,
    capabilities: [...capabilities],
    ...(auth ? { auth } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
}

function catalogEntry(
  route: string,
  templateRoute: string,
  source: AvailableModelRoute["source"],
  definition: ModelRoute,
  model?: ModelCatalogEntry,
  profileDefault = false,
): AvailableModelRoute {
  return {
    route,
    templateRoute,
    source,
    provider: definition.provider,
    runtime: definition.runtime,
    model: definition.model,
    displayName: model?.displayName ?? definition.model,
    description: model?.description ?? "",
    isDefault: profileDefault || model?.isDefault === true,
    hidden: model?.hidden ?? false,
    capabilities: model ? modelCapabilities(definition, model) : definition.capabilities,
    reasoning: model?.reasoning ?? (definition.reasoning ? [definition.reasoning] : []),
    inputModalities: model?.inputModalities ?? (definition.capabilities.includes("vision") ? ["text", "image"] : ["text"]),
  };
}

function routingMetadata(definition: ModelRoute, model: ModelCatalogEntry | undefined, snapshot: ProviderSnapshot, configured: boolean): NonNullable<AvailableModelRoute["routingMetadata"]> {
  const account = snapshot.accounts.find((item) => item.authenticated && item.provider === definition.provider
    && item.runtime === definition.runtime && (definition.runtime !== "api" || (item.detail.authName ?? undefined) === definition.auth));
  const method = account?.authMethod ?? "";
  const subscription = definition.runtime !== "api" && /chatgpt|claude|oauth/i.test(method) && !/api|key|bedrock|vertex/i.test(method);
  const pricing = model?.detail.pricing as Record<string, unknown> | undefined;
  const number = (value: unknown): number | undefined => value !== undefined && value !== null && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : undefined;
  const input = number(pricing?.prompt);
  const output = number(pricing?.completion);
  const context = number(model?.detail.contextLength ?? model?.detail.maxInputTokens ?? definition.metadata?.contextWindow);
  return {
    authenticated: Boolean(account),
    billing: subscription ? "subscription" : definition.runtime === "api" || /api|key|bedrock|vertex/i.test(method) ? "metered" : "unknown",
    defaultReasoning: definition.reasoning ?? (typeof model?.detail.defaultReasoningEffort === "string" ? model.detail.defaultReasoningEffort : undefined),
    reasoningDescriptions: model?.detail.reasoningDescriptions as Record<string, string> | undefined,
    contextWindow: context && context > 0 ? context : undefined,
    inputCostPerMillion: input === undefined ? number(definition.metadata?.inputCostPerMillion) : input * 1_000_000,
    outputCostPerMillion: output === undefined ? number(definition.metadata?.outputCostPerMillion) : output * 1_000_000,
    // The OpenAI API catalog includes non-generative models and does not advertise their capabilities.
    capabilityEvidence: configured || Boolean(model && (model.runtime === "codex" || model.runtime === "claude"
      || model.provider === "anthropic" || model.provider === "google"
      || (model.provider === "openrouter" && Array.isArray(model.detail.supportedParameters)))),
  };
}

export interface MaterializedModelCatalog {
  catalog: ModelRouteCatalog;
  dynamicRoutes: Record<string, ModelRoute>;
}

export function buildModelRouteCatalog(config: SaddlepointConfig, snapshot: ProviderSnapshot): MaterializedModelCatalog {
  const entries = new Map<string, AvailableModelRoute>();
  const dynamicRoutes: Record<string, ModelRoute> = {};
  const defaultRoutes = new Set(Object.values(config.profiles).map((profile) => profile.defaultRoute));

  for (const [name, definition] of Object.entries(config.routes)) {
    const model = snapshot.models.find((candidate) => candidate.provider === definition.provider
      && candidate.runtime === definition.runtime
      && candidate.id === definition.model);
    const entry = catalogEntry(name, name, "configured", definition, model, defaultRoutes.has(name));
    entry.routingMetadata = routingMetadata(definition, model, snapshot, true);
    entries.set(name, entry);
  }

  for (const model of snapshot.models) {
    const requestedTemplate = typeof model.detail.templateRoute === "string" ? model.detail.templateRoute : undefined;
    const configuredTemplates = Object.entries(config.routes).filter(([name, definition]) => (
      (!requestedTemplate || name === requestedTemplate)
      && definition.provider === model.provider
      && definition.runtime === model.runtime
    ));
    const authenticated = snapshot.accounts.some((account) => account.authenticated
      && account.provider === model.provider
      && account.runtime === model.runtime);
    const templates: Array<readonly [string, ModelRoute, boolean]> = configuredTemplates.length > 0 || !authenticated
      ? configuredTemplates.map(([name, template]) => [name, template, false] as const)
      : [[requestedTemplate ?? providerTemplateRoute(model.provider, model.runtime), discoveredTemplate(model), true] as const];
    for (const [templateName, template, synthetic] of templates) {
      if (!synthetic && template.model === model.id) continue;
      const route = modelRouteId(templateName, model.id);
      const definition: ModelRoute = {
        ...template,
        model: model.id,
        capabilities: modelCapabilities(template, model),
      };
      // Model-specific settings must not leak from the template onto a different generation.
      if (definition.reasoning && !model.reasoning.includes(definition.reasoning)) delete definition.reasoning;
      const metadata = { ...definition.metadata };
      delete metadata.inputCostPerMillion;
      delete metadata.outputCostPerMillion;
      definition.metadata = metadata;
      const entry = catalogEntry(route, templateName, "discovered", definition, model, model.isDefault);
      entry.routingMetadata = routingMetadata(definition, model, snapshot, false);
      definition.metadata = { ...metadata,
        inputCostPerMillion: entry.routingMetadata.inputCostPerMillion,
        outputCostPerMillion: entry.routingMetadata.outputCostPerMillion,
      };
      dynamicRoutes[route] = definition;
      entries.set(route, entry);
    }
  }

  return {
    catalog: {
      routes: [...entries.values()].sort((left, right) => (
        Number(right.isDefault) - Number(left.isDefault)
        || left.provider.localeCompare(right.provider)
        || left.runtime.localeCompare(right.runtime)
        || left.displayName.localeCompare(right.displayName)
      )),
      checkedAt: snapshot.checkedAt,
    },
    dynamicRoutes,
  };
}
