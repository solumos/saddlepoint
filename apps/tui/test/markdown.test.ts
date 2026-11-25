import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import React from "react";
import { Box, Text, render } from "ink";
import chalk from "chalk";
import stringWidth from "string-width";
import { clean, renderMarkdown } from "../src/markdown.js";
import { transcriptLines, viewport } from "../src/navigation.js";

const source = [
  "# Results", "", "**Bold** and *italic*, ~~removed~~, `inline`.", "",
  "3. First item", "   - Nested item", "4. Second item", "",
  "- [x] Done", "- [ ] Pending", "", "> Quoted text", "",
  "[Guide][docs] and ![Diagram](https://example.com/image)", "",
  "[docs]: https://example.com/guide", "", "```ts", "const n = 1;", "  indented();", "```", "",
  "| Name | Value |", "| :--- | ---: |", "| 界🙂 | Long value that wraps across several lines |",
].join("\n");

test("Markdown renders formatted, bounded transcript rows in narrow and wide Ink views", async () => {
  const previous = chalk.level;
  chalk.level = 1;
  try {
    for (const width of [28, 84]) {
      const rows = transcriptLines([{ id: "answer", role: "assistant", text: source, createdAt: "now" }], width, true);
      const rendered = rows.map((row) => row.text).join("\n");
      assert.match(rendered, /\u001b\[1m/);
      assert.match(rendered, /\u001b\[3m/);
      assert.match(rendered, /\u001b\[9m/);
      const plain = clean(rendered);
      assert.match(plain, /Results/);
      assert.doesNotMatch(plain, /# Results|\*\*Bold|```|\[Guide\]/);
      assert.match(plain, /3\. First item\n   • Nested item\n4\. Second item/);
      assert.match(plain, /• \[x\] Done\n• \[ \] Pending/);
      assert.match(plain, /│ Quoted text/);
      assert.match(plain.replace(/\n/g, ""), /https:\/\/example.com\/guide/);
      assert.match(plain, /  const n = 1;\n    indented\(\);/);
      assert.match(plain, /界🙂/);
      assert.ok(rows.every((row) => stringWidth(row.text) <= width));
      const visible = viewport(rows, 8, null);
      const stdout = new PassThrough();
      Object.assign(stdout, { columns: width, rows: 10, isTTY: false });
      let frame = "";
      stdout.on("data", (data) => { frame = String(data); });
      const app = render(React.createElement(Box, { flexDirection: "column", width }, visible.lines.map((row, i) => React.createElement(Text, { key: i, wrap: "truncate-end" }, row.text || " "))), {
        stdout: stdout as unknown as NodeJS.WriteStream, stdin: new PassThrough() as unknown as NodeJS.ReadStream,
        debug: true, patchConsole: false, exitOnCtrlC: false,
      });
      try {
        await delay(50);
        assert.ok(clean(frame).trim().length > 0);
        assert.ok(clean(frame).trimEnd().split("\n").length <= 8);
        assert.ok(clean(frame).split("\n").every((line) => stringWidth(line) <= width));
      } finally { app.unmount(); app.cleanup(); stdout.destroy(); }
    }
    const narrow = clean(renderMarkdown("| Name | Value |\n| --- | --- |\n| alpha | beta |", 12));
    assert.equal(narrow, "Name: alpha\nValue: beta");
  } finally { chalk.level = previous; }
});

test("streaming Markdown is readable and raw text cannot inject terminal controls", () => {
  for (const partial of ["**partial", "```js\nconst x = 1", "[Guide](https://exam"]) {
    assert.ok(clean(renderMarkdown(partial, 30)).includes(partial.includes("const") ? "const x = 1" : partial.includes("Guide") ? "Guide" : "partial"));
  }
  const sanitized = renderMarkdown("safe\u001b[2J text\u0007 &#27;[2J", 60);
  assert.doesNotMatch(sanitized, /[\u001b\u0007]/);
  assert.match(sanitized, /safe text/);
  const text = "**literal** `command`";
  for (const role of ["user", "system"] as const) {
    assert.ok(transcriptLines([{ id: role, role, text, createdAt: "now" }], 60, true).some((line) => line.text === text));
  }
  assert.ok(transcriptLines([{ id: "tool", role: "assistant", phase: "tool", text, createdAt: "now" }], 60, true).some((line) => line.text === text));
});
