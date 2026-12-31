/** A run of an automation, through its queue, its phases and the reminder of its result. */
import { RunQueue } from "@t45/contracts/models/Automation";
import { ChatId } from "@t45/contracts/models/Chat";
import { AutomationSkipReason } from "@t45/contracts/models/Workflow";
import * as Core from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

import { program, RunAgent } from "./programs/run-agent.ts";

/** Why a run failed whose runner went away. Benchmarks recognise their report by it. */
export const RUNNER_LOST = "the runner stopped before the run finished.";

/** A phase's chat, whose id is made with the run, and its place in the run's definition. */
const Phase = Schema.Struct({ chatId: ChatId, phase: Schema.Int });

const run = {
  ...Phase.fields,
  /** The phases that follow this one. */
  remaining: Schema.Array(Phase),
  /** Why the automation has more phases than these, if it does. */
  skipReason: Schema.NullOr(AutomationSkipReason),
  queue: Schema.NullOr(RunQueue),
  asksForResult: Schema.Boolean,
  /** What this phase's agent returned. */
  result: Schema.NullOr(Schema.Json),
};

class Unstarted extends Core.State<Unstarted>()("Unstarted", {}) {}
export class Waiting extends Core.State<Waiting>()("Waiting", run) {}
export class Working extends Core.State<Working>()("Working", run) {}
export class AskedForResult extends Core.State<AskedForResult>()("AskedForResult", run) {}
/** A phase ended well, and the next one waits for its chat. */
export class BetweenPhases extends Core.State<BetweenPhases>()("BetweenPhases", run) {}
export class Completed extends Core.State<Completed>()("Completed", {
  result: run.result,
  /** Why phases that would have followed didn't start. */
  skipReason: run.skipReason,
}) {}
export class RunFailed extends Core.State<RunFailed>()("RunFailed", {
  /** Reads on after "Failed: ". Null when the agent's own messages say it. */
  reason: Schema.NullOr(Schema.String),
}) {}
export class RunStopped extends Core.State<RunStopped>()("RunStopped", {}) {}
class RunState extends Core.State<RunState>()(
  "RunState",
  {},
  {
    states: [
      Unstarted,
      Waiting,
      Working,
      AskedForResult,
      BetweenPhases,
      Completed,
      RunFailed,
      RunStopped,
    ],
    initial: Unstarted,
  },
) {}

class AutomationRun extends Core.Actor<AutomationRun>()("AutomationRun", {
  input: Schema.Struct({
    phases: Schema.NonEmptyArray(Phase),
    skipReason: run.skipReason,
    queue: run.queue,
    asksForResult: run.asksForResult,
  }),
  incoming: Core.MessageGroup.make(
    /** Its queue has a place for it, which it keeps until it ends. */
    Core.Message.make("TURN_CAME"),
    /** From the agent. Whether the result fits the automation's schema is checked before. */
    Core.Message.make("RETURN_RESULT", { payload: { result: Schema.Json } }),
    /** The next phase has its chat. */
    Core.Message.make("START_PHASE"),
    /** The next phase can't start. */
    Core.Message.make("SKIP_PHASES", { payload: { reason: AutomationSkipReason } }),
    /** The step it works on is done: the turn may finish, but no further phase starts. */
    Core.Message.make("CLOSE_STEP"),
    Core.Message.make("STOP"),
  ),
}) {}

