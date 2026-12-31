import * as Core from "../src/core.ts";

class Waiting extends Core.State<Waiting>()("Waiting", {}) {}
class Okay extends Core.State<Okay>()("Okay", {}) {}
class Nah extends Core.State<Nah>()("Nah", {}) {}
class CheckState extends Core.State<CheckState>()(
  "CheckState",
  {},
  { states: [Waiting, Okay, Nah], initial: Waiting },
) {}
class Check extends Core.Actor<Check>()("Check", {
  incoming: Core.MessageGroup.make(Core.Message.make("CHECK")),
}) {}

// Words only for states the transition can go to.
// @ts-expect-error Nah is described but isn't a target
Check.statechart({
  state: CheckState,
  transitions: [
    Core.transition({
      from: Waiting,
      tag: "CHECK",
      to: Okay,
      description: { Nah: { "Is it odd?": "no" } },
    }),
  ],
});

// The answers on one way there, or a list of ways; never an empty list.
Check.statechart({
  state: CheckState,
  transitions: [
    Core.transition({
      from: Waiting,
      tag: "CHECK",
      to: [Okay, Nah],
      description: {
        Okay: { "Is it odd?": "yes" },
        Nah: [{ "Is it odd?": "no" }, { "Is it odd?": "it is zero" }],
      },
    }),
  ],
});
Core.transition({
  from: Waiting,
  tag: "CHECK",
  to: Okay,
  // @ts-expect-error A list has at least one way.
  description: { Okay: [] },
});
