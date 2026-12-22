// @effect-diagnostics missingEffectContext:off
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";

class Idle extends Core.State<Idle>()("Idle", {}) {}
class Working extends Core.State<Working>()("Working", {}) {}
class Work extends Core.State<Work>()("Work", {}, { states: [Idle, Working], initial: Idle }) {}
class Browser extends Core.Capability<Browser>()("@t45/Browser", {
  needs: ["browser"],
  tools: { open: { input: Schema.Void, output: Schema.String, error: Schema.Never } },
}) {}
class Model extends Core.Capability<Model>()("@t45/Model", {
  needs: [],
  tools: { ask: { input: Schema.Void, output: Schema.String, error: Schema.Never } },
}) {}
class Look extends Core.Program<Look>()("Look", {
  outgoing: Core.MessageGroup.make(Core.Message.make("SEEN", { payload: Schema.String })),
}) {}

const inBrowser = Look.implement({
  capabilities: [Browser],
  run: ({ emit }) =>
    Effect.flatMap(
      Browser.use((browser) => browser.open()),
      emit.SEEN,
    ),
});
const byModel = Look.implement({
  capabilities: [Model],
  run: ({ emit }) =>
    Effect.flatMap(
      Model.use((model) => model.ask()),
      emit.SEEN,
    ),
});
// A chart has its own states and its own programs.
class Read extends Core.Program<Read>()("Read", {}) {}
const byChart = Look.statechart({
  state: Work,
  start: "BEGIN",
  transitions: [
    Core.transition({ from: Idle, tag: "BEGIN", to: Working, triggers: Read }),
    Core.transition({ from: Working, when: Read.Stopped, to: Idle }),
  ],
}).implement({
  reducers: { BEGIN: () => new Working(), Read: { Stopped: () => new Idle() } },
  emit: (state) => (state._tag === "Idle" ? { tag: "SEEN", payload: "read" } : undefined),
  programs: { Read: () => Effect.void },
});

const parent = Core.Actor()("Parent", {
  incoming: Core.MessageGroup.make(Core.Message.make("GO")),
}).statechart({
  state: Work,
  transitions: [
    Core.transition({ from: Idle, tag: "GO", to: Working, triggers: Look }),
    Core.transition({ from: Working, tag: "SEEN", to: Idle }),
    Core.transition({ from: Working, when: Look.Stopped, to: Idle }),
  ],
});
const reducers = parent.reducers({
  GO: () => new Working(),
  SEEN: () => new Idle(),
  Look: { Stopped: () => new Idle() },
});

// The same chart and reducers take any of them. Only what the host must provide differs.
const withBrowser = Adapter.createActor(
  parent.implement({ reducers, programs: { Look: inBrowser } }),
);
const withModel = Adapter.createActor(parent.implement({ reducers, programs: { Look: byModel } }));
const withChart = Adapter.createActor(parent.implement({ reducers, programs: { Look: byChart } }));
type Needs<T> = Effect.Services<T>;
void (true satisfies Browser extends Needs<typeof withBrowser> ? true : false);
void (false satisfies Model extends Needs<typeof withBrowser> ? true : false);
void (true satisfies Model extends Needs<typeof withModel> ? true : false);
void (false satisfies Browser extends Needs<typeof withChart> ? true : false);

// @ts-expect-error It uses the browser without listing it.
Look.implement({ run: () => Effect.asVoid(Browser.use((browser) => browser.open())) });
parent.programs({
  // @ts-expect-error Code written in place has no capabilities.
  Look: () => Effect.asVoid(Browser.use((browser) => browser.open())),
});
// @ts-expect-error Another program isn't an implementation of this one.
parent.programs({ Look: Read.implement({ run: () => Effect.void }) });
// @ts-expect-error The parent doesn't see capabilities, so a definition can't list them.
Core.Program()("Look", { capabilities: [Browser] });
// @ts-expect-error Only a program runs somewhere, so an actor can't list them either.
Core.Actor()("Chart", { capabilities: [Browser] });

class Chart extends Core.Actor<Chart>()("Chart", {}) {}
// @ts-expect-error A chart only starts programs: nothing would say how another actor stopped.
Core.invoke(Chart, {});
