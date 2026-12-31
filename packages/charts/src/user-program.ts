/** The work of a step that a person does: it waits until one of its answers comes, and gives that. */
import * as Core from "@t45/execution-engine/core";
import { decodeJson, encodeJson } from "@t45/execution-engine/saved";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

type Contract = Core.Program["definition"];

/** What starts the program, each time a person is asked. */
export const ASK = "ASK";

class Unasked extends Core.State<Unasked>()("Unasked", {}) {}
class Asked extends Core.State<Asked>()("Asked", {}) {}
class Answered extends Core.State<Answered>()("Answered", {
  answer: Schema.String,
  data: Schema.Json,
}) {}
class UserProgramState extends Core.State<UserProgramState>()(
  "UserProgramState",
  {},
  { states: [Unasked, Asked, Answered], initial: Unasked },
) {}

/** The program `name` of a chart, whose answers a person sends to it under their own names. */
export function makeUserProgram(name: string, { input, outgoing }: Contract): Core.Statechart {
  const answers = outgoing?.messages ?? [];
  const chart = Core.Program()(name, {
    ...(input && { input }),
    ...(outgoing && { outgoing, incoming: outgoing }),
  } as never).statechart({
    state: UserProgramState,
    start: ASK,
    transitions: [
      { from: Unasked, tag: ASK, to: Asked },
      ...answers.map(({ type }) => ({ from: Asked, tag: type, to: Answered })),
    ],
  } as never);
  const answerWith =
    ({ type, payload: schema }: (typeof answers)[number]) =>
    ({ payload }: { readonly payload: unknown }) =>
      new Answered({ answer: type, data: encodeJson(schema, payload) });
  return chart.implement({
    reducers: {
      [ASK]: () => new Asked(),
      ...Object.fromEntries(answers.map((answer) => [answer.type, answerWith(answer)])),
    },
    emit: (state: Unasked | Asked | Answered) => {
      if (state._tag !== "Answered") return undefined;
      const { payload: schema } = answers.find(({ type }) => type === state.answer)!;
      // It was made with the same schema.
      return { tag: state.answer, payload: Effect.runSync(decodeJson(schema, state.data)) };
    },
  } as never) as unknown as Core.Statechart;
}
