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

const setTransitions = [
  Core.transition({ from: Zero, to: Zero, tag: "SET" }),
  Core.transition({ from: Zero, to: One, tag: "SET" }),
  Core.transition({ from: One, to: Zero, tag: "SET" }),
  Core.transition({ from: One, to: One, tag: "SET" }),
] as const;

class CompositeActor extends Core.Actor<CompositeActor>()(
  "CompositeActor",
  {},
  {
    state: Composite,
    messages: Messages,
    transitions: [
      ...setTransitions,
      Core.transition({ from: Zero, to: One, tag: "RESET" }),
      Core.transition({ from: One, to: One, tag: "RESET" }),
    ],
  },
) {}

const reducers = CompositeActor.reducers({
  RESET: () => new One(),
  SET: ({ payload }) => (payload === 1 ? new One() : new Zero()),
});

const actor = Core.createActor(CompositeActor.implement({ reducers }));

void actor.send.SET(0);
void actor.send.RESET();

// @ts-expect-error Invalid argument
void actor.send.SET(2);
// @ts-expect-error Invalid argument
void actor.send.RESET(2);
// @ts-expect-error toggle does not exist
void actor.send.TOGGLE();

// @ts-expect-error RESET is declared and requires a reducer.
CompositeActor.reducers({ SET: reducers.SET });

CompositeActor.reducers({
  ...reducers,
  // @ts-expect-error Two is outside Composite's state tree.
  SET: () => new Two(),
  // @ts-expect-error Zero belongs to the tree but is not a RESET destination.
  RESET: () => new Zero(),
});

CompositeActor.reducers({
  ...reducers,
  // @ts-expect-error Reducers must return a state synchronously.
  RESET: () => Effect.succeed(new One()),
});

class EncodedMessages extends Core.MessageGroup.make(
  Core.Message.make("SET", { payload: Schema.NumberFromString }),
) {}

class EncodedActor extends Core.Actor<EncodedActor>()(
  "EncodedActor",
  {},
  {
    state: Composite,
    messages: EncodedMessages,
    transitions: setTransitions,
  },
) {}

const encodedActor = Core.createActor(
  EncodedActor.implement({
    reducers: { SET: ({ payload }) => (payload === 1 ? new One() : new Zero()) },
  }),
);

void encodedActor.send.SET("1");

// @ts-expect-error SET takes the encoded string.
void encodedActor.send.SET(1);

const timedReset = Core.Actor()(
  "TimedReset",
  {},
  {
    state: Composite,
    messages: Core.MessageGroup.make(Core.Message.make("RESET")),
    transitions: [
      Core.transition({ from: Zero, tag: "RESET", after: "30 seconds", to: [Zero, One] }),
    ],
  },
);

timedReset.reducers({
  // @ts-expect-error Even a state in the tree must be listed among the possible destinations.
  RESET: () => new Composite(),
});

// @ts-expect-error Only the scoped adapter can own deadlines.
Core.createActor(timedReset.implement({ reducers: { RESET: () => new One() } }));

Core.Actor()(
  "ScheduledPayload",
  {},
  {
    state: Composite,
    messages: EncodedMessages,
    transitions: [
      // @ts-expect-error The timer cannot supply SET's required payload.
      Core.transition({ from: Zero, tag: "SET", after: "30 seconds", to: One }),
    ],
  },
);

// @ts-expect-error A branch needs at least one possible destination.
Core.transition({ from: Zero, tag: "RESET", to: [] });

class Left extends Core.State<Left>()("left", {}, { states: [Zero, One], initial: Zero }) {}
class Right extends Core.State<Right>()("right", {}, { states: [Two], initial: Two }) {}
class Both extends Core.State<Both>()("both", {}, { parallel: [Left, Right] }) {}
const both = new Both();
void (both.left satisfies Left | Zero | One);
void (both.right satisfies Right | Two);
// @ts-expect-error The other region cannot supply the left state.
void new Both({ left: new Two() });
// @ts-expect-error A partial region cannot replace a parallel snapshot.
void (new Zero() satisfies Core.ActorState<typeof Both>);
// @ts-expect-error Each region supplies its own initial state.
Core.State()("invalid", {}, { parallel: [Left, Right], initial: Left });
// @ts-expect-error A pair of regions must have distinct names.
Core.State()("invalid", {}, { parallel: [Left, Left] });
// @ts-expect-error At least one region is required.
Core.State()("invalid", {}, { parallel: [] });
