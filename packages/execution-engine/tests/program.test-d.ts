import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";

class Idle extends Core.State<Idle>()("Idle", {}) {}
class Running extends Core.State<Running>()("Running", { topic: Schema.String }) {}

class Commands extends Core.MessageGroup.make(
  Core.Message.make("REFINE", { payload: Schema.String }),
) {}
class Events extends Core.MessageGroup.make(
  Core.Message.make("FINDING", { payload: Schema.String }),
) {}

class Research extends Core.Program<Research>()("Research", {
  input: Schema.Struct({ topic: Schema.String }),
  incoming: Commands,
  outgoing: Events,
}) {}

class Archive extends Core.Capability<Archive, { readonly clear: Effect.Effect<void> }>()(
  "@t45/execution-engine/tests/program.test-d/Archive",
  { needs: [] },
) {}

class Cleanup extends Core.Program<Cleanup>()("Cleanup", {}) {}

const start = Core.transition({ from: Idle, to: Running, tag: "START", triggers: Research });
const clean = Core.transition({ from: Running, to: Idle, tag: "CLEAN", triggers: Cleanup });
const stop = Core.transition({ from: Running, to: Idle, tag: "STOP" });
const researchStopped = Core.transition({ from: Running, to: Idle, when: Research.Stopped });
const cleanupStopped = Core.transition({ from: Idle, to: Idle, when: Cleanup.Stopped });

void (start.triggers satisfies typeof Research);
void (clean.triggers satisfies typeof Cleanup);
void (stop.tag satisfies "STOP");
// @ts-expect-error A transition without a program has no triggers property.
void stop.triggers;

const { definition } = start.triggers;
void (definition.id satisfies "Research");
void (definition.incoming.messages[0].type satisfies "REFINE");
void (definition.outgoing.messages[0].type satisfies "FINDING");
void (definition.input.Type satisfies { readonly topic: string });

// @ts-expect-error The ways a program stops are fixed: it can't declare its own.
Core.Program()("Outcomes", { onDone: [Idle] });
// @ts-expect-error A program can't declare how it fails either.
Core.Program()("Errors", { onError: Schema.String });
// @ts-expect-error Only a program is started by another actor, which then hears how it stopped.
void Core.Actor()("Chart", {}).Failed;

// @ts-expect-error Misspelled optional fields must not silently drop a program.
Core.transition({ from: Idle, to: Running, tag: "START", trigger: Research });
// @ts-expect-error Only a program can be triggered by a transition.
Core.transition({ from: Idle, to: Running, tag: "START", triggers: Idle });
// @ts-expect-error A program name alone does not carry its contract.
Core.transition({ from: Idle, to: Running, tag: "START", triggers: "Research" });
// @ts-expect-error Unknown options must be rejected even alongside valid options.
Core.Program()("Typo", { input: Schema.String, ouput: Schema.String });
// @ts-expect-error Incoming messages require a message group.
Core.Program()("Invalid", { incoming: Schema.String });

class Workflow extends Core.State<Workflow>()(
  "Workflow",
  {},
  {
    states: [Idle, Running],
    initial: Idle,
  },
) {}

class Messages extends Core.MessageGroup.make(
  Core.Message.make("START"),
  Core.Message.make("CLEAN"),
  Core.Message.make("STOP"),
) {}

const WorkflowActor = Core.Actor()("WorkflowActor", { incoming: Messages }).statechart({
  state: Workflow,
  transitions: [start, clean, stop, researchStopped, cleanupStopped],
});

