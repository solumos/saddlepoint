import os from "node:os";
import React from "react";
import { Box, Text } from "ink";
import { clean } from "./navigation.js";

export function shortenHome(filePath: string): string {
  const home = os.homedir();
  return home && filePath.startsWith(home) ? `~${filePath.slice(home.length)}` : filePath;
}

const SADDLE_EMBLEM = [
  "   ╭─╮       ╭─╮   ",
  "  ╱   ╲_____╱   ╲  ",
  " ╱       ◈       ╲ ",
  " ╲    ╭─────╮    ╱ ",
  "  ╰──╯       ╰──╯  ",
] as const;

const WORDMARK = [
  "▄▀▀ ▄▀▄ █▀▄ █▀▄ █   █▀▀ █▀▄ ▄▀▄ ▀█▀ █▄ █ ▀█▀",
  "▀▀▄ █▀█ █ █ █ █ █   █▀▀ █▀  █ █  █  █ ▀█  █ ",
  "▀▀  ▀ ▀ ▀▀  ▀▀  ▀▀▀ ▀▀▀ ▀   ▀▄▀ ▀▀▀ ▀  ▀  ▀ ",
] as const;

function SaddleEmblem() {
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text color="cyan">{SADDLE_EMBLEM[0]}</Text>
      <Text color="cyan">{SADDLE_EMBLEM[1]}</Text>
      <Text>
        <Text color="cyan"> ╱       </Text>
        <Text color="yellow" bold>◈</Text>
        <Text color="cyan">       ╲ </Text>
      </Text>
      <Text color="magenta">{SADDLE_EMBLEM[3]}</Text>
      <Text color="magenta">{SADDLE_EMBLEM[4]}</Text>
    </Box>
  );
}

export function WelcomeBanner({ workspace, modelLabel, activeTasks, pendingDecisions, width = 88 }: {
  workspace: string;
  modelLabel: string;
  activeTasks: number;
  pendingDecisions: number;
  width?: number;
}) {
  const wide = width >= 72;
  const statusLine = activeTasks > 0 || pendingDecisions > 0
    ? [
      activeTasks > 0 ? `${activeTasks} active ${activeTasks === 1 ? "task" : "tasks"} in daemon` : "",
      pendingDecisions > 0 ? `${pendingDecisions} pending ${pendingDecisions === 1 ? "decision" : "decisions"} (/decisions)` : "",
    ].filter(Boolean).join(" · ")
    : undefined;

  return (
    <Box flexDirection="column" width="100%" borderStyle="round" borderColor="gray" paddingX={1}>
      {wide ? (
        <Box gap={2} width="100%">
          <SaddleEmblem />
          <Box flexDirection="column" flexGrow={1} flexShrink={1}>
            <Text color="magenta" bold>{WORDMARK[0]}</Text>
            <Text color="magenta">{WORDMARK[1]}</Text>
            <Text color="cyan">{WORDMARK[2]}</Text>
            <Box justifyContent="space-between" width="100%" gap={2}>
              <Text dimColor wrap="truncate-end">SADDLEPOINT · {clean(shortenHome(workspace))}</Text>
              <Text dimColor wrap="truncate-end">{clean(modelLabel)}</Text>
            </Box>
            {statusLine
              ? <Text color={pendingDecisions > 0 ? "yellow" : "cyan"} wrap="truncate-end">{statusLine}</Text>
              : <Text dimColor wrap="truncate-end">/resume switch session · /model choose model · /agents inspect · /help shortcuts</Text>}
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column" width="100%">
          <Box justifyContent="space-between" width="100%" gap={1}>
            <Text bold color="magenta"><Text color="yellow">◈ </Text>SADDLEPOINT</Text>
            <Text dimColor wrap="truncate-end">{clean(modelLabel)}</Text>
          </Box>
          <Text dimColor wrap="truncate-end">{clean(shortenHome(workspace))}</Text>
          {statusLine && (
            <Text color={pendingDecisions > 0 ? "yellow" : "cyan"} wrap="truncate-end">{statusLine}</Text>
          )}
        </Box>
      )}
      {(wide && statusLine) || !wide ? (
        <Box marginTop={wide ? 0 : 1}>
          <Text dimColor wrap="truncate-end">/resume switch session · /model choose model · /agents inspect · /help shortcuts</Text>
        </Box>
      ) : null}
    </Box>
  );
}
