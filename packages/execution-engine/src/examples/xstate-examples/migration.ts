import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { rating: Schema.Number, comment: Schema.String };
class Editing extends Core.State<Editing>()("editing", fields) {}
class Submitting extends Core.State<Submitting>()("submitting", fields) {}
export class Submitted extends Core.State<Submitted>()("submitted", { id: Schema.String }) {}

class MigrationState extends Core.State<MigrationState>()(
  "MigrationState",
  {},
  { states: [Editing, Submitting, Submitted], initial: Editing },
) {}

class SubmitFeedback extends Core.Program<SubmitFeedback>()("SubmitFeedback", {
  input: Schema.Union([Editing, Submitting]),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("saved", { payload: Schema.String }),
    Core.Message.make("declined", { payload: Schema.String }),
  ),
}) {}

class Migration extends Core.Program<Migration>()("Migration", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("rate", { payload: { rating: Schema.Number } }),
    Core.Message.make("comment", { payload: { comment: Schema.String } }),
    Core.Message.make("submit"),
    Core.Message.make("saved", { payload: Schema.String }),
    Core.Message.make("declined", { payload: Schema.String }),
  ),
  onDone: [Submitted],
}) {}

const chart = Migration.statechart({
  state: MigrationState,
  transitions: [
    Core.transition({ from: Editing, tag: "rate", to: Editing }),
    Core.transition({ from: Editing, tag: "comment", to: Editing }),
    Core.transition({
      from: Editing,
      tag: "submit",
      to: [Editing, Submitting],
      triggers: SubmitFeedback,
    }),
    Core.transition({ from: Submitting, tag: "saved", to: Submitted }),
    Core.transition({ from: Submitting, tag: "declined", to: Editing }),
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
    declined: ({ state }) => new Editing({ rating: state.rating, comment: state.comment }),
  },
  programs: {
    SubmitFeedback: ({ input, emit }) =>
      input._tag === "editing"
        ? Effect.void
        : Effect.andThen(Effect.sleep(50), emit.saved("fb-" + input.rating)),
  },
});
