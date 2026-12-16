import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const Publication = Schema.Struct({ url: Schema.String, publishedAt: Schema.Number });
class Drafting extends Core.State<Drafting>()("drafting", { documentId: Schema.String }) {}
class Reviewing extends Core.State<Reviewing>()("reviewing", {
  documentId: Schema.String,
  draft: Schema.String,
  reviewer: Schema.String,
  deadline: Schema.Number,
}) {}
class Uploading extends Core.State<Uploading>()("uploading", {
  documentId: Schema.String,
  draft: Schema.String,
}) {}
class Stored extends Core.State<Stored>()("stored", { publication: Publication }) {}
class Published extends Core.State<Published>()("published", { publication: Publication }) {}
class Rejected extends Core.State<Rejected>()("rejected", {
  draft: Schema.String,
  rejectionReason: Schema.String,
}) {}
class Publishing extends Core.State<Publishing>()(
  "publishing",
  {},
  { states: [Uploading, Stored], initial: Uploading, onDone: [Stored] },
) {}
class StateSchemasState extends Core.State<StateSchemasState>()(
  "review",
  {},
  { states: [Drafting, Reviewing, Publishing, Published, Rejected], initial: Drafting },
) {}

class StateSchemas extends Core.Program<StateSchemas>()("StateSchemas", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("submit", { payload: { draft: Schema.String, reviewer: Schema.String } }),
    Core.Message.make("approve"),
    Core.Message.make("reject", { payload: { reason: Schema.String } }),
    Core.Message.make("store"),
  ),
  onDone: [Published, Rejected],
}) {}

const chart = StateSchemas.statechart({
  state: StateSchemasState,
  transitions: [
    Core.transition({ from: Drafting, tag: "submit", to: Reviewing }),
    Core.transition({ from: Reviewing, tag: "approve", to: Uploading }),
    Core.transition({ from: Reviewing, tag: "reject", to: Rejected }),
    Core.transition({ from: Uploading, tag: "store", to: Stored, after: 10 }),
    Core.transition({ from: Publishing, onDone: Stored, to: Published }),
  ],
});

export const initial = new Drafting({ documentId: "doc_42" });
export const machine = chart.implement({
  reducers: {
    submit: ({ state, payload }) =>
      new Reviewing({ ...payload, documentId: state.documentId, deadline: 1000 }),
    approve: ({ state }) => new Uploading({ documentId: state.documentId, draft: state.draft }),
    reject: ({ state, payload }) =>
      new Rejected({ draft: state.draft, rejectionReason: payload.reason }),
    store: ({ state }) =>
      new Stored({
        publication: { url: "https://example.test/" + state.documentId, publishedAt: 0 },
      }),
    publishing: {
      onDone: { stored: ({ state }) => new Published({ publication: state.publication }) },
    },
  },
});
