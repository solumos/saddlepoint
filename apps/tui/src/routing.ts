import type { Agent } from "@saddlepoint/protocol";

export function routeSummary(agent: Agent): string {
  if (agent.routingPending) return "Choosing model…";
  const thinking = agent.routeSnapshot?.reasoning ?? agent.routingDecision?.reasoning;
  return `${agent.routeSnapshot?.model ?? agent.route}${thinking ? ` · ${thinking} thinking` : ""}`;
}

export function routeDetails(agent: Agent): string {
  const decision = agent.routingDecision;
  const adjudication = decision?.adjudication;
  const route = agent.routeSnapshot;
  const lines = [
    `Routing · ${agent.role} · attempt ${agent.attempt}`,
    agent.routingPending ? "Choosing a model; values below are provisional." : `Model: ${route?.model ?? agent.route}`,
    `Route: ${agent.route}`,
    `Thinking: ${route?.reasoning ?? decision?.reasoning ?? "provider default"}`,
    ...(route ? [`Provider: ${route.provider} · runtime: ${route.runtime}`] : []),
    `Source: ${decision?.source ?? agent.routingSource}`,
  ];
  if (decision?.requested && decision.requested !== agent.route) lines.push(`Requested / configured route: ${decision.requested}`);
  if (decision?.fallbacksTried.length) lines.push(`Provider fallback after: ${decision.fallbacksTried.join(" → ")}`);
  if (adjudication) {
    lines.push("", `Pre-flight: ${adjudication.outcome} · ${adjudication.trigger}`, adjudication.reason,
      `Router: ${adjudication.model} · ${adjudication.durationMs} ms`);
    if (adjudication.confidence !== undefined) lines.push(`Selection confidence: ${Math.round(adjudication.confidence * 100)}%`);
    if (adjudication.intelligence !== undefined) lines.push(`Reasoning demand: ${adjudication.intelligence.toFixed(1)}/3`);
    const candidates = Object.entries(adjudication.candidates ?? {});
    if (candidates.length) {
      lines.push("", "Candidates (router scores):");
      for (const [id, candidate] of candidates) {
        const probability = adjudication.probabilities?.[id];
        lines.push(`${candidate.route}${candidate.reasoning ? ` · ${candidate.reasoning} thinking` : ""}${probability === undefined ? "" : ` · ${(probability * 100).toFixed(1)}%`}`);
      }
    }
    if (adjudication.probabilities?.none !== undefined) lines.push(`No adequate candidate: ${(adjudication.probabilities.none * 100).toFixed(1)}%`);
  } else lines.push("", "No pre-flight explanation recorded.");
  return lines.join("\n");
}
