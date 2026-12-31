import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { rating: Schema.Number, comment: Schema.String };
export class FeedbackApi extends Core.Capability<FeedbackApi>()(
  "@t45/execution-engine/examples/xstate-examples/feedback/FeedbackApi",
  {
    needs: [],
    tools: {
      submit: { input: Schema.Struct(fields), output: Schema.String, error: Schema.String },
    },
  },
) {}
class Editing extends Core.State<Editing>()("editing", fields) {}
class Submitting extends Core.State<Submitting>()("submitting", fields) {}
export class Submitted extends Core.State<Submitted>()("submitted", { id: Schema.String }) {}
export class Failed extends Core.State<Failed>()("failed", { ...fields, error: Schema.String }) {}

class FeedbackState extends Core.State<FeedbackState>()(
  "FeedbackState",
  {},
  { states: [Editing, Submitting, Submitted, Failed], initial: Editing },
) {}

class SubmitFeedback extends Core.Program<SubmitFeedback>()("SubmitFeedback", {
  input: Submitting,
  outgoing: Core.MessageGroup.make(Core.Message.make("saved", { payload: Schema.String })),
}) {}

const submitFeedback = SubmitFeedback.implement({
  capabilities: [FeedbackApi],
  run: ({ input, emit }) =>
    FeedbackApi.use((api) => api.submit(input)).pipe(Effect.flatMap(emit.saved)),
});

class Feedback extends Core.Actor<Feedback>()("Feedback", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("rate", { payload: { rating: Schema.Number } }),
    Core.Message.make("comment", { payload: { comment: Schema.String } }),
    Core.Message.make("submit"),
    Core.Message.make("retry"),
    Core.Message.make("retryAfter"),
  ),
}) {}

const chart = Feedback.statechart({
  state: FeedbackState,
  transitions: [
    Core.transition({ from: Editing, tag: "rate", to: Editing }),
    Core.transition({ from: Editing, tag: "comment", to: Editing }),
    Core.transition({ from: Editing, tag: "submit", to: Editing }),
    Core.transition({ from: Editing, tag: "submit", to: Submitting, triggers: SubmitFeedback }),
    Core.transition({ from: Failed, tag: "retry", to: Submitting, triggers: SubmitFeedback }),
    Core.transition({
      from: Failed,
      tag: "retryAfter",
      to: Submitting,
      after: 3000,
      triggers: SubmitFeedback,
    }),
    Core.transition({ from: Submitting, tag: "saved", to: Submitted }),
    Core.transition({ from: Submitting, when: SubmitFeedback.Stopped, to: Failed }),
  ],
});

export const initial = new Editing({ rating: 0, comment: "" });
export const machine = chart.implement({
  reducers: {
    rate: ({ state, payload }) => new Editing({ ...state, ...payload }),
    comment: ({ state, payload }) => new Editing({ ...state, ...payload }),
    submit: ({ state }) =>
      state.rating > 0 && state.comment.trim()
        ? new Submitting({ rating: state.rating, comment: state.comment })
        : state,
    saved: ({ payload }) => new Submitted({ id: payload }),
    SubmitFeedback: {
      Stopped: ({ state, payload }) =>
        new Failed({
          rating: state.rating,
          comment: state.comment,
          error: payload._tag === "Failed" ? payload.error : payload._tag,
        }),
    },
    retry: ({ state }) => new Submitting({ rating: state.rating, comment: state.comment }),
    retryAfter: ({ state }) => new Submitting({ rating: state.rating, comment: state.comment }),
  },
  programs: { SubmitFeedback: submitFeedback },
});
