import { assert, it } from "@effect/vitest";
import { Collections } from "@t45/charts/capabilities/Collections";
import type { RunEvent } from "@t45/contracts/resources/Runner";
import { type ReduceRequest, selectProgram } from "@t45/execution-engine/guest";
import { Effect } from "effect";

import { checkImplementation } from "../src/CheckImplementation.ts";
import { implementations } from "../src/programs/Capabilities.ts";
import { makePrograms } from "../src/programs/Runner.ts";
import { workerdPlace } from "../src/programs/WorkerdPlace.ts";
import { requestOf, runToEnd, start } from "./runs.testkit.ts";

/** Names are read and a limit is set, in any order. Then a program looks up the names. */
const chart = `import * as Core from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

const names = Schema.Array(Schema.String);
export class Reading extends Core.State<Reading>()("Reading", {}) {}
export class Read extends Core.State<Read>()("Read", { names }) {}
class Names extends Core.State<Names>()("Names", {}, { states: [Reading, Read], initial: Reading }) {}
export class Asking extends Core.State<Asking>()("Asking", {}) {}
export class Asked extends Core.State<Asked>()("Asked", { limit: Schema.Number }) {}
class Limit extends Core.State<Limit>()("Limit", {}, { states: [Asking, Asked], initial: Asking }) {}
class Preparing extends Core.State<Preparing>()("Preparing", {}, { parallel: [Names, Limit] }) {}
export class Matching extends Core.State<Matching>()("Matching", { names }) {}
export class Done extends Core.State<Done>()("Done", { known: names }) {}
class Whole extends Core.State<Whole>()(
  "Whole",
  {},
  { states: [Preparing, Matching, Done], initial: Preparing },
) {}

export class Match extends Core.Program<Match>()("Match", {
  input: Schema.Struct({ names }),
  outgoing: Core.MessageGroup.make(Core.Message.make("MATCHED", { payload: { known: names } })),
}) {}
class Suppliers extends Core.Actor<Suppliers>()("Suppliers", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("READ", { payload: { names } }),
    Core.Message.make("LIMITED", { payload: { limit: Schema.Number } }),
    Core.Message.make("START"),
  ),
}) {}
export const chart = Suppliers.statechart({
  state: Whole,
  transitions: [
    Core.transition({ from: Reading, tag: "READ", to: Read }),
    Core.transition({ from: Asking, tag: "LIMITED", to: Asked }),
    Core.transition({ from: [Read, Asked], tag: "START", to: Matching, triggers: Match }),
    Core.transition({ from: Matching, tag: "MATCHED", to: Done }),
    Core.transition({ from: Matching, when: Match.Stopped, to: Matching }),
  ],
});
`;
const files = {
  "implementation.ts": `import { Asked, chart, Done, Matching, Read } from "./chart.ts";
import { program as Match } from "./programs/Match.ts";

export const machine = chart.implement({
  reducers: {
    READ: ({ payload }) => new Read({ names: payload.names }),
    LIMITED: ({ payload }) => new Asked({ limit: payload.limit }),
    START: ({ state: [read, asked] }) =>
      new Matching({ names: read.names.slice(0, asked.limit) }),
    MATCHED: ({ payload }) => new Done({ known: payload.known }),
    Match: {
      Stopped: ({ state, payload }) => {
        if (payload._tag === "Failed") throw new Error("Match failed: " + payload.error);
        return new Matching({ names: state.names });
      },
    },
  },
  programs: { Match },
});
`,
  "programs/Match.ts": `import { Collections } from "@t45/charts/capabilities/Collections";
import * as Effect from "effect/Effect";

import { Match } from "../chart.ts";

export const program = Match.implement({
  capabilities: [Collections],
  run: ({ input, emit }) =>
    Effect.gen(function* () {
      const { find } = yield* Collections;
      const found = yield* Effect.forEach(input.names, (name) =>
        find({ collection: "suppliers", where: { name } }),
      );
      yield* emit.MATCHED({ known: found.flat().map(({ key }) => key) });
    }),
});
`,
};

const makeBundle = Effect.gen(function* () {
  const { diagnostics, bundle } = yield* checkImplementation({ chart, files });
  assert.deepStrictEqual(diagnostics, []);
  return bundle!;
});
const makeWorkerdPrograms = makePrograms({ places: [workerdPlace], implementations });

it.effect("a chart's code, as one module, makes the next state from one kept as JSON", () =>
  Effect.gen(function* () {
    const code = yield* makeBundle;
    const programs = yield* makeWorkerdPrograms;
    const reduce = (input: ReduceRequest) => runToEnd(programs, requestOf({ code, input }));
    const answered = (state: ReduceRequest["payload"]): RunEvent[] => [
      { _tag: "Message", tag: "REDUCED", payload: { state }, after: null },
      { _tag: "Ended" },
    ];
    const names = ["Miller", "Smith"];
    const matching = { _tag: "Matching", names: ["Miller"] };

    assert.deepStrictEqual(
      yield* reduce({
        program: null,
        name: "START",
        states: [
          { _tag: "Read", names },
          { _tag: "Asked", limit: 1 },
        ],
        isJoin: true,
        payload: null,
      }),
      answered(matching),
    );
    assert.deepStrictEqual(
      yield* reduce({
        program: null,
        name: "MATCHED",
        states: [matching],
        isJoin: false,
        payload: { known: ["Miller"] },
      }),
      answered({ _tag: "Done", known: ["Miller"] }),
    );
    const stop = { program: "Match", name: "Stopped", states: [matching], isJoin: false };
    assert.deepStrictEqual(
      yield* reduce({ ...stop, payload: { _tag: "Lost" } }),
      answered(matching),
    );
    assert.deepStrictEqual(
      yield* reduce({ ...stop, payload: { _tag: "Failed", error: "No supplier." } }),
      [
        {
          _tag: "Message",
          tag: "REDUCED",
          payload: { error: "Match failed: No supplier." },
          after: null,
        },
        { _tag: "Ended" },
      ],
    );
  }),
);

it.effect("a program of the chart's code gets the records that the server answers with", () =>
  Effect.gen(function* () {
    const programs = yield* makeWorkerdPrograms;
    const request = requestOf({
      code: selectProgram(yield* makeBundle, "Match"),
      input: { names: ["Miller"] },
      capabilities: [{ id: Collections.key, settings: null }],
    });
    const { next } = yield* start(programs, request);
    const call = {
      _tag: "capabilityCall" as const,
      callId: "1",
      capability: Collections.key,
      tool: "find",
      input: { collection: "suppliers", where: { name: "Miller" } },
    };
    assert.deepStrictEqual(yield* next, { _tag: "Update", update: call });
    yield* programs.answerCall({
      runId: request.runId,
      callId: call.callId,
      answer: { _tag: "Done", output: [{ key: "miller-ltd", values: { name: "Miller" } }] },
    });
    assert.deepStrictEqual(
      [yield* next, yield* next],
      [
        { _tag: "Message", tag: "MATCHED", payload: { known: ["miller-ltd"] }, after: null },
        { _tag: "Ended" },
      ],
    );
  }),
);
