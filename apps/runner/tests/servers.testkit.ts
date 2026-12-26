import type { CapabilitySettings, RunEvent, RunRequest } from "@t45/contracts/resources/Runner";
import type { Statechart } from "@t45/execution-engine/core";
import { makeHost, type SavedChange } from "@t45/execution-engine/host";
import { makeMemoryStorage } from "@t45/execution-engine/memory";
import type { StartedRun } from "@t45/execution-engine/programs";
import { makeRelays, type RunnerClient } from "@t45/execution-engine/relay";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { Place } from "../src/programs/Place.ts";
import type { makePrograms } from "../src/programs/Runner.ts";

type Programs = Effect.Success<ReturnType<typeof makePrograms>>;
type Update = Extract<RunEvent, { readonly _tag: "Update" }>;
type Connection = RunnerClient<CapabilitySettings, Update, string>;

let sent = 0;

/** A server that hosts one chart, whose programs run on `runner`. */
export const startServer = Effect.fnUntraced(function* ({
  chart,
  runner,
  codes,
  version = "A",
  storage = makeMemoryStorage(),
  settingsOf = () => Effect.succeed(new Map()),
  onUpdate = () => Effect.void,
  save,
}: {
  readonly chart: Statechart;
  readonly runner: Connection;
  /** The code of each program, by its implementation. */
  readonly codes: ReadonlyMap<unknown, string>;
  readonly version?: string;
  readonly storage?: ReturnType<typeof makeMemoryStorage>;
  readonly settingsOf?: (
    run: StartedRun,
  ) => Effect.Effect<ReadonlyMap<string, CapabilitySettings>, string>;
  readonly onUpdate?: (run: StartedRun, update: Update) => Effect.Effect<void>;
  readonly save?: (change: SavedChange) => Effect.Effect<void>;
}) {
  const host = yield* makeHost({
    storage,
    resolve: (_, asked) => Effect.succeed(asked === version ? chart : undefined),
    programs: makeRelays({
      runner,
      codeOf: (implementation) => codes.get(implementation),
      settingsOf,
      onUpdate,
    }),
    ...(save && { save }),
  });
  return {
    host,
    start: (id: string, input?: unknown) =>
      host.start({ id, chart: chart.definition.id, version, input }),
    send: (actor: string, tag: string, payload: Schema.Json = null) =>
      host.send({ actor, id: `send-${++sent}`, version, tag, payload }),
    /** The tags the actor received, with the ids its programs gave them. */
    heard: (actor: string) =>
      Effect.map(host.history(actor), (commands) =>
        commands.map(({ tag, id, sender }) => (sender === "outside" ? tag : `${tag} ${id}`)),
      ),
  };
});

/**
 * A connection whose end the runner doesn't notice, so the run goes on there. The server hears only
 * what `hear` lets through.
 */
export const connectLoosely = Effect.fnUntraced(function* (
  programs: Programs,
  hear: (events: Stream.Stream<RunEvent>) => Stream.Stream<RunEvent, string> = (events) => events,
) {
  const scope = yield* Effect.scope;
  const started: string[] = [];
  const connection: Connection = {
    ...programs,
    runProgram: (request: RunRequest) =>
      Stream.unwrap(
        Effect.gen(function* () {
          started.push(request.runId);
          const events = yield* Queue.unbounded<RunEvent>();
          yield* programs.runProgram(request).pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkIn(scope),
          );
          return hear(Stream.fromQueue(events));
        }),
      ),
  };
  return { connection, started };
});

/** Lets the first event through, after which the server knows that the run started. */
export const onlyFirst = (events: Stream.Stream<RunEvent>) => Stream.take(events, 1);

/** The place, telling which runs it has let go of. */
export const watchClosing = Effect.fnUntraced(function* (place: Place) {
  const closed = yield* Queue.unbounded<string>();
  const watched: Place = {
    ...place,
    open: (run) =>
      // Added first, so it runs once all of the place is gone.
      Effect.andThen(
        Effect.addFinalizer(() => Queue.offer(closed, run.runId)),
        place.open(run),
      ),
  };
  return { place: watched, closed };
});
