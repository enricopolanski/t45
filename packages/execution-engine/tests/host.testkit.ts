import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../src/core.ts";
import { makeHost, type SavedChange } from "../src/host.ts";
import type { Programs, Report, StartedRun } from "../src/programs.ts";
import type { ActorStorage } from "../src/saved.ts";

// The document check of the design.
export class Draft extends Core.State<Draft>()("Draft", {}) {}
export class Checking extends Core.State<Checking>()("Checking", {
  dead: Schema.Array(Schema.String),
}) {}
export class Checked extends Core.State<Checked>()("Checked", {
  dead: Schema.Array(Schema.String),
  why: Schema.String,
}) {}
export class Late extends Core.State<Late>()("Late", {}) {}
class DocumentState extends Core.State<DocumentState>()(
  "DocumentState",
  {},
  { states: [Draft, Checking, Checked, Late], initial: Draft },
) {}
class CheckLinks extends Core.Program<CheckLinks>()("CheckLinks", {
  outgoing: Core.MessageGroup.make(Core.Message.make("DEAD_LINK", { payload: Schema.String })),
}) {}
class Document extends Core.Actor<Document>()("Document", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("CHECK"),
    Core.Message.make("CANCEL"),
    Core.Message.make("GIVE_UP"),
  ),
}) {}
const chart = Document.statechart({
  state: DocumentState,
  transitions: [
    Core.transition({ from: Draft, tag: "CHECK", to: Checking, triggers: CheckLinks }),
    Core.transition({ from: Checking, tag: "DEAD_LINK", to: Checking }),
    Core.transition({ from: Checking, tag: "CANCEL", to: Draft }),
    Core.transition({ from: Checking, tag: "GIVE_UP", after: "1 hour", to: Late }),
    Core.transition({ from: Checking, when: CheckLinks.Stopped, to: Checked }),
    Core.transition({ from: Checked, tag: "GIVE_UP", after: "1 day", to: Late }),
  ],
});
const reducers = chart.reducers({
  CHECK: () => new Checking({ dead: [] }),
  DEAD_LINK: ({ state, payload }) => new Checking({ dead: [...state.dead, payload] }),
  CANCEL: () => new Draft(),
  GIVE_UP: () => new Late(),
  CheckLinks: {
    Stopped: ({ state, payload }) => new Checked({ dead: state.dead, why: payload._tag }),
  },
});
export const document = chart.implement({
  reducers,
  programs: { CheckLinks: CheckLinks.implement({ run: () => Effect.never }) },
});

/** The same document, whose links are checked by a chart with a program of its own. */
class Waiting extends Core.State<Waiting>()("Waiting", {}) {}
class Found extends Core.State<Found>()("Found", { link: Schema.String }) {}
class ReaderState extends Core.State<ReaderState>()(
  "ReaderState",
  {},
  { states: [Waiting, Found], initial: Waiting },
) {}
class ReadPages extends Core.Program<ReadPages>()("ReadPages", {}) {}
const checkLinksByChart = CheckLinks.statechart({
  state: ReaderState,
  start: "BEGIN",
  transitions: [
    Core.transition({ from: Waiting, tag: "BEGIN", to: Waiting, triggers: ReadPages }),
    Core.transition({ from: Waiting, when: ReadPages.Stopped, to: Found }),
  ],
}).implement({
  reducers: {
    BEGIN: () => new Waiting(),
    ReadPages: { Stopped: ({ payload }) => new Found({ link: `/${payload._tag}` }) },
  },
  emit: (state) => (state._tag === "Found" ? { tag: "DEAD_LINK", payload: state.link } : undefined),
  programs: { ReadPages: () => Effect.never },
});
export const documentWithChart = chart.implement({
  reducers,
  programs: { CheckLinks: checkLinksByChart },
});

export type Work =
  | { readonly type: "start"; readonly run: string; readonly input: unknown }
  | { readonly type: "send"; readonly run: string; readonly tag: string; readonly id: string }
  | { readonly type: "stop"; readonly run: string };

