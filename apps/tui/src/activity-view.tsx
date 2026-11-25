import React, { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { Agent, Session } from "@saddlepoint/protocol";
import { turnStatus, type ActivityMap } from "./activity.js";
import type { ConnectionState } from "./live.js";

export function TurnActivity({ session, agents, activities, connection, submitting }: {
  session?: Session; agents: Agent[]; activities: ActivityMap; connection: ConnectionState; submitting: boolean;
}) {
  const [clock, setClock] = useState(Date.now());
  const status = session ? turnStatus(session, agents, activities, clock) : undefined;
  const animate = connection === "open" && (submitting || status?.busy);
  useEffect(() => {
    if (!animate) return;
    const timer = setInterval(() => setClock(Date.now()), 250);
    return () => clearInterval(timer);
  }, [animate]);
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  const disconnected = connection !== "open";
  const label = disconnected ? connection === "connecting" ? "Connecting…" : "Connection lost · reconnecting…"
    : submitting ? "Sending…" : status?.label ?? "Ready";
  const color = disconnected || status?.label === "Needs your decision" || status?.label === "Paused" ? "yellow"
    : status?.label === "Turn failed" ? "red" : animate ? "cyan" : "green";
  return <Box flexDirection="column" marginTop={1}>
    <Text color={color} bold>{animate ? frames[Math.floor(clock / 250) % frames.length] : disconnected ? "!" : status?.label === "Turn complete" ? "✓" : "●"} {label}
      {!disconnected && !submitting && status && <Text dimColor> {status.role ? `· ${status.role} ` : ""}{status.duration ? `· ${status.duration} ` : ""}{status.active > 1 ? `· ${status.active} agents working ` : ""}{status.waiting ? `· ${status.waiting} waiting for you ` : ""}{status.queued ? `· ${status.queued} messages queued` : ""}</Text>}
    </Text>
    {disconnected ? <Text dimColor>Live state unavailable. Work may still be running in the daemon.</Text>
      : status?.quiet ? <Text dimColor>{status.quiet}. Still awaiting the provider.</Text> : null}
    {status?.busy && !disconnected && <Text dimColor>/pause · /cancel · send another message to queue guidance</Text>}
    {status?.label === "Paused" && !disconnected && <Text dimColor>/resume to continue · /cancel to stop</Text>}
  </Box>;
}
