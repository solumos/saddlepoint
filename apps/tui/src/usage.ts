import type { Agent, Session, Usage } from "@saddlepoint/protocol";
import { clean } from "./navigation.js";

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

export function formatCost(costUsd: number): string {
  if (costUsd <= 0) return "";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function compactUsage(usage?: Usage): string {
  if (!usage) return "";
  const total = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  if (total <= 0) return "";
  const cost = formatCost(usage.costUsd ?? 0);
  return cost ? `${formatTokens(total)} tok · ${cost}` : `${formatTokens(total)} tok`;
}

export function formatUsageReport(session: Session | undefined, agents: Agent[]): string {
  if (!session) return "Open a session first to inspect token and cost usage.";
  const totalIn = agents.reduce((sum, a) => sum + (a.usage.inputTokens ?? 0), 0);
  const totalOut = agents.reduce((sum, a) => sum + (a.usage.outputTokens ?? 0), 0);
  const totalCost = agents.reduce((sum, a) => sum + (a.usage.costUsd ?? 0), 0);
  const lines = [
    `USAGE · ${clean(session.title)}`,
    `Session total: ${formatTokens(totalIn + totalOut)} tokens (${formatTokens(totalIn)} in / ${formatTokens(totalOut)} out)${totalCost > 0 ? ` · ${formatCost(totalCost)}` : ""}`,
  ];
  if (session.budget?.maxTokens || session.budget?.maxCostUsd) {
    lines.push(`Budget: ${[
      session.budget.maxTokens ? `max ${formatTokens(session.budget.maxTokens)} tokens` : "",
      session.budget.maxCostUsd ? `max ${formatCost(session.budget.maxCostUsd)}` : "",
    ].filter(Boolean).join(" · ")}`);
  }
  lines.push("", "Agents:");
  for (const agent of agents) {
    const model = agent.routeSnapshot?.model ?? agent.route;
    const tok = (agent.usage.inputTokens ?? 0) + (agent.usage.outputTokens ?? 0);
    const cost = formatCost(agent.usage.costUsd ?? 0);
    lines.push(`- ${clean(agent.role)} (${agent.status}) · ${model} · ${formatTokens(tok)} tok (${formatTokens(agent.usage.inputTokens)} in / ${formatTokens(agent.usage.outputTokens)} out)${cost ? ` · ${cost}` : ""}`);
  }
  return lines.join("\n");
}
