import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { synchronizedOutput } from "../src/terminal.js";

test("terminal frames are atomic, preserve bytes and callbacks, and follow resize", async () => {
  const stream = new PassThrough();
  Object.assign(stream, { isTTY: true, columns: 80, rows: 24 });
  const chunks: Buffer[] = [];
  stream.on("data", (chunk) => chunks.push(chunk));
  const output = synchronizedOutput(stream as unknown as NodeJS.WriteStream);
  await new Promise<void>((resolve, reject) => output.write("\u001b[2KWorking…", (error) => error ? reject(error) : resolve()));
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]!.toString(), "\u001b[?2026h\u001b[2KWorking…\u001b[?2026l");
  output.write(Buffer.from([7]));
  assert.deepEqual(chunks[1], Buffer.concat([Buffer.from("\u001b[?2026h"), Buffer.from([7]), Buffer.from("\u001b[?2026l")]));
  let columns = 0;
  const resize = () => { columns = output.columns; };
  output.on("resize", resize);
  Object.assign(stream, { columns: 52 }); stream.emit("resize");
  assert.equal(columns, 52);
  output.off("resize", resize);
  assert.equal(stream.listenerCount("resize"), 0);
  Object.assign(stream, { isTTY: false });
  assert.equal(synchronizedOutput(stream as unknown as NodeJS.WriteStream), stream, "redirected output has no terminal control sequences");
  stream.destroy();
});
