import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Task = Schema.Struct({
  title: Schema.NonEmptyString,
  priority: Schema.Literals(["low", "high"]),
  tags: Schema.Array(Schema.String),
});
const isTask = Schema.is(Task);

const fields = { spec: Schema.String, alwaysInvalid: Schema.Boolean, attempt: Schema.Number };
export class Starting extends Core.State<Starting>()("starting", {
  spec: Schema.String,
  alwaysInvalid: Schema.Boolean,
}) {}
class Generating extends Core.State<Generating>()("generating", fields) {}
class Validating extends Core.State<Validating>()("validating", {
  ...fields,
  raw: Schema.Unknown,
}) {}
export class Succeeded extends Core.State<Succeeded>()("succeeded", {
  task: Task,
  attempt: Schema.Number,
}) {}
export class Failed extends Core.State<Failed>()("failed", {
  attempt: Schema.Number,
  feedback: Schema.String,
}) {}

class StructuredOutputState extends Core.State<StructuredOutputState>()(
  "StructuredOutputState",
  {},
  { states: [Starting, Generating, Validating, Succeeded, Failed], initial: Starting },
) {}

class Generate extends Core.Program<Generate>()("Generate", {
  input: Generating,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("generated", { payload: { raw: Schema.Unknown } }),
  ),
}) {}

class Validate extends Core.Program<Validate>()("Validate", {
  input: Validating,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("valid", { payload: { task: Task } }),
    Core.Message.make("invalid"),
  ),
}) {}

class StructuredOutput extends Core.Actor<StructuredOutput>()("StructuredOutput", {}) {}

const chart = StructuredOutput.statechart({
  state: StructuredOutputState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Generating, triggers: Generate }),
    Core.transition({ from: Generating, tag: "generated", to: Validating, triggers: Validate }),
    Core.transition({ from: Generating, when: Generate.Stopped, to: Failed }),
    Core.transition({ from: Validating, tag: "invalid", to: Generating, triggers: Generate }),
    Core.transition({ from: Validating, tag: "invalid", to: Failed }),
    Core.transition({ from: Validating, tag: "valid", to: Succeeded }),
    Core.transition({ from: Validating, when: Validate.Stopped, to: Failed }),
  ],
});

export const initial = new Starting({ spec: "Summarize", alwaysInvalid: false });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) =>
      new Generating({ spec: state.spec, alwaysInvalid: state.alwaysInvalid, attempt: 0 }),
    generated: ({ state, payload }) =>
      new Validating({
        spec: state.spec,
        alwaysInvalid: state.alwaysInvalid,
        attempt: state.attempt,
        raw: payload.raw,
      }),
    Generate: {
      Stopped: ({ state, payload }) =>
        new Failed({
          attempt: state.attempt + 1,
          feedback: payload._tag === "Failed" ? payload.error : payload._tag,
        }),
    },
    invalid: ({ state }) => {
      const attempt = state.attempt + 1;
      return attempt >= 3
        ? new Failed({ attempt, feedback: "Invalid task" })
        : new Generating({ spec: state.spec, alwaysInvalid: state.alwaysInvalid, attempt });
    },
    valid: ({ state, payload }) => new Succeeded({ task: payload.task, attempt: state.attempt }),
    Validate: {
      Stopped: ({ state, payload }) =>
        new Failed({
          attempt: state.attempt + 1,
          feedback: payload._tag === "Failed" ? payload.error : payload._tag,
        }),
    },
  },
  programs: {
    Generate: ({ input, emit }) => {
      const title = input.spec;
      const raw =
        input.alwaysInvalid || input.attempt === 0
          ? { title }
          : input.attempt === 1
            ? { title, priority: "urgent", tags: "none" }
            : { title, priority: "high", tags: ["agent", "xstate"] };
      return Effect.andThen(Effect.sleep(120), emit.generated({ raw }));
    },
    Validate: ({ input, emit }) =>
      isTask(input.raw) ? emit.valid({ task: input.raw }) : emit.invalid(),
  },
});
