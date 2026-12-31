// @effect-diagnostics globalConsole:off globalDate:off globalTimers:off
import type { Script } from "../src/Scripts.ts";
import type { ScriptResult } from "./calculation.ts";
import { log, toIsoTime } from "./container.ts";

const MAX_STDOUT_BYTES = 1024 * 1024;
const TIMEOUT_MS = 30_000;
/**
 * Runs in the isolate: gives the script node's argv, collects what it prints, and imports the entry
 * module, whose top level is the script. Its files are the isolate's modules, which it reads under
 * /bundle as node does under /work.
 */
const HARNESS = `
export default {
  async fetch(request) {
    const { entry, args } = await request.json();
    const printed = [];
    const print = (text) => { printed.push(text); return true; };
    console.log = (...values) =>
      print(values.map((value) => (typeof value === "string" ? value : JSON.stringify(value))).join(" ") + "\\n");
    process.stdout.write = (chunk) => print(String(chunk));
    process.argv = ["node", entry, ...args];
    try {
      await import(entry);
    } catch (error) {
      return Response.json({ reason: "The calculation failed: " + String(error) });
    }
    return Response.json({ stdout: printed.join("") });
  },
};
`;

/** `/work/x` as the isolate's module `work/x`, which node:fs reads at `/bundle/work/x`. */
const moduleName = (path: string) => path.slice(1);
const inBundle = (path: string) => `/bundle${path}`;

/** Whether the script can run in an isolate: JavaScript that only prints, with text files. */
export const runsInIsolate = ({ files, command: [, entry], outputPath }: Script) =>
  outputPath === null &&
  entry !== undefined &&
  /\.m?js$/u.test(entry) &&
  files.every(([, content]) => typeof content === "string");

/**
 * A script that only prints, in a new Worker isolate without network: it starts in milliseconds,
 * where a container takes seconds.
 */
export const runInIsolate = async (
  loader: WorkerLoader,
  script: Script,
  signal: AbortSignal,
): Promise<ScriptResult> => {
  const [, entry, ...args] = script.command;
  const startedAt = Date.now();
  const worker = loader.load({
    compatibilityDate: "2026-11-19",
    compatibilityFlags: ["nodejs_compat"],
    mainModule: "harness.js",
    modules: {
      "harness.js": HARNESS,
      ...Object.fromEntries(
        script.files.map(([path, content]) => [
          moduleName(path),
          /\.m?js$/u.test(path) ? { js: content as string } : { text: content as string },
        ]),
      ),
    },
    globalOutbound: null,
    limits: { cpuMs: TIMEOUT_MS },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: ScriptResult;
  try {
    const expired = new Promise<ScriptResult>((resolve) => {
      timer = setTimeout(
        () => resolve({ reason: "The calculation did not finish within 30 seconds." }),
        TIMEOUT_MS,
      );
    });
    const ran = worker
      .getEntrypoint()
      .fetch("http://calculation/", {
        method: "POST",
        signal,
        body: JSON.stringify({
          entry: `./${moduleName(entry!)}`,
          args: args.map((arg) => (arg.startsWith("/work/") ? inBundle(arg) : arg)),
        }),
      })
      .then((response) => response.json<{ stdout: string } | { reason: string }>())
      .then((answer): ScriptResult =>
        "reason" in answer
          ? answer
          : new TextEncoder().encode(answer.stdout).byteLength > MAX_STDOUT_BYTES
            ? { reason: "The calculation printed more than 1 MiB." }
            : { stdout: answer.stdout, output: null },
      )
      .catch((error: unknown): ScriptResult => ({
        reason: `The isolate failed: ${String(error)}`,
      }));
    result = await Promise.race([ran, expired]);
  } finally {
    clearTimeout(timer);
  }
  log("isolate.stop", {
    startedAt: toIsoTime(startedAt),
    runMs: Date.now() - startedAt,
    outcome: "reason" in result ? result.reason : "succeeded",
  });
  return result;
};
