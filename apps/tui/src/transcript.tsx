import React from "react";
import { Box, Text } from "ink";
import wrapAnsi from "wrap-ansi";
import type { ConversationEntry } from "@saddlepoint/client";
import { ActionList, coalesceStepActions, type ActionLookup, type ActionMode } from "./action-list.js";
import { renderMarkdown } from "./markdown.js";
import { buildTranscriptBlocks, clean, type TranscriptBlock } from "./navigation.js";

function renderLines(text: string, width: number, markdown: boolean): string[] {
  const safeWidth = Math.max(8, width - 2);
  if (markdown) return renderMarkdown(text, safeWidth).split("\n");
  return wrapAnsi(clean(text), safeWidth, { hard: true, trim: true }).split("\n");
}

export function estimateBlockLines(block: TranscriptBlock, width: number, mode: ActionMode = "compact", lookup?: ActionLookup): number {
  if (block.kind === "steps") {
    const actions = coalesceStepActions(block.entries, lookup);
    if (mode === "collapsed") {
      const failed = actions.filter((item) => item.kind === "tool" && item.status === "failed").length;
      return 2 + failed;
    }
    const toolCount = actions.filter((item) => item.kind === "tool").length;
    const shown = mode === "expanded" ? actions.length : Math.min(toolCount || actions.length, 6) + (toolCount > 6 ? 1 : 0);
    return Math.max(2, shown + 2);
  }
  return renderLines(block.text, width, block.kind === "answer").length + 1;
}

function PrefixedBlock({ marker, markerColor, text, width, markdown = false, color, dim = false }: {
  marker: string;
  markerColor?: "cyan" | "magenta" | "yellow" | "gray" | "red" | "green";
  text: string;
  width: number;
  markdown?: boolean;
  color?: "cyan" | "magenta" | "yellow" | "gray" | "red";
  dim?: boolean;
}) {
  const lines = renderLines(text, width, markdown);
  return (
    <Box flexDirection="column" width={width}>
      {lines.map((line, index) => (
        <Text key={index} color={color} dimColor={dim} wrap="truncate-end">
          <Text color={markerColor ?? color ?? "cyan"}>{index === 0 ? marker.padEnd(2) : "  "}</Text>
          {line || " "}
        </Text>
      ))}
    </Box>
  );
}

export function TranscriptBlockView({ block, width, mode = "compact", actionLookup }: {
  block: TranscriptBlock;
  width: number;
  mode?: ActionMode;
  actionLookup?: ActionLookup;
}) {
  if (block.kind === "user") {
    return (
      <Box flexDirection="column" marginBottom={1}>
        <PrefixedBlock marker="›" markerColor="magenta" color="magenta" text={block.text} width={width} />
      </Box>
    );
  }
  if (block.kind === "answer") {
    return (
      <Box flexDirection="column" marginBottom={1}>
        <PrefixedBlock marker="●" markerColor="cyan" text={block.text} width={width} markdown />
      </Box>
    );
  }
  if (block.kind === "system") {
    return (
      <Box flexDirection="column" marginBottom={1}>
        <PrefixedBlock marker="!" markerColor={block.error ? "red" : "yellow"} color={block.error ? "red" : "yellow"} text={block.text} width={width} />
      </Box>
    );
  }
  const actions = coalesceStepActions(block.entries, actionLookup);
  return (
    <Box flexDirection="column" width={width} marginBottom={1}>
      <ActionList actions={actions} mode={mode} />
    </Box>
  );
}

export function LiveTurnView({ entries, width, mode = "compact", actionLookup, hideSteps = false }: {
  entries: ConversationEntry[];
  width: number;
  mode?: ActionMode;
  actionLookup?: ActionLookup;
  hideSteps?: boolean;
}) {
  if (!entries.length) return null;
  const blocks = buildTranscriptBlocks(entries).filter((block) => !hideSteps || block.kind !== "steps");
  if (!blocks.length) return null;
  return (
    <Box flexDirection="column">
      {blocks.map((block) => (
        <TranscriptBlockView key={block.id} block={block} width={width} mode={mode} actionLookup={actionLookup} />
      ))}
    </Box>
  );
}
