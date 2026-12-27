// @effect-diagnostics globalDate:off
import { RunEvent, RunRequest } from "@t45/contracts/resources/Runner";
import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { implementations } from "../src/programs/Capabilities.ts";
import { withMachine } from "../src/programs/Place.ts";
import { makePrograms } from "../src/programs/Runner.ts";
import { makeIsolatePlace } from "./isolate-place.ts";
import { machine } from "./machine.ts";

type Programs = Effect.Success<ReturnType<typeof makePrograms>>;

const IS_STARTED = "isStarted";
const KEPT_MS = 24 * 60 * 60 * 1000;

/** Crosses into the Durable Object as JSON, which a binding call can always carry. */
export const RunRequestJson = Schema.fromJsonString(Schema.toCodecJson(RunRequest));
const decodeRequest = Schema.decodeSync(RunRequestJson);
const EventLine = Schema.fromJsonString(Schema.toCodecJson(RunEvent));
const encodeEvent = Schema.encodeSync(EventLine);
export const decodeEvent = Schema.decodeUnknownEffect(EventLine);

/**
 * One run of a program, by its run id. It has no container of its own, so a run in an isolate
 * starts none. It remembers for a day that the run was started, also when Cloudflare restarts it.
 */
export class ProgramRun extends DurableObject<Env> {
  #programs: Programs | undefined;

  /** Whether the run may start: only the first time, and not after a stop that overtook it. */
  async #claim() {
    const { kv } = this.ctx.storage;
    if (kv.get(IS_STARTED) === true) return false;
    kv.put(IS_STARTED, true);
    await this.ctx.storage.setAlarm(Date.now() + KEPT_MS);
    return true;
  }

  override async alarm() {
    await this.ctx.storage.deleteAll();
  }

  /** The run's events, one JSON line each; cancelling the stream ends the run. Null for a repeat. */
  async run(encoded: string): Promise<ReadableStream<Uint8Array> | null> {
    const request = decodeRequest(encoded);
    if (!(await this.#claim())) return null;
    const isolate = makeIsolatePlace(this.env.LOADER, request.code);
    const programs = Effect.runSync(
      Effect.flatMap(machine, (machine) =>
        makePrograms({
          implementations,
          places: [
            isolate,
            withMachine(isolate, { name: "container", offer: ["shell", "browser"], machine }),
          ],
        }),
      ),
    );
    this.#programs = programs;
    const encoder = new TextEncoder();
    return Stream.toReadableStream(
      programs
        .runProgram(request)
        .pipe(Stream.map((event) => encoder.encode(`${encodeEvent(event)}\n`))),
    );
  }

  /** Whether the run took the message. */
  async send(message: Parameters<Programs["sendToProgram"]>[0]) {
    if (this.#programs === undefined) return false;
    return Exit.isSuccess(await Effect.runPromiseExit(this.#programs.sendToProgram(message)));
  }

  async answer(call: Parameters<Programs["answerCall"]>[0]) {
    if (this.#programs !== undefined) await Effect.runPromise(this.#programs.answerCall(call));
  }

  /** Returns once the run's isolate and container are gone. */
  async stop(run: Parameters<Programs["stopProgram"]>[0]) {
    await this.#claim();
    if (this.#programs !== undefined) await Effect.runPromise(this.#programs.stopProgram(run));
  }
}
