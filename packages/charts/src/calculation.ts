/** Keeps the result of a step's script up to date. One actor per step with a script calculator. */
import { Field } from "@t45/contracts/models/Field";
import {
  buildScriptResult,
  readScriptedReview,
  StepCalculator,
} from "@t45/contracts/models/StepCalculator";
import * as Core from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

import { program, RunScript } from "./programs/run-script.ts";

/** What the script's answer must fit. A ticket's workflow version is frozen, so it never changes. */
const Expected = Schema.Struct({ calculator: StepCalculator, fields: Schema.Array(Field) });
const expected = { expected: Expected };
/** The hash of the script's files and inputs, which stay out of the state. */
const inputs = { revision: Schema.String };
/** How many times in a row the script was lost, since anyone asked for it. */
const losses = { losses: Schema.Int };
/** With the pause between them, ten minutes: a runner that restarts or is deployed is back by then. */
const MAX_LOSSES = 300;
/** Of a script whose own machine died, which it may have caused itself. */
const MAX_MACHINES_LOST = 3;

class Unopened extends Core.State<Unopened>()("Unopened", {}) {}
export class Idle extends Core.State<Idle>()("Idle", expected) {}
export class Calculating extends Core.State<Calculating>()("Calculating", {
  ...expected,
  ...inputs,
  ...losses,
  /** The inputs changed since the script started: it runs again on these once it stops. */
  next: Schema.NullOr(Schema.String),
}) {}
/** A script does nothing outside its place, so a lost one runs again, once the runner is back. */
export class ScriptLost extends Core.State<ScriptLost>()("ScriptLost", {
  ...expected,
  ...inputs,
  ...losses,
}) {}
export class Calculated extends Core.State<Calculated>()("Calculated", {
  ...expected,
  ...inputs,
}) {}
export class NotCalculated extends Core.State<NotCalculated>()("NotCalculated", {
  ...expected,
  ...inputs,
  reason: Schema.String,
}) {}
class CalculationState extends Core.State<CalculationState>()(
  "CalculationState",
  {},
  {
    states: [Unopened, Idle, Calculating, ScriptLost, Calculated, NotCalculated],
    initial: Unopened,
  },
) {}

class Calculation extends Core.Actor<Calculation>()("Calculation", {
  /** `calculated` is the revision of the result the step already has. */
  input: Schema.Struct({ ...expected, calculated: Schema.NullOr(Schema.String) }),
  incoming: Core.MessageGroup.make(
    Core.Message.make("INPUTS_CHANGED", { payload: inputs }),
    Core.Message.make("RUN_AGAIN"),
    Core.Message.make("LEAVE_STEP"),
  ),
}) {}

/** The script's answer as the step's result, or why it isn't one. */
export const readAnswer = (
  { calculator, fields }: typeof Expected.Type,
  output: { readonly [name: string]: Schema.Json },
) => {
  const report = calculator.review === true ? readScriptedReview(output) : null;
  if (calculator.review === true && report?.review === undefined)
    return "The calculation must return its review.";
  const result = buildScriptResult(calculator, fields, report?.outputs ?? output);
  if (typeof result === "string") return result;
  return {
    ...result,
    ...(report?.review === undefined ? {} : { review: report.review }),
    ...(report?.data === undefined ? {} : { data: report.data }),
  };
};

const chart = Calculation.statechart({
  state: CalculationState,
  start: "OPEN",
  transitions: [
    Core.transition({ from: Unopened, tag: "OPEN", to: [Idle, Calculated] }),

    Core.transition({ from: Idle, tag: "INPUTS_CHANGED", to: Calculating, triggers: RunScript }),
    // The running script isn't interrupted.
    Core.transition({ from: Calculating, tag: "INPUTS_CHANGED", to: Calculating }),
    Core.transition({
      from: Calculated,
      tag: "INPUTS_CHANGED",
      to: Calculating,
      triggers: RunScript,
    }),
    Core.transition({ from: Calculated, tag: "INPUTS_CHANGED", to: Calculated }),
    // Also with the same inputs: opening the step tries again.
    Core.transition({
      from: NotCalculated,
      tag: "INPUTS_CHANGED",
      to: Calculating,
      triggers: RunScript,
    }),

    Core.transition({ from: Calculating, tag: "CALCULATED", to: Calculating, triggers: RunScript }),
    Core.transition({ from: Calculating, tag: "CALCULATED", to: [Calculated, NotCalculated] }),
    Core.transition({
      from: Calculating,
      when: RunScript.Stopped,
      to: Calculating,
      triggers: RunScript,
    }),
    Core.transition({ from: Calculating, when: RunScript.Stopped, to: NotCalculated }),

    Core.transition({ from: Calculating, when: RunScript.Lost, to: [ScriptLost, NotCalculated] }),
    Core.transition({
      from: ScriptLost,
      tag: "RUN_AGAIN",
      after: "2 seconds",
      to: Calculating,
      triggers: RunScript,
    }),
    Core.transition({
      from: ScriptLost,
      tag: "INPUTS_CHANGED",
      to: Calculating,
      triggers: RunScript,
    }),

    Core.transition({ from: Calculating, tag: "LEAVE_STEP", to: Idle }),
    Core.transition({ from: ScriptLost, tag: "LEAVE_STEP", to: Idle }),
    Core.transition({ from: Calculated, tag: "LEAVE_STEP", to: Idle }),
    Core.transition({ from: NotCalculated, tag: "LEAVE_STEP", to: Idle }),
  ],
});

/** The run on the inputs that changed while the script ran. */
const nextRun = ({ expected, next }: Calculating) =>
  next === null ? null : new Calculating({ expected, revision: next, next: null, losses: 0 });

export const calculation = chart.implement({
  reducers: {
    OPEN: ({ payload: { expected, calculated } }) =>
      calculated === null
        ? new Idle({ expected })
        : new Calculated({ expected, revision: calculated }),
    INPUTS_CHANGED: ({ state, payload: { revision } }) => {
      if (state._tag === "Calculating")
        return new Calculating({ ...state, next: revision === state.revision ? null : revision });
      if (state._tag === "Calculated" && revision === state.revision) return state;
      return new Calculating({ expected: state.expected, revision, next: null, losses: 0 });
    },
    RUN_AGAIN: ({ state: { expected, revision, losses } }) =>
      new Calculating({ expected, revision, next: null, losses }),
    CALCULATED: ({ state, payload: { output } }) => {
      const next = nextRun(state);
      if (next !== null) return next;
      const { expected, revision } = state;
      const answer = readAnswer(expected, output);
      return typeof answer === "string"
        ? new NotCalculated({ expected, revision, reason: answer })
        : new Calculated({ expected, revision });
    },
    RunScript: {
      Lost: ({ state, payload: { reason } }) => {
        const { expected, revision, next } = state;
        const losses = next === null ? state.losses + 1 : 1;
        return losses < (reason === undefined ? MAX_LOSSES : MAX_MACHINES_LOST)
          ? new ScriptLost({ expected, revision: next ?? revision, losses })
          : new NotCalculated({
              expected,
              revision,
              reason: reason ?? "The script was lost too often.",
            });
      },
      Stopped: ({ state, payload }) =>
        nextRun(state) ??
        new NotCalculated({
          expected: state.expected,
          revision: state.revision,
          reason:
            payload._tag === "Failed" ? payload.error : "The script stopped before it answered.",
        }),
    },
    LEAVE_STEP: ({ state: { expected } }) => new Idle({ expected }),
  },
  programs: { RunScript: program },
});
