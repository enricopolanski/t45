/** The work of a step in the browser of its run: its commands, then the page that it recognises. */
import * as Core from "@t45/execution-engine/core";
import { decodeJson } from "@t45/execution-engine/saved";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { RUNNER_LOST } from "./automation-run.ts";
import { program, UseBrowser } from "./programs/use-browser.ts";

class Unstarted extends Core.State<Unstarted>()("Unstarted", {}) {}
class Working extends Core.State<Working>()("Working", { input: Schema.Json }) {}
class Done extends Core.State<Done>()("Done", { answer: Schema.String, data: Schema.Json }) {}
class BrowserProgramState extends Core.State<BrowserProgramState>()(
  "BrowserProgramState",
  {},
  { states: [Unstarted, Working, Done, Core.Failed], initial: Unstarted },
) {}

/** The chart of the program `name`, whose answers are the pages that the step knows. */
export function makeBrowserProgram(
  name: string,
  { input, outgoing }: Pick<Core.ActorOptions, "input" | "outgoing">,
) {
  const answers = outgoing?.messages ?? [];
  const chart = Core.Program()(name, {
    input: input ?? Schema.Void,
    outgoing: Core.MessageGroup.make(...answers),
  }).statechart({
    state: BrowserProgramState,
    start: "START",
    transitions: [
      Core.transition({ from: Unstarted, tag: "START", to: Working, triggers: UseBrowser }),
      Core.transition({ from: Working, tag: "RECOGNISED", to: [Done, Core.Failed] }),
      Core.transition({ from: Working, when: UseBrowser.Stopped, to: Core.Failed }),
    ],
  });
  return chart.implement({
    reducers: {
      START: ({ payload }) => new Working({ input: (payload ?? null) as Schema.Json }),
      RECOGNISED: ({ payload: { answer, data } }) => {
        const message = answers.find(({ type }) => type === answer);
        return message && decodeJson(message.payload, data)._tag === "Success"
          ? new Done({ answer, data })
          : new Core.Failed({ error: `What the page shows doesn't fit "${answer}".` });
      },
      UseBrowser: {
        Stopped: ({ payload }) =>
          new Core.Failed({
            error:
              payload._tag === "Failed"
                ? payload.error
                : payload._tag === "Lost"
                  ? (payload.reason ?? RUNNER_LOST)
                  : "the browser stopped unexpectedly.",
          }),
      },
    },
    emit: (state) => {
      if (state._tag !== "Done") return undefined;
      const { payload } = answers.find(({ type }) => type === state.answer)!;
      // It was checked when it came.
      return { tag: state.answer, payload: Effect.runSync(decodeJson(payload, state.data)) };
    },
    programs: { UseBrowser: program },
  });
}
