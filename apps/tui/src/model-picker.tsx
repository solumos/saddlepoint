import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { suggestionWindow } from "./commands.js";
import type { ModelOption } from "./model-options.js";

interface Row { id: string; label: string; depth: number; parent?: string; options: ModelOption[]; option?: ModelOption }
const providerId = (option: ModelOption) => option.entry.provider;
const modelId = (option: ModelOption) => `${option.entry.provider}/${option.entry.runtime}/${option.entry.model}`;

export function ModelPicker({ kind, options, height, active, message, initialQuery = "", onSelect, onSave, onCancel }: {
  kind: "model" | "default-model" | "routing-models"; options: ModelOption[]; height: number; active: boolean; message: string; initialQuery?: string;
  onSelect(option?: ModelOption): Promise<void>; onSave(selected: string[]): Promise<void>; onCancel(): void;
}) {
  const pool = kind === "routing-models";
  const saved = options.find((option) => option.savedDefault);
  const [expanded, setExpanded] = useState<string[]>(!pool && saved ? [providerId(saved), modelId(saved)] : []);
  const [selected, setSelected] = useState(options.filter((option) => option.enabled).map((option) => option.id));
  const [query, setQuery] = useState(initialQuery);
  const [focus, setFocus] = useState(!pool && saved ? saved.id : "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const rows: Row[] = [];
  if (kind === "model" && (!query || "auto jev".includes(query.toLowerCase()))) rows.push({ id: "auto", label: "Auto · Jev", depth: 0, options: [] });
  for (const provider of new Set(options.map(providerId))) {
    const children = options.filter((option) => providerId(option) === provider);
    const matches = children.filter((option) => `${option.entry.provider} ${option.entry.runtime} ${option.entry.model} ${option.entry.displayName} ${option.definition.reasoning ?? "provider default"}`.toLowerCase().includes(query.toLowerCase()));
    if (!matches.length) continue;
    rows.push({ id: provider, label: provider, depth: 0, options: children });
    if (!query && !expanded.includes(provider)) continue;
    for (const model of new Set(matches.map(modelId))) {
      const variants = children.filter((option) => modelId(option) === model);
      const entry = variants[0]!.entry;
      rows.push({ id: model, label: `${entry.displayName} · ${entry.runtime}`, depth: 1, parent: provider, options: variants });
      if (!query && !expanded.includes(model)) continue;
      for (const option of matches.filter((item) => modelId(item) === model)) rows.push({ id: option.id,
        label: `${option.definition.reasoning ?? "Provider default"}${option.savedDefault ? " (saved default)" : ""}${variants.filter((item) => item.definition.reasoning === option.definition.reasoning).length > 1 ? ` · ${option.entry.route}` : ""}`,
        depth: 2, parent: model, options: [option], option });
    }
  }
  const index = Math.max(0, rows.findIndex((row) => row.id === focus));
  const current = rows[index];
  const visible = suggestionWindow(rows, index, Math.max(1, height - 5));
  const run = async (action: () => Promise<void>) => {
    setSaving(true); setError("");
    try { await action(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  };
  const toggleExpanded = (id: string) => setExpanded((value) => value.includes(id) ? value.filter((item) => item !== id) : [...value, id]);
  useInput((input, key) => {
    if (key.escape) { onCancel(); return; }
    if (key.upArrow || key.downArrow) { setFocus(rows[(index + (key.downArrow ? 1 : -1) + rows.length) % rows.length]?.id ?? ""); return; }
    if (key.leftArrow && current) {
      if (expanded.includes(current.id)) toggleExpanded(current.id);
      else if (current.parent) { setExpanded((value) => value.filter((id) => id !== current.parent)); setFocus(current.parent); }
      return;
    }
    if (key.rightArrow && current && !current.option && current.id !== "auto") {
      if (!expanded.includes(current.id)) toggleExpanded(current.id);
      else setFocus(rows[index + 1]?.id ?? current.id);
      return;
    }
    if (input === " " && pool && current) {
      const ids = current.options.map((option) => option.id);
      const all = ids.every((id) => selected.includes(id));
      setSelected((value) => all ? value.filter((id) => !ids.includes(id)) : [...new Set([...value, ...ids])]);
      setError(""); return;
    }
    if (key.return) {
      if (pool) void run(() => onSave(selected));
      else if (current?.option || current?.id === "auto") void run(() => onSelect(current.option));
      else if (current) {
        if (query || expanded.includes(current.id)) setFocus(rows[index + 1]?.id ?? current.id);
        else toggleExpanded(current.id);
      }
      return;
    }
    if (key.backspace || key.delete) { setQuery((value) => value.slice(0, -1)); setFocus(""); return; }
    if (!key.ctrl && !key.meta && !key.tab && input) { setQuery((value) => value + input.replace(/[\u0000-\u001f\u007f]/g, "")); setFocus(""); }
  }, { isActive: active && !saving });
  return <Box flexDirection="column" height={height} overflow="hidden" paddingX={1}>
    <Text bold color="cyan" wrap="truncate-end">{kind.toUpperCase()} · provider → model → effort</Text>
    <Text dimColor wrap="truncate-end">Search: {query || "all"}</Text>
    {visible.items.map((row) => {
      const count = row.options.filter((option) => selected.includes(option.id)).length;
      const check = pool ? count === row.options.length ? "[x]" : count ? "[-]" : "[ ]" : row.options.some((option) => option.savedDefault) ? "●" : "○";
      return <Text key={row.id} color={row.id === current?.id ? "cyan" : undefined} wrap="truncate-end">{row.id === current?.id ? "›" : " "} {"  ".repeat(row.depth)}{check} {row.option || row.id === "auto" ? "" : query || expanded.includes(row.id) ? "▾ " : "▸ "}{row.label}</Text>;
    })}
    {!rows.length && <Text dimColor>No matches</Text>}
    <Box flexGrow={1} />
    <Text color={error ? "red" : "gray"} wrap="truncate-end">{saving ? "Saving…" : error || message}</Text>
    <Text dimColor wrap="truncate-end">↑↓ move · ←→ fold · type to search</Text>
    <Text dimColor wrap="truncate-end">{pool ? "Space toggle group · Enter save · Esc cancel" : "Enter select/open · Esc cancel"}</Text>
  </Box>;
}
