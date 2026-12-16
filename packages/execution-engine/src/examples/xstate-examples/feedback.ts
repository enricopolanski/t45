import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

export class FeedbackApi extends Context.Service<
  FeedbackApi,
  { submit: (rating: number, comment: string) => Effect.Effect<string, string> }
>()("@t45/execution-engine/examples/xstate-examples/feedback/FeedbackApi") {}
const fields = { rating: Schema.Number, comment: Schema.String };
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
  input: Schema.Union([Editing, Submitting]),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("saved", { payload: Schema.String }),
    Core.Message.make("declined", { payload: Schema.String }),
  ),
}) {}

class Feedback extends Core.Program<Feedback>()("Feedback", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("rate", { payload: { rating: Schema.Number } }),
    Core.Message.make("comment", { payload: { comment: Schema.String } }),
    Core.Message.make("submit"),
    Core.Message.make("saved", { payload: Schema.String }),
    Core.Message.make("declined", { payload: Schema.String }),
    Core.Message.make("retry"),
    Core.Message.make("retryAfter"),
  ),
  onDone: [Submitted],
}) {}

const chart = Feedback.statechart({
  state: FeedbackState,
  transitions: [
    Core.transition({ from: Editing, tag: "rate", to: Editing }),
    Core.transition({ from: Editing, tag: "comment", to: Editing }),
    Core.transition({
      from: Editing,
      tag: "submit",
      to: [Editing, Submitting],
      triggers: SubmitFeedback,
    }),
    Core.transition({ from: Failed, tag: "retry", to: Submitting, triggers: SubmitFeedback }),
    Core.transition({
      from: Failed,
      tag: "retryAfter",
      to: Submitting,
      after: 3000,
      triggers: SubmitFeedback,
    }),
    Core.transition({ from: Submitting, tag: "saved", to: Submitted }),
    Core.transition({ from: Submitting, tag: "declined", to: Failed }),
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
    declined: ({ state, payload }) =>
      new Failed({ rating: state.rating, comment: state.comment, error: payload }),
    retry: ({ state }) => new Submitting({ rating: state.rating, comment: state.comment }),
    retryAfter: ({ state }) => new Submitting({ rating: state.rating, comment: state.comment }),
  },
  programs: {
    SubmitFeedback: ({ input, emit }) =>
      input._tag === "editing"
        ? Effect.void
        : FeedbackApi.use((api) => api.submit(input.rating, input.comment)).pipe(
            Effect.matchEffect({ onSuccess: emit.saved, onFailure: emit.declined }),
          ),
  },
});
