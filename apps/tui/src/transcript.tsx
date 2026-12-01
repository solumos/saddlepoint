import React from "react";
import { Box, Text } from "ink";
import wrapAnsi from "wrap-ansi";
import type { ConversationEntry } from "@saddlepoint/client";
import { renderMarkdown } from "./markdown.js";
import { buildTranscriptBlocks, clean, type TranscriptBlock } from "./navigation.js";

function renderLines(text: string, width: number, markdown: boolean): string[] {
  const safeWidth = Math.max(8, width - 2);
  if (markdown) return renderMarkdown(text, safeWidth).split("\n");
  return wrapAnsi(clean(text), safeWidth, { hard: true, trim: true }).split("\n");
}

export function estimateBlockLines(block: TranscriptBlock, width: number, expanded: boolean): number {
  if (block.kind === "steps") {
    if (!expanded) return 2; // 1 line + marginBottom
    return block.entries.reduce((sum, entry) => sum + renderLines(entry.text, width, entry.phase !== "tool").length, 0) + 1;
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

export function TranscriptBlockView({ block, width, expanded }: {
  block: TranscriptBlock;
  width: number;
  expanded: boolean;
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
  // Steps block (commentary + tool events)
  if (!expanded) {
    const count = block.entries.length;
    const latest = block.entries.at(-1);
    const preview = latest ? clean(latest.text).replace(/\s+/g, " ").trim().slice(0, Math.max(12, width - 34)) : "";
    return (
      <Box flexDirection="column" marginBottom={1}>
        <Text color="gray" wrap="truncate-end">
          ▸ {count} {count === 1 ? "step" : "steps"}{preview ? ` · ${preview}` : ""} · Ctrl+O to expand
        </Text>
      </Box>
    );
  }
  return (
    <Box flexDirection="column" marginBottom={1}>
      {block.entries.map((entry) => entry.phase === "tool"
        ? <PrefixedBlock key={entry.id} marker="⎿" markerColor="gray" color="gray" text={entry.text} width={width} />
        : <PrefixedBlock key={entry.id} marker="⋯" markerColor="gray" dim text={entry.text} width={width} markdown />)}
    </Box>
  );
}

export function LiveTurnView({ entries, width, expanded }: {
  entries: ConversationEntry[];
  width: number;
  expanded: boolean;
}) {
  if (!entries.length) return null;
  const blocks = buildTranscriptBlocks(entries);
  return (
    <Box flexDirection="column">
      {blocks.map((block) => (
        <TranscriptBlockView key={block.id} block={block} width={width} expanded={expanded} />
      ))}
    </Box>
  );
}
