/** The work of an agent in a statechart: it takes turns until it has answered. */
import * as Core from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

import { RUNNER_LOST } from "./automation-run.ts";
import { program, TakeTurn } from "./programs/take-turn.ts";

/** One of the program's messages, by its name, with what it carries. */
const Answer = Schema.Struct({ answer: Schema.String, data: Schema.Json });
const work = { input: Schema.Json, answer: Schema.NullOr(Answer) };

class Unstarted extends Core.State<Unstarted>()("Unstarted", {}) {}
export class Working extends Core.State<Working>()("Working", work) {}
/** Its turn ended without an answer, so it got a reminder. */
export class AskedForAnswer extends Core.State<AskedForAnswer>()("AskedForAnswer", work) {}
export class Done extends Core.State<Done>()("Done", { answer: work.answer }) {}
class AgentProgramState extends Core.State<AgentProgramState>()(
  "AgentProgramState",
  {},
  { states: [Unstarted, Working, AskedForAnswer, Done, Core.Failed], initial: Unstarted },
) {}

type Turn = Working | AskedForAnswer;
/** The same turn again, or going on with another answer. */
const changeTurn = ({ _tag, input, answer }: Turn, changes: Partial<Pick<Turn, "answer">> = {}) => {
  const fields = { input, answer, ...changes };
  return _tag === "Working" ? new Working(fields) : new AskedForAnswer(fields);
};
/** What went wrong after it had answered changes nothing. */
const end = ({ answer }: Turn, error: string) =>
  answer === null ? new Core.Failed({ error }) : new Done({ answer });

/**
 * The chart of an agent that does the work of the program `name`, by the contract that the program
 * has in the chart that starts it. Whether an answer fits the contract is checked before it's sent.
 */
export function makeAgentProgram(
  name: string,
  { input, outgoing }: Pick<Core.ActorOptions, "input" | "outgoing">,
) {
  const answers = outgoing?.messages ?? [];
  const chart = Core.Program()(name, {
    input: input ?? Schema.Void,
    outgoing: Core.MessageGroup.make(...answers),
    incoming: Core.MessageGroup.make(Core.Message.make("RETURN_ANSWER", { payload: Answer })),
  }).statechart({
    state: AgentProgramState,
    start: "START",
    transitions: [
      Core.transition({ from: Unstarted, tag: "START", to: Working, triggers: TakeTurn }),

      Core.transition({ from: Working, tag: "RETURN_ANSWER", to: Working }),
      Core.transition({ from: AskedForAnswer, tag: "RETURN_ANSWER", to: AskedForAnswer }),

      Core.transition({
        from: Working,
        tag: "TURN_ENDED",
        to: AskedForAnswer,
        triggers: TakeTurn,
      }),
      Core.transition({ from: Working, tag: "TURN_ENDED", to: [Done, Core.Failed] }),
      Core.transition({ from: AskedForAnswer, tag: "TURN_ENDED", to: [Done, Core.Failed] }),

      // The same turn on another key, from the disk before it.
      Core.transition({ from: Working, tag: "KEY_REFUSED", to: Working, triggers: TakeTurn }),
      Core.transition({
        from: AskedForAnswer,
        tag: "KEY_REFUSED",
        to: AskedForAnswer,
        triggers: TakeTurn,
      }),

      Core.transition({ from: Working, when: TakeTurn.Stopped, to: [Done, Core.Failed] }),
      Core.transition({ from: AskedForAnswer, when: TakeTurn.Stopped, to: [Done, Core.Failed] }),
    ],
  });
  return chart.implement({
    reducers: {
      START: ({ payload }) =>
        new Working({ input: (payload ?? null) as Schema.Json, answer: null }),
      RETURN_ANSWER: ({ state, payload }) => changeTurn(state, { answer: payload }),
      TURN_ENDED: ({ state, payload: { outcome } }) => {
        if (outcome === "failed")
          return end(state, "the agent ran into an error, as its chat shows.");
        if (answers.length === 0) return new Done({ answer: null });
        if (state._tag === "Working" && state.answer === null)
          return new AskedForAnswer({ input: state.input, answer: null });
        return end(state, "the agent ended without an answer, although it was reminded.");
      },
      KEY_REFUSED: ({ state }) => changeTurn(state),
      TakeTurn: {
        Stopped: ({ state, payload }) =>
          end(
            state,
            payload._tag === "Failed"
              ? payload.error
              : payload._tag === "Lost"
                ? (payload.reason ?? RUNNER_LOST)
                : "the agent stopped unexpectedly.",
          ),
      },
    },
    emit: (state) => {
      if (state._tag !== "Done" || state.answer === null) return undefined;
      const { answer: tag, data } = state.answer;
      const message = answers.find(({ type }) => type === tag);
      return { tag, payload: message?.payload === Schema.Void ? undefined : data };
    },
    programs: { TakeTurn: program },
  });
}
