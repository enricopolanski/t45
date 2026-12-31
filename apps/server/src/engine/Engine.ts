/** Hosts every chart of the server: keeps its actors in the database, and its programs on the runner. */
import { code } from "@t45/charts/programs";
import { programs } from "@t45/charts/programs/index";
import type {
  CapabilityAnswer,
  CapabilityCall,
  CapabilitySettings,
  ExecutionUpdate,
  RunUpdate,
  StuckPage,
} from "@t45/contracts/resources/Runner";
import type { ActorState, Code, Reply, SendOptions, Statechart } from "@t45/execution-engine/core";
import { makeHost, type SavedChange } from "@t45/execution-engine/host";
import type { StartedRun } from "@t45/execution-engine/programs";
import { makeRelays } from "@t45/execution-engine/relay";
import {
  decodeState,
  encodeJson,
  isOfCode,
  rootOf,
  type SavedActor,
  versionOf,
} from "@t45/execution-engine/saved";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Stream from "effect/Stream";

import { Wakeups } from "../automations/Schedules.ts";
import { Restarts } from "../chats/Restarts.ts";
import { RunnerService } from "../runner/RunnerService.ts";
import { ActorRepository } from "./ActorRepository.ts";
import { BuildVersion } from "./BuildVersion.ts";
import { DefinitionRepository, definitionVersionOf } from "./DefinitionRepository.ts";

/** What the server adds to a chart that it hosts. The charts that this one starts belong to it. */
type Hosting = {
  /**
   * Rows of the server that belong to a change, in the transaction that saves it. If it fails,
   * nothing is saved. To send to the same actor, wait for the commit with `sql.afterCommit`.
   */
  readonly save?: (change: SavedChange) => Effect.Effect<void>;
  /**
   * What the capabilities of a program work with, by the capability's key. Read when the run starts;
   * a failure is the run's, said to people.
   */
  readonly settingsOf: (
    run: StartedRun,
  ) => Effect.Effect<ReadonlyMap<string, CapabilitySettings>, string>;
  readonly onUpdate?: (run: StartedRun, update: ExecutionUpdate) => Effect.Effect<void>;
  /** Keeps the page where a program's browser got no further. */
  readonly keepPage?: (run: StartedRun, page: StuckPage) => Effect.Effect<void>;
  /** Does the work of a capability's tool that only the server can do. */
  readonly answerCall?: (run: StartedRun, call: CapabilityCall) => Effect.Effect<CapabilityAnswer>;
  /** At start, once every chart resumed: settling old rows, giving out queue places. */
  readonly onResumed?: Effect.Effect<void>;
};
export type ChartHosting<Chart extends Statechart> = Hosting & { readonly chart: Chart };

/** Charts that are made from their definitions, which people drew, rather than written here. */
export type DrawnHosting = Hosting & {
  /** What all of them are saved as. */
  readonly name: string;
  /** The chart of a definition, always the same one for the same version. */
  readonly compile: (definitionVersion: string) => Effect.Effect<Statechart | undefined>;
};

type Definition = { readonly version: string; readonly content: Schema.Json };

export type HostedDrawings = {
  /** In a caller's transaction, it can be sent to once that commits. */
  readonly start: (id: string, definition: Definition) => Effect.Effect<void>;
  /** Also to a chart that does the work of a step. A repeated id gets the first reply again. */
  readonly send: (
    actor: string,
    tag: string,
    payload: Schema.Json,
    id?: string,
  ) => Effect.Effect<Reply>;
  /** Stops an actor with all that works for it; false if it is over. */
  readonly cancel: (id: string) => Effect.Effect<boolean>;
};

/** Code that people wrote, as the implementation of a program. */
export type WrittenCode = Pick<Code, "capabilities"> & { readonly bundle: string };
const isWrittenCode = (implementation: unknown): implementation is WrittenCode =>
  Predicate.hasProperty(implementation, "bundle");

type HostedChart<Chart extends Statechart> = {
  /**
   * Starting an actor again finds it started. With a definition, that is saved and becomes part of
   * the actor's version. In a caller's transaction, its programs start once that commits.
   */
  readonly start: (id: string, input: unknown, definition?: Definition) => Effect.Effect<void>;
  /**
   * Without an id, every call is a command of its own. Without a version, the caller works with the
   * actor's own definition; one that worked with an older version names all of it, build included.
   */
  readonly send: (
    actor: string,
    tag: string,
    payload?: unknown,
    options?: SendOptions,
  ) => Effect.Effect<Reply>;
  /** The state, or its saved JSON if the actor's build no longer runs. */
  readonly state: (actor: string) => Effect.Effect<unknown>;
  readonly states: (actor: string) => Stream.Stream<unknown>;
  readonly saved: (actor: string) => Effect.Effect<SavedActor | undefined>;
  /** The actors that can still do something, oldest first. Once the engine resumed. */
  readonly listOpen: Effect.Effect<
    readonly { readonly id: string; readonly state: ActorState<Chart["definition"]["state"]> }[]
  >;
};

export class Engine extends Context.Service<
  Engine,
  {
    /** Called while the layers are built. One hosting per chart id. */
    readonly register: <Chart extends Statechart>(
      hosting: ChartHosting<Chart>,
    ) => Effect.Effect<HostedChart<Chart>>;
    readonly registerDrawings: (hosting: DrawnHosting) => Effect.Effect<HostedDrawings>;
    /**
     * Once every chart is registered, before requests are served. Nothing may start an actor
     * earlier: its program would be taken for one that died with the last server.
     */
    readonly resume: Effect.Effect<void>;
    /** Sends the timers that are due, for a server that was woken for them. */
    readonly runDue: Effect.Effect<void>;
    readonly hasRuns: Effect.Effect<boolean>;
  }
