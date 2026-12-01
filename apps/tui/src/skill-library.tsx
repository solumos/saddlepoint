import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { HarnessClient } from "@saddlepoint/client";
import type { SkillDocument, SkillSource, SkillSummary } from "@saddlepoint/protocol";
import { suggestionWindow } from "./commands.js";
import { clean } from "./navigation.js";
import type { ConfigDocument } from "./settings.js";

const SOURCE_ORDER: readonly SkillSource[] = ["workspace", "builtin", "shared", "claude", "codex", "cursor"];
const SOURCE_FILTERS: readonly ("all" | SkillSource)[] = ["all", "builtin", "workspace", "shared", "claude", "codex", "cursor"];

function sourceLabel(source: SkillSource): string {
  if (source === "builtin") return "Built-in (Saddlepoint)";
  if (source === "workspace") return "Workspace";
  if (source === "shared") return "Personal (~/.agents)";
  if (source === "claude") return "Imported (~/.claude)";
  if (source === "codex") return "Imported (~/.codex)";
  return "Imported (~/.cursor)";
}

function compact(value: string, max = 56): string {
  const one = clean(value).replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export function SkillLibraryOverlay({ client, height, onInspect, onClose }: {
  client: HarnessClient;
  height: number;
  onInspect(text: string): void;
  onClose(): void;
}) {
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [config, setConfig] = useState<ConfigDocument>();
  const [filterIndex, setFilterIndex] = useState(0);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState("Loading skill library…");

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [list, cfg] = await Promise.all([
        client.rpc<SkillSummary[]>("skills.list", { includeShadowed: true }),
        client.rpc<{ config: ConfigDocument }>("config.get"),
      ]);
      setSkills(list);
      setConfig(cfg.config);
      setStatus("");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [client]);

  useEffect(() => { void load(); }, [load]);

  const disabledNames = new Set<string>(config?.skills?.disabled ?? []);
  const disabledSources = new Set<SkillSource>(config?.skills?.disabledSources ?? []);
  const sourceFilter = SOURCE_FILTERS[filterIndex]!;

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return skills
      .filter((skill) => (sourceFilter === "all" || skill.source === sourceFilter)
        && (!needle || `${skill.name} ${skill.description ?? ""} ${skill.source} ${skill.scope}`.toLowerCase().includes(needle)))
      .sort((a, b) => {
        const sa = SOURCE_ORDER.indexOf(a.source);
        const sb = SOURCE_ORDER.indexOf(b.source);
        return (sa === sb ? 0 : sa - sb) || a.name.localeCompare(b.name) || a.precedence - b.precedence;
      });
  }, [skills, sourceFilter, query]);

  const clamped = Math.max(0, Math.min(index, Math.max(0, rows.length - 1)));
  const current = rows[clamped];
  const visible = suggestionWindow(rows, clamped, Math.max(3, height - 9));

  const saveSkillPolicy = async (nextDisabled: string[], nextDisabledSources: SkillSource[], summary: string) => {
    if (!config) return;
    setBusy(true);
    setStatus("Saving…");
    try {
      const nextConfig: ConfigDocument = {
        ...config,
        skills: {
          extraDirs: config.skills?.extraDirs ?? [],
          disabled: [...new Set(nextDisabled)].sort(),
          disabledSources: [...new Set(nextDisabledSources)],
        },
      };
      await client.rpc("config.update", { config: nextConfig });
      const refreshed = await client.rpc<SkillSummary[]>("skills.list", { includeShadowed: true });
      setConfig(nextConfig);
      setSkills(refreshed);
      setStatus(summary);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  useInput((input, key) => {
    if (key.escape) { onClose(); return; }
    if (busy) return;
    if (key.tab && key.shift && current) {
      const muted = disabledSources.has(current.source);
      const next = muted
        ? [...disabledSources].filter((item) => item !== current.source)
        : [...disabledSources, current.source];
      void saveSkillPolicy([...disabledNames], next, `${muted ? "Enabled" : "Muted"} source '${sourceLabel(current.source)}'`);
      return;
    }
    if (key.tab) {
      setFilterIndex((value) => (value + 1) % SOURCE_FILTERS.length);
      setIndex(0);
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (!rows.length) return;
      setIndex((value) => (value + (key.downArrow ? 1 : -1) + rows.length) % rows.length);
      return;
    }
    if (input === " " && current) {
      const muted = disabledNames.has(current.name);
      const next = muted
        ? [...disabledNames].filter((item) => item !== current.name)
        : [...disabledNames, current.name];
      void saveSkillPolicy(next, [...disabledSources], `${muted ? "Enabled" : "Muted"} skill '${current.name}'`);
      return;
    }
    if (key.ctrl && input === "d" && current && !current.editable) {
      const slug = current.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "skill";
      setBusy(true);
      setStatus(`Duplicating ${current.name}…`);
      void client.rpc<SkillDocument>("skills.duplicate", { sourcePath: current.path, slug, name: current.name, expectedDigest: current.digest })
        .then(async (doc) => { await load(); setStatus(`Duplicated into workspace: ${doc.slug}`); })
        .catch((error) => { setBusy(false); setStatus(error instanceof Error ? error.message : String(error)); });
      return;
    }
    if (key.return && current) {
      setBusy(true);
      void client.rpc<SkillDocument>("skills.read", { path: current.path })
        .then((doc) => {
          setBusy(false);
          onInspect([
            `SKILL · ${doc.name} (${sourceLabel(doc.source)}, ${doc.scope}${doc.editable ? ", editable" : ", read-only"})`,
            `Path: ${doc.path}`,
            `Status: ${doc.active ? "active" : disabledSources.has(doc.source) ? "source muted" : disabledNames.has(doc.name) ? "disabled" : "shadowed"}`,
            ...(doc.tools.length ? [`Tools: ${doc.tools.join(", ")}`] : []),
            ...(doc.route ? [`Route: ${doc.route}`] : []),
            "",
            doc.content,
          ].join("\n"));
        })
        .catch((error) => { setBusy(false); setStatus(error instanceof Error ? error.message : String(error)); });
      return;
    }
    if (key.backspace || key.delete) { setQuery((value) => value.slice(0, -1)); setIndex(0); return; }
    const printable = input.replace(/[\u0000-\u001f\u007f]/g, "");
    if (!key.ctrl && !key.meta && printable) { setQuery((value) => value + printable); setIndex(0); }
  });

  const activeCount = skills.filter((item) => item.active).length;
  const mutedSummary = disabledSources.size ? ` · muted sources: ${[...disabledSources].join(", ")}` : "";

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} width="100%" overflow="hidden">
      <Box justifyContent="space-between" width="100%">
        <Text bold color="cyan">SKILL LIBRARY · {activeCount}/{skills.length} active <Text dimColor>(all model-agnostic)</Text></Text>
        <Text dimColor>Folder: {sourceFilter === "all" ? "All" : sourceLabel(sourceFilter)} (Tab)</Text>
      </Box>
      <Text dimColor wrap="truncate-end">Search: {query || "type to filter…"}{mutedSummary}</Text>
      {visible.items.map((skill, offset) => {
        const position = visible.start + offset;
        const selected = position === clamped;
        const heading = offset === 0 || skill.source !== rows[position - 1]?.source ? sourceLabel(skill.source) : "";
        const sourceMuted = disabledSources.has(skill.source);
        const nameMuted = disabledNames.has(skill.name);
        const mark = skill.active ? "[x]" : (sourceMuted || nameMuted) ? "[ ]" : "[~]";
        const markColor = skill.active ? "green" : (sourceMuted || nameMuted) ? "yellow" : "gray";
        return (
          <Box key={`${skill.source}-${skill.path}`} flexDirection="column">
            {heading ? (
              <Text bold dimColor wrap="truncate-end">
                {heading.toUpperCase()}{sourceMuted ? " (MUTED)" : ""}
              </Text>
            ) : null}
            <Text color={selected ? "cyan" : undefined} wrap="truncate-end">
              {selected ? "› " : "  "}
              <Text color={markColor}>{mark} </Text>
              <Text bold={selected}>{clean(skill.name)}</Text>
              <Text dimColor> · {compact(skill.description ?? skill.path)}</Text>
            </Text>
          </Box>
        );
      })}
      {!rows.length && <Text dimColor>{busy ? "Loading…" : "No matching skills."}</Text>}
      {status && <Text color={status.includes("Error") ? "red" : "gray"} wrap="truncate-end">{status}</Text>}
      <Text dimColor wrap="truncate-end">↑↓ move · Space toggle skill · Shift+Tab mute/unmute source · Enter read · Ctrl+D duplicate · Tab filter · Esc close</Text>
    </Box>
  );
}
