import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { HARNESS, ISOLATE_MAIN } from "../src/programs/harness.ts";
import { linesOf, type Place, PlaceError } from "../src/programs/Place.ts";

/** A new Worker isolate without network, holding this program's code. */
export const makeIsolatePlace = (loader: WorkerLoader, code: string): Place => ({
  name: "isolate",
  offer: [],
  open: () =>
    Effect.gen(function* () {
      const abort = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (abort) => Effect.sync(() => abort.abort()),
      );
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const response = yield* Effect.tryPromise({
        try: () =>
          loader
            .load({
              compatibilityDate: "2026-11-19",
              mainModule: "main.js",
              modules: { "main.js": ISOLATE_MAIN, "harness.js": HARNESS, "program.js": code },
              globalOutbound: null,
              env: {},
            })
            .getEntrypoint()
            .fetch("http://run/", { method: "POST", body: readable, signal: abort.signal }),
        // Code that isn't a module never loads.
        catch: (error) =>
          new PlaceError({ reason: error instanceof Error ? error.message : String(error) }),
      });
      const writer = writable.getWriter();
      const encoder = new TextEncoder();
      return {
        lines: linesOf(
          Stream.fromReadableStream({ evaluate: () => response.body!, onError: () => "gone" }),
        ),
        // A write fails when the isolate is gone, which the end of `lines` tells.
        write: (line) =>
          Effect.ignore(Effect.tryPromise(() => writer.write(encoder.encode(`${line}\n`)))),
      };
    }),
});
