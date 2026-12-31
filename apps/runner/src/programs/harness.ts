/**
 * What a place runs around a program's code, in plain JavaScript because it runs there without a
 * build. Every place speaks the same JSON lines, `LineIn` and `LineOut` in the engine's protocol.
 */

/** `serveLines(readable, write, load)`: returns once the program stopped or the runner is gone. */
export const HARNESS = `
export async function serveLines(readable, write, load) {
  const inbox = [];
  const receivers = [];
  const calls = new Map();
  const abort = new AbortController();
  let after = null;
  let nextCall = 0;
  const send = (line) => write(JSON.stringify(line) + "\\n");
  const receive = (signal) =>
    new Promise((resolve) => {
      let giveUp = () => receivers.splice(receivers.indexOf(take), 1);
      const take = (message) => {
        const before = after;
        after = message.id;
        // The program can still stop waiting before it sees the message, which the next one gets then.
        giveUp = () => {
          if (after === message.id) after = before;
          const next = receivers.shift();
          if (next) next(message);
          else inbox.unshift(message);
        };
        resolve({ tag: message.tag, payload: message.payload });
      };
      signal.addEventListener("abort", () => giveUp());
      if (inbox.length > 0) take(inbox.shift());
      else receivers.push(take);
    });
  const start = async ({ code, input }) => {
    let stopped;
    try {
      const run = await load(code);
      stopped = await run({
        input,
        signal: abort.signal,
        receive,
        emit: (tag, payload) => send({ type: "message", tag, payload, after }),
        call: (capability, tool, input) =>
          new Promise((resolve) => {
            const id = nextCall++;
            calls.set(id, resolve);
            void send({ type: "call", id, capability, tool, input });
          }),
      });
    } catch (error) {
      stopped = { error: String(error?.message ?? error) };
    }
    await send({ type: "stopped", ...stopped });
  };
  await new Promise((finish) => {
    const handle = (line) => {
      if (line.type === "start") void start(line).then(finish);
      else if (line.type === "message") (receivers.shift() ?? ((message) => inbox.push(message)))(line);
      else if (line.type === "stop") abort.abort();
      else {
        calls.get(line.id)?.(line.answer);
        calls.delete(line.id);
      }
    };
    const read = async () => {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of readable) {
        const lines = (rest + decoder.decode(chunk, { stream: true })).split("\\n");
        rest = lines.pop();
        for (const line of lines) handle(JSON.parse(line));
      }
    };
    void read().then(finish, finish);
  });
}
`;

/** Runs a program in a Node process, such as a container's. */
export const NODE_MAIN = `${HARNESS}
import { Console } from "node:console";
// Standard output carries the protocol.
globalThis.console = new Console(process.stderr);
// As in an isolate, an error outside the program's own flow is printed and the program goes on.
process.on("uncaughtException", (error) => console.error(error));
const output = process.stdout;
await serveLines(
  process.stdin,
  (line) => new Promise((resolve) => output.write(line, resolve)),
  async (code) =>
    (await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"))).default,
);
process.exit();
`;

/** An isolate's main module, beside the modules `harness.js` and `program.js`. */
export const ISOLATE_MAIN = `
import { serveLines } from "./harness.js";
export default {
  fetch(request) {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    void serveLines(
      request.body,
      (line) => writer.write(encoder.encode(line)),
      async () => (await import("./program.js")).default,
    ).finally(() => writer.close().catch(() => {}));
    return new Response(readable);
  },
};
`;
