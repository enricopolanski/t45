// @effect-diagnostics globalConsole:off globalDate:off
import { Files } from "@cloudflare/sandbox";
import { ATTACHMENT_MAX_FILE_BYTES } from "@t45/contracts/models/Attachment";
import { DurableObject } from "cloudflare:workers";

import type { Script } from "../src/Scripts.ts";
import { log, startContainer, stopContainer, toIsoTime, writeFiles } from "./container.ts";
import { MAX_STDOUT_BYTES, runWithDeadline, ScriptFailure, type ScriptResult } from "./script.ts";

const readStdout = async (stream: ReadableStream<Uint8Array>) => {
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > MAX_STDOUT_BYTES)
      throw new ScriptFailure("The calculation printed more than 1 MiB.");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
};

/** The file at `path`, or null when it is missing, empty or over the attachment size limit. */
const readOutputFile = async (files: Files, path: string) => {
  const info = await files.stat(path).catch(() => null);
  if (info === null || info.type !== "file" || info.size === 0n) return null;
  if (info.size > BigInt(ATTACHMENT_MAX_FILE_BYTES)) return null;
  const bytes = new Uint8Array(await (await files.readFile(path)).arrayBuffer());
  return BigInt(bytes.byteLength) === info.size ? bytes : null;
};

/** One container per calculation; the method destroys it before returning. */
export class Calculation extends DurableObject<Env> {
  async run({ files: entries, command, outputPath }: Script): Promise<ScriptResult> {
    const container = this.ctx.container;
    if (container === undefined) return { reason: "The container binding is missing." };
    const sandboxId = this.ctx.id.toString();
    const startedAt = Date.now();
    let preparedAt: number | undefined;
    let finishedAt: number | undefined;
    let result: ScriptResult;
    log("sandbox.start", { sandboxId, startedAt: toIsoTime(startedAt) });
    try {
      const files = new Files(container);
      try {
        startContainer(container, false);
        await writeFiles(files, entries);
      } catch (error) {
        throw new ScriptFailure(
          container.running
            ? `The sandbox could not stage the calculation files: ${String(error)}`
            : `The sandbox did not start: ${String(error)}`,
        );
      }
      preparedAt = Date.now();
      const ran = await runWithDeadline("sandbox", async (signal) => {
        const process = await container.exec([...command], {
          cwd: "/work",
          user: "agent",
          signal,
          stdout: "pipe",
          stderr: "ignore",
        });
        const [stdout, exitCode] = await Promise.all([
          readStdout(process.stdout!),
          process.exitCode,
        ]);
        if (exitCode !== 0)
          throw new ScriptFailure(`The calculation exited with code ${exitCode}.`);
        return { stdout };
      });
      finishedAt = Date.now();
      result =
        "reason" in ran
          ? { reason: ran.reason }
          : {
              stdout: ran.stdout,
              output: outputPath === null ? null : await readOutputFile(files, outputPath),
            };
    } catch (error) {
      finishedAt ??= Date.now();
      result = {
        reason:
          error instanceof ScriptFailure ? error.message : `The sandbox failed: ${String(error)}`,
      };
    } finally {
      await stopContainer(container, sandboxId, startedAt, {
        prepareMs: preparedAt === undefined ? null : preparedAt - startedAt,
        commandMs: preparedAt === undefined ? null : finishedAt! - preparedAt,
        outcome: "reason" in result! ? result.reason : "succeeded",
      });
    }
    return result;
  }
}
