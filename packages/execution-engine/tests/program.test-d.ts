import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";

class Idle extends Core.State<Idle>()("Idle", {}) {}
class Running extends Core.State<Running>()("Running", {}) {}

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
  output: Schema.String,
  failure: Schema.Literal("Unavailable"),
}) {}

class Cleanup extends Core.Program<Cleanup>()("Cleanup", {}) {}

const start = Core.transition({ from: Idle, to: Running, tag: "START", triggers: Research });
const clean = Core.transition({ from: Running, to: Idle, tag: "CLEAN", triggers: Cleanup });
const stop = Core.transition({ from: Running, to: Idle, tag: "STOP" });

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
void (definition.output.Type satisfies string);
void (definition.failure.Type satisfies "Unavailable");

// @ts-expect-error Misspelled optional fields must not silently drop a program.
Core.transition({ from: Idle, to: Running, tag: "START", trigger: Research });
// @ts-expect-error Only a program can be triggered by a transition.
Core.transition({ from: Idle, to: Running, tag: "START", triggers: Idle });
// @ts-expect-error A program name alone does not carry its contract.
Core.transition({ from: Idle, to: Running, tag: "START", triggers: "Research" });
// @ts-expect-error A program with no output has no output schema.
void clean.triggers.definition.output;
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

class WorkflowActor extends Core.Actor<WorkflowActor>()(
  "WorkflowActor",
  {},
  {
    state: Workflow,
    messages: Messages,
    transitions: [start, clean, stop],
  },
) {}

const reducers = WorkflowActor.reducers({
  START: () => new Running(),
  CLEAN: () => new Idle(),
  STOP: () => new Idle(),
});

// @ts-expect-error A workflow with triggered programs requires implementations.
WorkflowActor.implement({ reducers });
// @ts-expect-error Cleanup alone leaves Research unimplemented.
WorkflowActor.implement({ reducers, programs: { Cleanup: () => Effect.void } });
// @ts-expect-error Both programs are required when defining them separately too.
WorkflowActor.programs({ Research: () => Effect.succeed("report") });

const programs = WorkflowActor.programs({
  Research: ({ input, emit }) => Effect.as(emit.FINDING(input.topic), "report"),
  Cleanup: () => Effect.void,
});
const workflow = WorkflowActor.implement({ reducers, programs });
void (workflow.programs.Cleanup() satisfies Effect.Effect<void>);

WorkflowActor.programs({
  ...programs,
  // @ts-expect-error Only programs referenced by transitions are accepted.
  Other: () => Effect.void,
});

WorkflowActor.programs({
  ...programs,
  // @ts-expect-error Research requires a string result.
  Research: () => Effect.succeed(1),
});
WorkflowActor.programs({
  ...programs,
  // @ts-expect-error Cleanup has no result.
  Cleanup: () => Effect.succeed(1),
});

WorkflowActor.implement({
  reducers,
  programs: {
    ...programs,
    // @ts-expect-error Inline implementations must honor the same output contract.
    Cleanup: () => Effect.succeed(1),
  },
});

class StopActor extends Core.Actor<StopActor>()(
  "StopActor",
  {},
  {
    state: Workflow,
    messages: Core.MessageGroup.make(Core.Message.make("STOP")),
    transitions: [stop],
  },
) {}

StopActor.implement({ reducers: { STOP: () => new Idle() } });

class Archive extends Context.Service<Archive, { readonly clear: Effect.Effect<void> }>()(
  "@t45/execution-engine/tests/program.test-d/Archive",
) {}

const withArchive = WorkflowActor.implement({
  reducers,
  programs: WorkflowActor.programs({
    ...programs,
    Cleanup: () => Archive.use((archive) => archive.clear),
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
