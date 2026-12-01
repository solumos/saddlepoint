import React, { useEffect, useState } from "react";
import { Box, Text, useInput, useStdout } from "ink";
import wrapAnsi from "wrap-ansi";
import TextInput from "ink-text-input";
import type { Agent, Approval, Session } from "@saddlepoint/protocol";
import { clean } from "./navigation.js";
import { approvalBody } from "./approval.js";
import { suggestionWindow } from "./commands.js";

type Choice = { label: string; hint?: string; run(): void };

export function Decisions({ approvals, agents, sessions, inspect, close, resolve, reply, height }: {
  approvals: Approval[]; agents: Agent[]; sessions: Session[]; inspect(agentId: string): void; close(): void;
  resolve(approval: Approval, approved: boolean, response?: unknown, alwaysApprove?: boolean): Promise<void>;
  reply(approval: Approval, message: string): Promise<void>; height: number;
}) {
  const { stdout } = useStdout();
  const [scroll, setScroll] = useState(0);
  const [index, setIndex] = useState(0);
  const [answer, setAnswer] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [questionIndex, setQuestionIndex] = useState(0);
  const [mode, setMode] = useState<"choose" | "answer" | "reply">(approvals[0]?.kind === "input" ? "answer" : "choose");
  const [other, setOther] = useState(false);
  const [choice, setChoice] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [details, setDetails] = useState(false);
  const approval = approvals[Math.min(index, approvals.length - 1)];
  const requester = agents.find((agent) => agent.id === approval?.agentId);
  const questions = Array.isArray(approval?.detail.questions) ? approval.detail.questions as Array<Record<string, any>> : [];
  const question = questions[questionIndex];
  const reset = () => { setAnswers({}); setAnswer(""); setMode(approval?.kind === "input" ? "answer" : "choose"); setOther(false); setChoice(0); setQuestionIndex(0); setError(""); };
  useEffect(() => { reset(); setScroll(0); setDetails(false); }, [approval?.id]);
  useEffect(() => { setScroll(0); setChoice(0); setOther(false); }, [questionIndex, mode]);
  useEffect(() => setScroll(0), [details]);
  const options: Array<{ label: string; description?: string }> = mode === "answer" && Array.isArray(question?.options) ? question.options : [];
  const typing = mode === "reply" || (mode === "answer" && (!options.length || other));
  const body = mode === "answer" ? question ? `Question ${questionIndex + 1}/${questions.length}: ${String(question.question ?? question.header ?? question.id)}` : "This provider requests a JSON response:"
    : approval ? details ? JSON.stringify(approval.detail, null, 2) : approvalBody(approval, requester?.workspace ?? sessions.find((session) => session.id === approval.sessionId)?.workspace) : "";
  const attempt = async (action: () => Promise<void>) => {
    if (!approval || busy) return;
    setBusy(true); setError("");
    try { await action(); reset(); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const submit = (approved: boolean, response?: unknown, always = false) => attempt(() => resolve(approval!, approved, response, always));
  const sendAnswer = (value: string) => {
    if (!value.trim()) return;
    if (!question) {
      try { void submit(true, JSON.parse(value)); } catch { setError("Enter valid JSON for this provider's input form."); }
      return;
    }
    const next = { ...answers, [String(question.question ?? question.id ?? questionIndex)]: value };
    if (question.id) next[String(question.id)] = value;
    setAnswers(next); setAnswer("");
    if (questionIndex + 1 < questions.length) setQuestionIndex(questionIndex + 1);
    else void submit(true, { answers: next });
  };
  const sendText = (value: string) => {
    if (mode === "answer") return sendAnswer(value);
    if (value.trim()) void attempt(() => reply(approval!, value.trim()));
  };
  const choices: Choice[] = !approval || typing ? [] : mode === "answer"
    ? [...options.map((option) => ({ label: option.label, hint: option.description, run: () => sendAnswer(option.label) })), { label: "Type my own answer…", run: () => setOther(true) }]
    : [
      approval.kind === "input" ? { label: "Answer", run: () => setMode("answer") } : { label: approval.kind === "plan" ? "Approve plan and start execution" : "Approve once", hint: approval.kind === "plan" ? "Starts a new session to execute this plan." : "Allow this request; keep the current approval policy.", run: () => void submit(true) },
      ...(approval.kind !== "input" && approval.kind !== "plan" ? [{ label: "Approve + skip task prompts", hint: "Skips ordinary approvals for ALL agents in this task. Required approvals still apply.", run: () => void submit(true, undefined, true) }] : []),
      { label: "Deny request", hint: "Reject this request without allowing the action.", run: () => void submit(false) },
      { label: "Deny + send guidance…", hint: "Deny pending requests for this agent and send it guidance.", run: () => setMode("reply") },
    ];
  const selected = Math.min(choice, Math.max(0, choices.length - 1));
  const visibleChoices = suggestionWindow(choices, selected, Math.max(2, Math.min(6, height - 12)));
  const lines = wrapAnsi(clean(body), Math.max(10, (stdout.columns ?? 80) - 6), { hard: true, trim: false }).split("\n");
  const bodyHeight = Math.max(1, height - 9 - visibleChoices.items.length - (typing ? 1 : 0) - (error ? 1 : 0) - (approvals.length > 1 ? 1 : 0));
  const top = Math.min(scroll, Math.max(0, lines.length - bodyHeight));
  useInput((input, key) => {
    if (busy) return;
    if (key.escape) { if (mode === "answer" && other && options.length) setOther(false); else if (mode !== "choose") setMode("choose"); else close(); return; }
    if (key.pageUp || key.pageDown) { setScroll(Math.max(0, Math.min(lines.length - bodyHeight, top + (key.pageDown ? bodyHeight : -bodyHeight)))); return; }
    if (typing) return;
    if (mode === "choose" && input === "d") { setDetails((value) => !value); return; }
    if (mode === "choose" && input === "o" && approval) { inspect(approval.agentId); return; }
    if ((key.leftArrow || key.rightArrow) && mode === "choose") { setIndex((current) => Math.max(0, Math.min(approvals.length - 1, current + (key.rightArrow ? 1 : -1)))); setDetails(false); return; }
    if (key.upArrow || key.downArrow) setChoice(Math.max(0, Math.min(choices.length - 1, selected + (key.downArrow ? 1 : -1))));
    if (key.return) choices[selected]?.run();
  });
  const hint = busy ? "Submitting…" : mode === "reply" ? `Guidance for ${requester?.role ?? "the agent"} · Enter send · Esc back`
      : typing ? "Type your answer · Enter next / submit · Esc back"
        : `↑↓ choose · Enter select · Esc back`;
  return <Box height={height} flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1} overflow="hidden">
    <Text wrap="truncate-end" bold color="yellow">DECISIONS · {approvals.length} pending</Text>
    {approval ? <>
      <Text wrap="truncate-end">{requester?.role ?? "Agent"} · {approval.agentId.slice(0, 6)} · {sessions.find((session) => session.id === approval.sessionId)?.title ?? approval.sessionId}</Text>
      <Text bold wrap="truncate-end">{clean(approval.title)}</Text>
      <Box flexGrow={1} overflow="hidden" flexDirection="column">
        {lines.slice(top, top + bodyHeight).map((line, index) => <Text key={index} wrap="truncate-end">{line || " "}</Text>)}
      </Box>
      <Text dimColor wrap="truncate-end">{top + 1}–{Math.min(lines.length, top + bodyHeight)}/{lines.length} · PgUp/PgDn read{mode === "choose" ? ` · d ${details ? "summary" : "details"} · o agent` : ""}</Text>
      {visibleChoices.items.map((item, index) => <Text key={item.label} wrap="truncate-end" color={visibleChoices.start + index === selected ? "cyan" : undefined}>{visibleChoices.start + index === selected ? "›" : " "} {item.label}</Text>)}
      <Box height={2} overflow="hidden"><Text>{clean(choices[selected]?.hint ?? (mode === "reply" ? "This denies pending requests for this agent and sends your guidance." : ""))}</Text></Box>
      {error && <Text color="red" wrap="truncate-end">{error}</Text>}
      {typing && <Box><Text>{mode === "reply" ? "Reply" : "Answer"} › </Text><TextInput focus={!busy} value={answer} onChange={setAnswer} onSubmit={sendText} /></Box>}
      <Text wrap="truncate-end" dimColor>{hint}</Text>
      {approvals.length > 1 && <Text dimColor wrap="truncate-end">Request {Math.min(index + 1, approvals.length)}/{approvals.length} · ←→ switch requests{mode !== "choose" ? " (Esc first)" : ""}</Text>}
    </> : <Text>No decisions pending.</Text>}
  </Box>;
}

export function CommandOutput({ text, height, close }: { text: string; height: number; close(): void }) {
  const { stdout } = useStdout();
  const [scroll, setScroll] = useState(0);
  const lines = wrapAnsi(clean(text), Math.max(10, (stdout.columns ?? 80) - 6), { hard: true, trim: false }).split("\n");
  const page = Math.max(1, height - 4);
  const top = Math.min(scroll, Math.max(0, lines.length - page));
  useInput((_input, key) => {
    if (key.escape) close();
    const amount = key.pageDown ? page : key.pageUp ? -page : key.downArrow ? 1 : key.upArrow ? -1 : 0;
    if (amount) setScroll(Math.max(0, Math.min(lines.length - page, top + amount)));
  });
  return <Box height={height} flexDirection="column" borderStyle="round" paddingX={1} overflow="hidden">
    <Text bold wrap="truncate-end">COMMAND RESULT</Text>
    <Box flexGrow={1} flexDirection="column" overflow="hidden">{lines.slice(top, top + page).map((line, index) => <Text key={index} wrap="truncate-end">{line || " "}</Text>)}</Box>
    <Text dimColor wrap="truncate-end">↑↓ / PgUp/PgDn scroll · Esc back</Text>
  </Box>;
}
