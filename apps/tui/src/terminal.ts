// Keep erase + redraw invisible until the complete frame is ready. Terminals that
// do not support synchronized updates ignore these control sequences.
export function synchronizedOutput(stdout: NodeJS.WriteStream): NodeJS.WriteStream {
  if (!stdout.isTTY) return stdout;
  const begin = Buffer.from("\u001b[?2026h");
  const end = Buffer.from("\u001b[?2026l");
  return new Proxy(stdout, {
    get(target, property) {
      if (property === "write") return (chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
        const data = typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8") : Buffer.from(chunk);
        return target.write(Buffer.concat([begin, data, end]), typeof encoding === "function" ? encoding : callback);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
