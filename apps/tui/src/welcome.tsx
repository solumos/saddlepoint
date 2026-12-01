import os from "node:os";
import React from "react";
import { Box, Text } from "ink";
import { clean } from "./navigation.js";

export function shortenHome(filePath: string): string {
  const home = os.homedir();
  return home && filePath.startsWith(home) ? `~${filePath.slice(home.length)}` : filePath;
}

export function WelcomeBanner({ workspace, modelLabel, activeTasks, pendingDecisions }: {
  workspace: string;
  modelLabel: string;
  activeTasks: number;
  pendingDecisions: number;
}) {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1} marginBottom={1}>
      <Box justifyContent="space-between">
        <Text bold color="magenta">SADDLEPOINT</Text>
        <Text dimColor>{clean(modelLabel)}</Text>
      </Box>
      <Text dimColor wrap="truncate-end">{clean(shortenHome(workspace))}</Text>
      {(activeTasks > 0 || pendingDecisions > 0) && (
        <Text color={pendingDecisions > 0 ? "yellow" : "cyan"} wrap="truncate-end">
          {activeTasks > 0 ? `${activeTasks} active ${activeTasks === 1 ? "task" : "tasks"} in daemon` : ""}
          {activeTasks > 0 && pendingDecisions > 0 ? " · " : ""}
          {pendingDecisions > 0 ? `${pendingDecisions} pending ${pendingDecisions === 1 ? "decision" : "decisions"} (/decisions)` : ""}
        </Text>
      )}
      <Text dimColor wrap="truncate-end">/resume switch session · /model choose model · /agents inspect · /help shortcuts</Text>
    </Box>
  );
}