/** A server on this storage. Its programs do nothing themselves: a test speaks for them. */
export const startServer = Effect.fnUntraced(function* (options: {
  readonly storage: ActorStorage;
  readonly resolve: (chart: string, version: string) => Core.Statechart | undefined;
  readonly save?: (change: SavedChange) => Effect.Effect<void>;
  readonly wakeBy?: (at: number) => Effect.Effect<void>;
  /** What handing a run to the runner does, besides being written down. */
  readonly onStart?: (run: StartedRun) => Effect.Effect<void>;
}) {
  const work: Work[] = [];
  let tell: Report = () => Effect.die("The host isn't there yet.");
  const programs: Programs = {
    start: (run) =>
      Effect.andThen(
        Effect.sync(() => work.push({ type: "start", run: run.id, input: run.input })),
        options.onStart?.(run) ?? Effect.void,
      ),
    send: (run, { tag, id }) => Effect.sync(() => void work.push({ type: "send", run, tag, id })),
    stop: (run) => Effect.sync(() => void work.push({ type: "stop", run })),
  };
  const host = yield* makeHost({
    storage: options.storage,
    // Reading a definition takes a moment, in which others get their turn.
    resolve: (chart, version) => Effect.as(Effect.yieldNow, options.resolve(chart, version)),
    programs: (report) =>
      Effect.sync(() => {
        tell = report;
        return programs;
      }),
    ...(options.save && { save: options.save }),
    ...(options.wakeBy && { wakeBy: options.wakeBy }),
  });
  let said = 0;
  const say = (
    run: string,
    tag: string,
    payload: Schema.Json = null,
    options: { readonly version?: string; readonly after?: string } = {},
  ) =>
    tell(run, {
      id: `${run}/${++said}`,
      version: "A",
      tag,
      payload,
      hasStopped: false,
      ...options,
    });
  /** Says how a program stopped, such as `CheckLinks.Ended`. */
  const stop = (run: string, tag: string, version = "A") =>
    tell(run, {
      id: `${run}/stopped`,
      version,
      tag,
      hasStopped: true,
      payload: { _tag: tag.slice(tag.indexOf(".") + 1) },
    });
  return { host, work, say, stop };
});

/** A build that runs one chart. */
export const only = (chart: Core.Statechart, build: string) => (_: string, version: string) =>
  version === build ? chart : undefined;

/** A database that can be broken and repaired, for all actors or for one. */
export function makeBreakableStorage(storage: ActorStorage) {
  let broken: (root: string) => boolean = () => false;
  const breakable: ActorStorage = {
    ...storage,
    commit: (root, command, change, save, after) =>
      storage.commit(
        root,
        command,
        change,
        (result) =>
          Effect.andThen(
            save(result),
            Effect.suspend(() => (broken(root) ? Effect.die(new Error("disk full")) : Effect.void)),
          ),
        after,
      ),
  };
  return {
    storage: breakable,
    breakFor: (isBroken: typeof broken) => {
      broken = isBroken;
    },
  };
}

/** A database where the work after a commit is held back until the test lets it go. */
export function makeSlowStorage(storage: ActorStorage) {
  let isHolding = false;
  const held: Effect.Effect<void>[] = [];
  const slow: ActorStorage = {
    ...storage,
    commit: <A, R2>(
      ...[root, command, change, save, after]: Parameters<typeof storage.commit<A, R2>>
    ) =>
      storage.commit(root, command, change, save, (result) =>
        isHolding
          ? Effect.contextWith((context: Context.Context<R2>) =>
              Effect.sync(() => void held.push(Effect.provideContext(after(result), context))),
            )
          : after(result),
      ),
  };
  return {
    storage: slow,
    held,
    hold: () => {
      isHolding = true;
    },
    letGo: () => {
      isHolding = false;
    },
  };
}