const Incomplete = Core.Actor()("Incomplete", { incoming: Messages });
// @ts-expect-error A program that's started needs a transition for every way it can stop.
Incomplete.statechart({ state: Workflow, transitions: [start] });
// @ts-expect-error Failed alone leaves Ended, Cancelled and Lost.
Incomplete.statechart({
  state: Workflow,
  transitions: [start, Core.transition({ from: Running, to: Idle, when: Research.Failed })],
});
Incomplete.statechart({
  state: Workflow,
  transitions: [
    start,
    Core.transition({ from: Running, to: Idle, when: Research.Ended }),
    Core.transition({ from: Running, to: Idle, when: Research.Failed }),
    Core.transition({ from: Running, to: Idle, when: Research.Cancelled }),
    Core.transition({ from: Running, to: Idle, when: Research.Lost }),
  ],
});
// A chart accepts what its children declare without listing it as incoming.
Incomplete.statechart({
  state: Workflow,
  transitions: [
    start,
    researchStopped,
    Core.transition({ from: Running, to: Running, tag: "FINDING" }),
  ],
});
// @ts-expect-error Nobody declares this message.
Incomplete.statechart({
  state: Workflow,
  transitions: [
    start,
    researchStopped,
    Core.transition({ from: Running, to: Running, tag: "NEWS" }),
  ],
});
class Walking extends Core.State<Walking>()("Walking", {}) {}
// @ts-expect-error Walking has no topic to start Research with.
Incomplete.statechart({
  state: Walking,
  transitions: [
    Core.transition({ from: Walking, to: Walking, tag: "START", triggers: Research }),
    Core.transition({ from: Walking, to: Walking, when: Research.Stopped }),
  ],
});
// @ts-expect-error A transition waits for a message or for a program, not for both.
Core.transition({ from: Running, to: Idle, tag: "STOP", when: Research.Stopped });

const reducers = WorkflowActor.reducers({
  START: () => new Running({ topic: "energy" }),
  CLEAN: () => new Idle(),
  STOP: () => new Idle(),
  Research: { Stopped: () => new Idle() },
  Cleanup: { Stopped: ({ state }) => state },
});
WorkflowActor.reducers({
  ...reducers,
  // @ts-expect-error The chart only reacts to Stopped.
  Research: { Failed: () => new Idle() },
});
WorkflowActor.reducers({
  ...reducers,
  Research: {
    // @ts-expect-error The payload says how the program stopped, and only Failed has an error.
    Stopped: ({ payload }) => (payload.error ? new Idle() : new Idle()),
  },
});

// @ts-expect-error A workflow with triggered programs requires implementations.
WorkflowActor.implement({ reducers });
// @ts-expect-error Cleanup alone leaves Research unimplemented.
WorkflowActor.implement({ reducers, programs: { Cleanup: () => Effect.void } });
// @ts-expect-error Both programs are required when defining them separately too.
WorkflowActor.programs({ Research: () => Effect.void });

const programs = WorkflowActor.programs({
  Research: ({ input, emit }) => emit.FINDING(input.topic),
  Cleanup: () => Effect.void,
});
const workflow = WorkflowActor.implement({ reducers, programs: programs });
void (workflow.programs.Cleanup() satisfies Effect.Effect<void>);

WorkflowActor.programs({
  ...programs,
  // @ts-expect-error Only programs referenced by transitions are accepted.
  Other: () => Effect.void,
});

WorkflowActor.programs({
  ...programs,
  // @ts-expect-error A program answers with a message, nobody receives what it returns.
  Cleanup: () => Effect.succeed(1),
});
// @ts-expect-error That also holds for a program written on its own.
Cleanup.implement({ run: () => Effect.succeed(1) });

WorkflowActor.implement({
  reducers,
  programs: {
    ...programs,
    // @ts-expect-error The same goes for an inline implementation.
    Cleanup: () => Effect.succeed(1),
  },
});

const StopActor = Core.Actor()("StopActor", {
  incoming: Core.MessageGroup.make(Core.Message.make("STOP")),
}).statechart({ state: Workflow, transitions: [stop] });

StopActor.implement({ reducers: { STOP: () => new Idle() } });

const withArchive = WorkflowActor.implement({
  reducers,
  programs: WorkflowActor.programs({
    ...programs,
    Cleanup: Cleanup.implement({
      capabilities: [Archive],
      run: () => Archive.use((archive) => archive.clear),
    }),
  }),
});
const create = Adapter.createActor(withArchive);
const _requiresArchive: Archive extends Effect.Services<typeof create> ? true : false = true;
void (create satisfies Effect.Effect<unknown, never, Scope.Scope | Archive>);
// @ts-expect-error A synchronous actor cannot host programs.
Core.createActor(withArchive);

declare const actor: Effect.Success<typeof create>;
const outcome = actor.waitFor(Idle, Running);
void (outcome satisfies Effect.Effect<Idle | Running, unknown>);
// @ts-expect-error Both requested states are possible.
void (outcome satisfies Effect.Effect<Idle, unknown>);
// @ts-expect-error At least one state is required.
void actor.waitFor();
class Unrelated extends Core.State<Unrelated>()("Unrelated", {}) {}
// @ts-expect-error Every requested state must belong to this actor.
void actor.waitFor(Idle, Unrelated);
