/**
 * The outer Worker of a workerd process: takes the code from the first line, loads it in an isolate
 * without network, and passes it the rest. `HARNESS` and `ISOLATE_MAIN` are text modules beside it.
 */
export const ISOLATE_HOST = `
import harness from "./harness.txt";
import main from "./isolate.txt";

const LINE_FEED = 10;

async function readFirstLine(reader) {
  const chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error("The runner sent no start.");
    const end = value.indexOf(LINE_FEED);
    if (end < 0) {
      chunks.push(value);
      continue;
    }
    chunks.push(value.subarray(0, end));
    return { line: await new Response(new Blob(chunks)).json(), rest: value.subarray(end + 1) };
  }
}

export default {
  async fetch(request, { LOADER }) {
    const reader = request.body.getReader();
    const { line, rest } = await readFirstLine(reader);
    const { code, ...start } = line;
    const { readable, writable } = new TransformStream();
    const pass = async () => {
      const writer = writable.getWriter();
      await writer.write(new TextEncoder().encode(JSON.stringify(start) + "\\n"));
      if (rest.length > 0) await writer.write(rest);
      writer.releaseLock();
      reader.releaseLock();
      await request.body.pipeTo(writable);
    };
    void pass().catch(() => {});
    const isolate = LOADER.load({
      compatibilityDate: "2026-11-19",
      mainModule: "main.js",
      modules: { "main.js": main, "harness.js": harness, "program.js": code },
      globalOutbound: null,
      env: {},
    });
    try {
      return await isolate.getEntrypoint().fetch("http://run/", { method: "POST", body: readable });
    } catch (error) {
      // Code that isn't a module never loads, so its harness can't say so.
      return new Response(JSON.stringify({ type: "stopped", error: String(error?.message ?? error) }) + "\\n");
    }
  },
};
`;