const chart = AutomationRun.statechart({
  state: RunState,
  start: "START",
  transitions: [
    Core.transition({ from: Unstarted, tag: "START", to: Waiting }),
    Core.transition({ from: Unstarted, tag: "START", to: Working, triggers: RunAgent }),
    Core.transition({ from: Waiting, tag: "TURN_CAME", to: Working, triggers: RunAgent }),

    Core.transition({ from: Working, tag: "TURN_ENDED", to: AskedForResult, triggers: RunAgent }),
    Core.transition({
      from: Working,
      tag: "TURN_ENDED",
      to: [BetweenPhases, Completed, RunFailed],
    }),
    Core.transition({
      from: AskedForResult,
      tag: "TURN_ENDED",
      to: [BetweenPhases, Completed, RunFailed],
    }),

    Core.transition({ from: BetweenPhases, tag: "START_PHASE", to: Working, triggers: RunAgent }),
    Core.transition({ from: BetweenPhases, tag: "START_PHASE", to: Completed }),
    Core.transition({ from: BetweenPhases, tag: "SKIP_PHASES", to: Completed }),

    // The same turn on another key, from the disk before it.
    Core.transition({ from: Working, tag: "KEY_REFUSED", to: Working, triggers: RunAgent }),
    Core.transition({
      from: AskedForResult,
      tag: "KEY_REFUSED",
      to: AskedForResult,
      triggers: RunAgent,
    }),

    Core.transition({ from: Working, when: RunAgent.Lost, to: [Completed, RunFailed] }),
    Core.transition({ from: AskedForResult, when: RunAgent.Lost, to: [Completed, RunFailed] }),
    // Failed, cancelled, or ended without saying how its turn ended.
    Core.transition({ from: Working, when: RunAgent.Stopped, to: RunFailed }),
    Core.transition({ from: AskedForResult, when: RunAgent.Stopped, to: RunFailed }),

    Core.transition({ from: Working, tag: "RETURN_RESULT", to: Working }),
    Core.transition({ from: AskedForResult, tag: "RETURN_RESULT", to: AskedForResult }),

    Core.transition({ from: Waiting, tag: "CLOSE_STEP", to: Waiting }),
    Core.transition({ from: Working, tag: "CLOSE_STEP", to: Working }),
    Core.transition({ from: AskedForResult, tag: "CLOSE_STEP", to: AskedForResult }),
    Core.transition({ from: BetweenPhases, tag: "CLOSE_STEP", to: BetweenPhases }),

    Core.transition({ from: Waiting, tag: "STOP", to: RunStopped }),
    Core.transition({ from: Working, tag: "STOP", to: RunStopped }),
    Core.transition({ from: AskedForResult, tag: "STOP", to: RunStopped }),
    Core.transition({ from: BetweenPhases, tag: "STOP", to: RunStopped }),
  ],
});

type Turn = Working | AskedForResult;
const fieldsOf = ({ _tag, ...fields }: Waiting | Turn | BetweenPhases) => fields;
const complete = ({ result, skipReason }: Turn | BetweenPhases) =>
  new Completed({ result, skipReason });
/** The turn in progress, with other data. */
const changeTurn = (state: Turn, changes: Partial<ReturnType<typeof fieldsOf>> = {}) => {
  const fields = { ...fieldsOf(state), ...changes };
  return state._tag === "Working" ? new Working(fields) : new AskedForResult(fields);
};

export const automationRun = chart.implement({
  reducers: {
    START: ({ payload: { phases, ...options } }) => {
      const [first, ...remaining] = phases;
      const fields = { ...first, ...options, remaining, result: null };
      return options.queue === null ? new Working(fields) : new Waiting(fields);
    },
    TURN_CAME: ({ state }) => new Working(fieldsOf(state)),
    TURN_ENDED: ({ state, payload: { outcome } }) => {
      if (outcome === "failed") return new RunFailed({ reason: null });
      if (state._tag === "Working" && state.asksForResult && state.result === null)
        return new AskedForResult(fieldsOf(state));
      return state.remaining.length === 0 ? complete(state) : new BetweenPhases(fieldsOf(state));
    },
    START_PHASE: ({ state }) => {
      const [next, ...remaining] = state.remaining;
      return next === undefined
        ? complete(state)
        : new Working({ ...fieldsOf(state), ...next, remaining, result: null });
    },
    SKIP_PHASES: ({ state, payload: { reason } }) =>
      // None is skipped if the step was closed in the meantime.
      state.remaining.length === 0
        ? complete(state)
        : new Completed({ result: state.result, skipReason: reason }),
    KEY_REFUSED: ({ state }) => changeTurn(state),
    RunAgent: {
      // Only a run that is there for its result is done once it returned one.
      Lost: ({ state, payload: { reason } }) =>
        state.asksForResult && state.result !== null
          ? complete(state)
          : new RunFailed({ reason: reason ?? RUNNER_LOST }),
      Stopped: ({ payload }) =>
        new RunFailed({
          reason: payload._tag === "Failed" ? payload.error : "the run stopped unexpectedly.",
        }),
    },
    RETURN_RESULT: ({ state, payload: { result } }) => changeTurn(state, { result }),
    CLOSE_STEP: ({ state }) => {
      const closed = { remaining: [], skipReason: null };
      if (state._tag === "Waiting") return new Waiting({ ...fieldsOf(state), ...closed });
      if (state._tag === "BetweenPhases")
        return new BetweenPhases({ ...fieldsOf(state), ...closed });
      return changeTurn(state, closed);
    },
    STOP: () => new RunStopped(),
  },
  programs: { RunAgent: program },
});
