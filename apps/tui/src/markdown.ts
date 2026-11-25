import { stripVTControlCharacters } from "node:util";
import chalk from "chalk";
import type { Nodes } from "mdast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";

export const clean = (text: string) => stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\t/g, "    ");
const parser = unified().use(remarkParse).use(remarkGfm);
const wrap = (text: string, width: number) => wrapAnsi(text, Math.max(1, width), { hard: true, trim: false });

// Produce styled physical lines before viewport slicing so scrolling counts terminal rows.
export function renderMarkdown(source: string, width: number): string {
  width = Math.max(1, width);
  const tree = parser.parse(clean(source));
  const definitions = new Map<string, string>();
  const collect = (node: Nodes) => {
    if (node.type === "definition") definitions.set(node.identifier, clean(node.url));
    if ("children" in node) node.children.forEach(collect);
  };
  collect(tree);
  const link = (label: string, url: string) => {
    const target = clean(url);
    return chalk.cyan.underline(label || target) + (label && clean(label) !== target ? chalk.dim(` (${target})`) : "");
  };
  const inline = (node: Nodes): string => {
    const children = () => "children" in node ? node.children.map(inline).join("") : "";
    switch (node.type) {
      case "text": case "html": return clean(node.value);
      case "strong": return chalk.bold(children());
      case "emphasis": return chalk.italic(children());
      case "delete": return chalk.strikethrough(children());
      case "inlineCode": return chalk.yellow(clean(node.value));
      case "break": return "\n";
      case "link": return link(children(), node.url);
      case "linkReference": return link(children(), definitions.get(node.identifier) ?? node.identifier);
      case "image": return link(`Image: ${clean(node.alt ?? "attachment")}`, node.url);
      case "imageReference": return link(`Image: ${clean(node.alt ?? "attachment")}`, definitions.get(node.identifier) ?? node.identifier);
      default: return children();
    }
  };
  const indent = (body: string, prefix: string, continuation = prefix) => body.split("\n").map((line, i) => (i ? continuation : prefix) + line).join("\n");
  const blocks = (nodes: Nodes[], available: number, separator = "\n\n"): string => nodes.map((node) => block(node, available)).filter((text) => text !== "").join(separator);
  const block = (node: Nodes, available: number): string => {
    switch (node.type) {
      case "root": return blocks(node.children, available);
      case "definition": return "";
      case "heading": return wrap(chalk.bold.cyan(inline(node)), available);
      case "paragraph": case "html": return wrap(inline(node), available);
      case "thematicBreak": return chalk.dim("─".repeat(available));
      case "code": {
        const prefix = available > 2 ? "  " : "";
        const code = indent(wrap(chalk.yellow(clean(node.value)), available - prefix.length), prefix);
        return (node.lang ? wrap(chalk.dim(clean(node.lang)), available) + "\n" : "") + code;
      }
      case "blockquote": {
        const prefix = available > 2 ? "│ " : "│";
        return wrap(indent(blocks(node.children, Math.max(1, available - prefix.length)), chalk.dim(prefix)), available);
      }
      case "list": return node.children.map((item, index) => {
        const marker = node.ordered ? `${(node.start ?? 1) + index}. ` : "• ";
        const prefix = marker + (item.checked == null ? "" : item.checked ? "[x] " : "[ ] ");
        const body = blocks(item.children, Math.max(1, available - prefix.length), item.spread ? "\n\n" : "\n");
        return wrap(indent(body, prefix, " ".repeat(prefix.length)), available);
      }).join(node.spread ? "\n\n" : "\n");
      case "table": {
        const rows = node.children.map((row) => row.children.map(inline));
        const count = rows[0]?.length ?? 0;
        if (!count) return "";
        const cellWidth = Math.floor((available - (count - 1) * 3) / count);
        // Stack cells with their headings when columns would become unreadable.
        if (cellWidth < 8) return rows.slice(1).map((row) => row.map((cell, i) => wrap(`${chalk.bold(rows[0]![i])}: ${cell}`, available)).join("\n")).join("\n\n") || wrap(rows[0]!.join(" · "), available);
        return rows.map((row, rowIndex) => {
          const cells = row.map((cell) => wrap(rowIndex ? cell : chalk.bold(cell), cellWidth).split("\n"));
          const lines = Array.from({ length: Math.max(...cells.map((cell) => cell.length)) }, (_, line) => cells.map((cell, i) => {
            const text = cell[line] ?? "";
            const padding = Math.max(0, cellWidth - stringWidth(text));
            const align = node.align?.[i];
            const left = align === "right" ? padding : align === "center" ? Math.floor(padding / 2) : 0;
            return " ".repeat(left) + text + " ".repeat(padding - left);
          }).join(" │ "));
          if (!rowIndex) lines.push(chalk.dim(Array(count).fill("─".repeat(cellWidth)).join("─┼─")));
          return lines.join("\n");
        }).join("\n");
      }
      default: return wrap(inline(node), available);
    }
  };
  return block(tree, width);
}
