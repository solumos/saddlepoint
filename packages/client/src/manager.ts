import type { Session, Snapshot } from "@saddlepoint/protocol";

export interface ManagerGroup {
  id: "review" | "running" | "paused" | "done";
  label: string;
  hint: string;
  sessions: Session[];
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/**
 * Task groups ordered by what they ask of the reader: decisions first, then work in flight, then history.
 * Both clients present the same grouping so the manager and the TUI task list agree.
 */
export function managerGroups(snapshot: Pick<Snapshot, "sessions" | "approvals">): ManagerGroup[] {
  const sessions = snapshot.sessions.filter((session) => session.origin.kind !== "evaluation");
  const pending = new Set(snapshot.approvals.filter((approval) => approval.status === "pending").map((approval) => approval.sessionId));
  const review = sessions.filter((session) => pending.has(session.id));
  const rest = sessions.filter((session) => !pending.has(session.id));
  const groups: ManagerGroup[] = [
    { id: "review", label: "Needs your review", hint: "Waiting on a decision", sessions: review },
    { id: "running", label: "In flight", hint: "Working now", sessions: rest.filter((session) => session.status === "running" || session.status === "queued" || session.status === "waiting_approval") },
    { id: "paused", label: "Paused", hint: "Resume to continue", sessions: rest.filter((session) => session.status === "paused") },
    { id: "done", label: "Finished", hint: "Completed, failed, or stopped", sessions: rest.filter((session) => TERMINAL.has(session.status)) },
  ];
  return groups.filter((group) => group.sessions.length > 0);
}