>()("t45/engine/Engine") {}

const bundles = new Map<unknown, string>(
  Object.entries(programs).map(([name, program]) => [program, code[name]!]),
);

const make = Effect.gen(function* () {
  const storage = yield* ActorRepository;
  const definitions = yield* DefinitionRepository;
  const build = yield* BuildVersion;
  const runner = yield* RunnerService;
  const restarts = yield* Restarts;
  const wakeups = yield* Wakeups;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  type Resolve = (version: string) => Effect.Effect<Statechart | undefined>;
  const hostings = new Map<string, Hosting & { readonly resolve: Resolve }>();

  const hostingOf = ({ actor, chart }: Pick<StartedRun, "actor" | "chart">) => {
    const root = rootOf(actor);
    return root === actor
      ? Effect.succeed(hostings.get(chart)!)
      : Effect.map(storage.get(root), (saved) => hostings.get(saved!.chart)!);
  };

  const makePrograms = makeRelays({
    runner,
    codeOf: (implementation) =>
      isWrittenCode(implementation) ? implementation.bundle : bundles.get(implementation),
    settingsOf: (run) => Effect.flatMap(hostingOf(run), ({ settingsOf }) => settingsOf(run)),
    onUpdate: (run, { update }: { readonly _tag: "Update"; readonly update: RunUpdate }) =>
      Effect.flatMap(hostingOf(run), ({ onUpdate, keepPage, answerCall }) => {
        if (update._tag === "stuckPage") return keepPage?.(run, update) ?? Effect.void;
        if (update._tag !== "capabilityCall") return onUpdate?.(run, update) ?? Effect.void;
        if (!answerCall) return Effect.die(new Error(`Nobody answers "${update.capability}".`));
        return answerCall(run, update).pipe(
          Effect.flatMap((answer) =>
            runner.answerCall({ runId: run.id, callId: update.callId, answer }),
          ),
          Effect.orDie,
        );
      }),
  });

  const host = yield* makeHost({
    storage,
    resolve: (chart, version) =>
      Effect.suspend(
        () =>
          (isOfCode(version, build) ? hostings.get(chart)?.resolve(version) : undefined) ??
          Effect.undefined,
      ),
    programs: (report) =>
      Effect.map(makePrograms(report), (relays) => ({
        ...relays,
        start: (run) => Effect.andThen(relays.start(run), restarts.whileRunning),
      })),
    save: (change) =>
      Effect.flatMap(hostingOf(change), ({ save }) => save?.(change) ?? Effect.void),
    wakeBy: (at) => wakeups.wakeBy(DateTime.makeUnsafe(at)),
  });

  const register = <Chart extends Statechart>(hosting: ChartHosting<Chart>) =>
    Effect.sync((): HostedChart<Chart> => {
      const { definition } = hosting.chart;
      const { id: chart } = definition;
      hostings.set(chart, { ...hosting, resolve: () => Effect.succeed(hosting.chart) });
      return {
        start: Effect.fnUntraced(
          function* (id, input, definition) {
            if (definition) yield* definitions.save(definition.version, definition.content);
            yield* host.start({ id, chart, version: versionOf(build, definition?.version), input });
          },
          sql.withTransaction,
          Effect.orDie,
        ),
        send: Effect.fnUntraced(function* (actor, tag, payload, options) {
          const schema = definition.messages.messages.find(({ type }) => type === tag)?.payload;
          const saved = options?.version === undefined ? yield* storage.get(actor) : undefined;
          return yield* host.send({
            actor,
            id: options?.id ?? (yield* random.uuidV4()),
            version:
              options?.version ?? versionOf(build, saved && definitionVersionOf(saved.version)),
            tag,
            payload: schema ? encodeJson(schema, payload) : null,
          });
        }),
        state: host.state,
        states: host.states,
        saved: host.saved,
        listOpen: Effect.map(storage.listOpen(chart), (actors) =>
          actors.map(({ id, state }) => ({
            id,
            state: decodeState(hosting.chart, state) as ActorState<Chart["definition"]["state"]>,
          })),
        ),
      };
    });

  const registerDrawings = ({ name, compile, ...hosting }: DrawnHosting) =>
    Effect.sync((): HostedDrawings => {
      const resolve: Resolve = (version) => compile(definitionVersionOf(version)!);
      hostings.set(name, { ...hosting, resolve });
      return {
        start: Effect.fnUntraced(
          function* (id, { version, content }) {
            yield* definitions.save(version, content);
            yield* host.start({ id, chart: name, version: versionOf(build, version) });
          },
          sql.withTransaction,
          Effect.orDie,
        ),
        send: Effect.fnUntraced(function* (actor, tag, payload, id) {
          const { version = "" } = (yield* storage.get(actor)) ?? {};
          const command = { actor, version, tag, payload, id: id ?? (yield* random.uuidV4()) };
          return yield* host.sendToProgram(command);
        }),
        cancel: host.cancel,
      };
    });

  return Engine.of({
    register,
    registerDrawings,
    resume: Effect.gen(function* () {
      yield* host.resume(build);
      for (const [chart, { onResumed }] of hostings)
        if (onResumed)
          yield* Effect.ignoreCause(onResumed, {
            log: "Error",
            message: `What follows the resumption of "${chart}" failed.`,
          });
      yield* Effect.forkIn(host.watchTimers, scope);
    }),
    runDue: host.runDue,
    hasRuns: Effect.map(storage.listRunning, (actors) => actors.length > 0),
  });
});

export const layer = Layer.effect(Engine, make);

/** Goes on with the saved actors. Built last, when every service has registered its charts. */
export const layerResumed = Layer.effectDiscard(Effect.flatMap(Engine, ({ resume }) => resume));
