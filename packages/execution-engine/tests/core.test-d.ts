import * as Schema from "effect/Schema";
import * as Core from "../src/core.ts";
import * as Effect from "effect/Effect";

class Zero extends Core.State<Zero>()("0", {}) {}
class OtherZero extends Core.State<OtherZero>()("0", {}) {}
class One extends Core.State<One>()("1", {}) {}
class Two extends Core.State<Two>()("2", {}) {}

/*
 * Should fail because the two sibling states have the same IDs.
 */
class CompositeSameIdFails extends Core.State<CompositeSameIdFails>()(
  "CompositeSameIdFails",
  {},
  {
    // @ts-expect-error Sibling states must have distinct IDs.
    states: [Zero, OtherZero],
    initial: Zero,
  },
) {}

/*
TODO: Ideally this should fail at compile time if inital isn't one of the declared states.
E.g. I'd like this to fail if `initial` is `OtherZero`, in fact it doesn't fail because the tag matches.
In practice, it only fails at runtime, which is a very subpar experience.
*/
class CompositeDifferentInitialFails extends Core.State<CompositeDifferentInitialFails>()(
  "Composite",
  {},
  {
    states: [Zero, One],
    // @ts-expect-error Two is not a member of `states`
    initial: Two,
  },
) {}

/*
Should NOT fail, as the two states are now distinct.
*/
class Composite extends Core.State<Composite>()(
  "Composite",
  {},
  {
    states: [Zero, One],
    initial: One,
  },
) {}

/*
Should NOT fail, having a composite as a child
*/
class CompositeWithCompositeInitial extends Core.State<CompositeWithCompositeInitial>()(
  "CompositeWithCompositeInitial",
  {},
  {
    states: [Composite],
    initial: Composite,
  },
) {}

/*
Should NOT fail, we should be able to override the initial state.
*/
class CompositeWithInitialOverride extends Core.State<CompositeWithInitialOverride>()(
  "CompositeWithInitialOverride",
  {},
  {
    states: [Composite],
    initial: Zero,
  },
) {}

/*
Should fail because Two is not a valid child
*/
class CompositeWithInitialOverrideFails extends Core.State<CompositeWithInitialOverrideFails>()(
  "CompositeWithInitialOverrideFails",
  {},
  {
    states: [Composite],
    // @ts-expect-error Two is not a member of `states`
    initial: Two,
  },
) {}

class CompositeWithoutChildrenFails extends Core.State<CompositeWithoutChildrenFails>()(
  "CompositeWithoutChildrenFails",
  {},
  {
    // @ts-expect-error A composite state requires at least one child.
    states: [],
    initial: Zero,
  },
) {}

class Messages extends Core.MessageGroup.make(
  Core.Message.make("SET", { payload: Schema.Literals([0, 1]) }),
  Core.Message.make("RESET"),
) {}

class CompositeActor extends Core.Actor<CompositeActor>()(
  "CompositeActor",
  {},
  {
    state: Composite,
    messages: Messages,
  },
) {}

const composite = CompositeActor.implement({
  RESET: () => Effect.sync(() => new One()),
  SET: ({ payload }) => Effect.sync(() => (payload === 1 ? new One() : new Zero())),
});

const actor = Core.createActor(composite);

// Verfy the message contract reaches `send`

void actor.send.SET(0);
void actor.send.RESET();

// @ts-expect-error Invalid argument
void actor.send.SET(2);
// @ts-expect-error Invalid argument
void actor.send.RESET(2);
// @ts-expect-error toggle does not exist
void actor.send.TOGGLE();

// @ts-expect-error RESET is declared and requires a handler.
CompositeActor.implement({ SET: composite.handlers.SET });

CompositeActor.implement({
  SET: composite.handlers.SET,
  // @ts-expect-error Two is outside Composite's state tree.
  RESET: () => Effect.succeed(new Two()),
});
import * as Context from "effect/Context";

class ResetConfig extends Context.Service<ResetConfig, { readonly value: 0 | 1 }>()(
  "@t45/execution-engine/tests/core.test-d/ResetConfig",
) {}

const actorWithConfig = Core.createActor(
  CompositeActor.implement({
    SET: composite.handlers.SET,
    RESET: () => Effect.map(ResetConfig, ({ value }) => (value === 0 ? new Zero() : new One())),
  }),
);

const reset = actorWithConfig.send.RESET();

// @ts-expect-error RESET requires ResetConfig.
// @effect-diagnostics-next-line missingEffectContext:off
const withoutConfig: Effect.Effect<void, Schema.SchemaError> = reset;

const withConfig: Effect.Effect<void, Schema.SchemaError> = reset.pipe(
  Effect.provideService(ResetConfig, { value: 0 }),
);
class EncodedMessages extends Core.MessageGroup.make(
  Core.Message.make("SET", { payload: Schema.NumberFromString }),
) {}

class EncodedActor extends Core.Actor<EncodedActor>()(
  "EncodedActor",
  {},
  {
    state: Composite,
    messages: EncodedMessages,
  },
) {}

const encodedActor = Core.createActor(
  EncodedActor.implement({
    SET: ({ payload }) => Effect.succeed(payload === 1 ? new One() : new Zero()),
  }),
);

void encodedActor.send.SET("1");

// @ts-expect-error SET takes the encoded string.
void encodedActor.send.SET(1);
