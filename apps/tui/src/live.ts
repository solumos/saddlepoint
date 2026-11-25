import type { HarnessClient } from "@saddlepoint/client";
import type { EventPage, HarnessEvent, Snapshot } from "@saddlepoint/protocol";
import { applyActivity, type ActivityMap } from "./activity.js";

export type ConnectionState = "connecting" | "open" | "reconnecting";

// Coalesce event bursts, serialize snapshot reads, and replay after a dropped connection.
export function watchSession(client: Pick<HarnessClient, "subscribe" | "snapshot" | "rpc">, sessionId: string | undefined, since: number, callbacks: {
  activity(value: ActivityMap): void;
  snapshot(value: Snapshot): void;
  connection(value: ConnectionState): void;
  error(message: string): void;
  history?(events: HarnessEvent[], nextBefore: number | null | undefined, loading: boolean): void;
}, cached?: { events: HarnessEvent[]; nextBefore: number | null | undefined }) {
  let stopped = false;
  let cursor = Math.min(since, cached?.events.at(-1)?.sequence ?? since);
  let activities: ActivityMap = {};
  let buffered: HarnessEvent[] = [];
  let history: HarnessEvent[] = cached?.events ?? [];
  let nextBefore: number | null | undefined = cached?.nextBefore;
  let loading = false;
  const publishHistory = () => callbacks.history?.(history, nextBefore, loading);
  const merge = (events: HarnessEvent[]) => {
    history = [...new Map([...history, ...events].map((event) => [event.sequence, event])).values()].sort((a, b) => a.sequence - b.sequence);
  };
  let hydrating = Boolean(sessionId);
  let refreshPending = false;
  let refreshing = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let retryDelay = 1000;
  let generation = 0;
  const refresh = async () => {
    if (refreshing || stopped) return;
    refreshing = true; refreshPending = false;
    try { const snapshot = await client.snapshot(); if (!stopped) callbacks.snapshot(snapshot); }
    catch (error) { if (!stopped) callbacks.error(String(error)); }
    finally { refreshing = false; if (refreshPending && !stopped) schedule(); }
  };
  const schedule = () => {
    if (flushTimer || stopped) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      if (!hydrating) {
        for (const event of buffered) activities = applyActivity(activities, event);
        if (callbacks.history) merge(buffered);
        buffered = [];
        publishHistory();
        callbacks.activity(activities);
      }
      if (refreshPending) void refresh();
    }, 100);
  };
  const connect = () => {
    const attempt = ++generation;
    callbacks.connection(attempt === 1 ? "connecting" : "reconnecting");
    unsubscribe = client.subscribe(cursor, (event) => {
      if (stopped || attempt !== generation || event.sequence <= cursor) return;
      cursor = event.sequence;
      if (event.sessionId === sessionId) buffered.push(event);
      refreshPending = true; schedule();
    }, (state) => {
      if (stopped || attempt !== generation) return;
      if (state === "open") {
        retryDelay = 1000; callbacks.connection("open"); refreshPending = true; schedule();
      } else {
        ++generation;
        callbacks.connection("reconnecting");
        unsubscribe?.();
        retryTimer = setTimeout(connect, retryDelay);
        retryDelay = Math.min(10_000, retryDelay * 2);
      }
    });
  };
  for (const event of history) activities = applyActivity(activities, event);
  callbacks.activity(activities);
  connect();
  const loadPage = async (before?: number) => {
    if (!sessionId || loading || stopped) return;
    loading = true; publishHistory();
    try {
      if (callbacks.history) {
        const page = await client.rpc<EventPage>("events.page", { sessionId, before, limit: 300 });
        if (stopped) return;
        if (before !== undefined || nextBefore === undefined) nextBefore = page.nextBefore;
        merge(page.events);
        for (const event of page.events) activities = applyActivity(activities, event);
      } else {
        const events = await client.rpc<HarnessEvent[]>("events.list", { since: 0, sessionId });
        if (!stopped) for (const event of events) activities = applyActivity(activities, event);
      }
    } catch (error) { if (!stopped) callbacks.error(`Activity history unavailable: ${String(error)}`); }
    finally { if (!stopped) { loading = false; hydrating = false; publishHistory(); schedule(); } }
  };
  if (sessionId) void loadPage();
  return Object.assign(() => { stopped = true; ++generation; unsubscribe?.(); clearTimeout(flushTimer); clearTimeout(retryTimer); }, {
    loadOlder: () => nextBefore === null ? Promise.resolve() : loadPage(nextBefore),
  });
}
