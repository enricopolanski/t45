import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import { toMermaid } from "../src/visualizer/sketch.ts";

// A number is checked. The reducer decides; the description says the same in words.
const number = { n: Schema.Number };
class Waiting extends Core.State<Waiting>()("Waiting", {}) {}
class Okay extends Core.State<Okay>()("Okay", number) {}
class Nah extends Core.State<Nah>()("Nah", number) {}
class Wrong extends Core.State<Wrong>()("Wrong", number) {}
class CheckState extends Core.State<CheckState>()(
  "CheckState",
  {},
  { states: [Waiting, Okay, Nah, Wrong], initial: Waiting },
) {}

class Check extends Core.Actor<Check>()("Check", {
  incoming: Core.MessageGroup.make(Core.Message.make("CHECK", { payload: number })),
}) {}

const chart = Check.statechart({
  state: CheckState,
  transitions: [
    Core.transition({
      from: Waiting,
      tag: "CHECK",
      to: [Okay, Nah, Wrong],
      description: {
        Okay: { "Is it bigger than 10?": "yes", "Is it odd?": "yes" },
        Nah: { "Is it bigger than 10?": "yes", "Is it odd?": "no" },
        Wrong: { "Is it bigger than 10?": "no" },
      },
    }),
  ],
});

const machine = chart.implement({
  reducers: {
    CHECK: ({ payload: { n } }) =>
      n > 10 ? (n % 2 === 1 ? new Okay({ n }) : new Nah({ n })) : new Wrong({ n }),
  },
});

it("gives each target its questions and answers in order", () => {
  const edges: readonly Core.TransitionEdge[] = machine.definition.transitions;
  const described = (to: Core.State) => edges.find((edge) => edge.to === to)?.description;
  assert.deepEqual(described(Okay), [
    [
      { question: "Is it bigger than 10?", answer: "yes" },
      { question: "Is it odd?", answer: "yes" },
    ],
  ]);
  assert.deepEqual(described(Wrong), [[{ question: "Is it bigger than 10?", answer: "no" }]]);
});

it("draws a diamond for each question, with its answers on its lines", () => {
  const graph = toMermaid(machine);
  const idOf = (name: string) => graph.match(new RegExp(`state "${name}" as (\\w+)`))?.[1];
  assert.include(graph, `${idOf("Waiting")} --> c0 : CHECK \u2014 Is it bigger than 10?`);
  assert.include(graph, `c0 --> c1 : yes \u2014 Is it odd?`);
  assert.include(graph, `c1 --> ${idOf("Okay")} : yes`);
  assert.include(graph, `c1 --> ${idOf("Nah")} : no`);
  assert.include(graph, `c0 --> ${idOf("Wrong")} : no`);
});

it("gives two answers that lead to the same place one line", () => {
  const graph = toMermaid(
    Check.statechart({
      state: CheckState,
      transitions: [
        Core.transition({
          from: Waiting,
          tag: "CHECK",
          to: [Okay, Wrong],
          description: {
            Okay: { "How big is it?": "bigger than 10" },
            Wrong: [{ "How big is it?": "10 or less" }, { "How big is it?": "not a number" }],
          },
        }),
      ],
    }).implement({ reducers: { CHECK: ({ payload: { n } }) => new Okay({ n }) } }),
  );
  const idOf = (name: string) => graph.match(new RegExp(`state "${name}" as (\\w+)`))?.[1];
  assert.include(graph, `c0 --> ${idOf("Okay")} : bigger than 10`);
  assert.include(graph, `c0 --> ${idOf("Wrong")} : 10 or less or not a number`);
  assert.notInclude(graph, "c1");
});

it("keeps several ways to the same target apart", () => {
  const twice = Check.statechart({
    state: CheckState,
    transitions: [
      Core.transition({
        from: Waiting,
        tag: "CHECK",
        to: [Okay, Wrong],
        description: {
          Wrong: [
            { "Is it bigger than 10?": "no" },
            { "Is it bigger than 10?": "yes", "Is it odd?": "no" },
          ],
        },
      }),
    ],
  });
  const [okay, wrong]: readonly Core.TransitionEdge[] = twice.definition.transitions;
  assert.isUndefined(okay?.description);
  assert.deepEqual(wrong?.description, [
    [{ question: "Is it bigger than 10?", answer: "no" }],
    [
      { question: "Is it bigger than 10?", answer: "yes" },
      { question: "Is it odd?", answer: "no" },
    ],
  ]);
});

it("refuses words for a state the transition can't go to", () => {
  assert.throws(
    () =>
      Check.statechart({
        state: CheckState,
        transitions: [
          Core.transition({
            from: Waiting,
            tag: "CHECK",
            to: Okay,
            description: { Nah: { "Is it odd?": "no" } } as never,
          }),
        ],
      }),
    /"Nah" is described on "CHECK" but isn't one of its targets/,
  );
});

it.effect("still goes where the reducer says", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(machine, { initial: new Waiting() });
    assert.deepEqual(
      yield* actor.send.CHECK({ n: 12 }),
      new Core.Accepted({ state: new Nah({ n: 12 }) }),
    );
  }),
);

it("keeps the lines of a diamond in the region it leaves", () => {
  class Counting extends Core.State<Counting>()("Counting", {}) {}
  class Watching extends Core.State<Watching>()("Watching", {}) {}
  class Busy extends Core.State<Busy>()("Busy", {}, { parallel: [Counting, Watching] }) {}
  class Stopped extends Core.State<Stopped>()("Stopped", {}) {}
  class Root extends Core.State<Root>()("Root", {}, { states: [Busy, Stopped], initial: Busy }) {}
  const graph = toMermaid(
    Check.statechart({
      state: Root,
      transitions: [
        Core.transition({
          from: Counting,
          tag: "CHECK",
          to: [Counting, Stopped],
          description: { Counting: { "Enough?": "no" }, Stopped: { "Enough?": "yes" } },
        }),
      ],
    }).implement({ reducers: { CHECK: () => new Stopped({}) } }),
  );
  const idOf = (name: string) => graph.match(new RegExp(`state "${name}" as (\\w+)`))?.[1];
  assert.include(graph, `c0 --> ${idOf("Counting")} : no`);
  assert.include(graph, `c0 --> ${idOf("Stopped")} : yes`);
});
