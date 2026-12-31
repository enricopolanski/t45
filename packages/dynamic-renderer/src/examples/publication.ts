import * as Core from "@t45/execution-engine/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// A document is reviewed by a program that is a chart, then uploaded by one that is code.

class Reading extends Core.State<Reading>()("Reading", {}) {}
class AwaitingChanges extends Core.State<AwaitingChanges>()("AwaitingChanges", {
  comment: Schema.String,
}) {}
class Approved extends Core.State<Approved>()("Approved", {}) {}
class Declined extends Core.State<Declined>()("Declined", { reason: Schema.String }) {}
class ReviewState extends Core.State<ReviewState>()(
  "ReviewState",
  {},
  { states: [Reading, AwaitingChanges, Approved, Declined], initial: Reading },
) {}

const COMMENT = Core.Message.make("COMMENT", { payload: Schema.String });
const RESUBMIT = Core.Message.make("RESUBMIT");
const APPROVE = Core.Message.make("APPROVE");
const DECLINE = Core.Message.make("DECLINE", { payload: { reason: Schema.String } });

class Review extends Core.Program<Review>()("Review", {
  incoming: Core.MessageGroup.make(COMMENT, RESUBMIT, APPROVE, DECLINE),
  outgoing: Core.MessageGroup.make(
    Core.Message.make("APPROVED"),
    Core.Message.make("DECLINED", { payload: { reason: Schema.String } }),
  ),
}) {}

const review = Review.statechart({
  state: ReviewState,
  transitions: [
    Core.transition({ from: Reading, tag: "COMMENT", to: AwaitingChanges }),
    Core.transition({ from: AwaitingChanges, tag: "RESUBMIT", to: Reading }),
    Core.transition({ from: Reading, tag: "APPROVE", to: Approved }),
    Core.transition({ from: Reading, tag: "DECLINE", to: Declined }),
  ],
}).implement({
  reducers: {
    COMMENT: ({ payload: comment }) => new AwaitingChanges({ comment }),
    RESUBMIT: () => new Reading(),
    APPROVE: () => new Approved(),
    DECLINE: ({ payload: { reason } }) => new Declined({ reason }),
  },
  emit: (state) => {
    if (state._tag === "Approved") return { tag: "APPROVED", payload: undefined };
    if (state._tag === "Declined") return { tag: "DECLINED", payload: { reason: state.reason } };
    return undefined;
  },
});

class Draft extends Core.State<Draft>()("Draft", {}) {}
class InReview extends Core.State<InReview>()("InReview", {}) {}
export class Accepted extends Core.State<Accepted>()("Accepted", {}) {}
class Rejected extends Core.State<Rejected>()("Rejected", { reason: Schema.String }) {}
class Uploading extends Core.State<Uploading>()("Uploading", { percent: Schema.Number }) {}
class Published extends Core.State<Published>()("Published", { url: Schema.String }) {}
class PublicationState extends Core.State<PublicationState>()(
  "PublicationState",
  {},
  { states: [Draft, InReview, Accepted, Rejected, Uploading, Published], initial: Draft },
) {}

class Upload extends Core.Program<Upload>()("Upload", {
  outgoing: Core.MessageGroup.make(
    Core.Message.make("PROGRESS", { payload: Schema.Number }),
    Core.Message.make("UPLOADED", { payload: { url: Schema.String } }),
  ),
}) {}

class Publication extends Core.Actor<Publication>()("Publication", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("SUBMIT"),
    Core.Message.make("REVISE"),
    Core.Message.make("UPLOAD"),
    COMMENT,
    RESUBMIT,
    APPROVE,
    DECLINE,
  ),
}) {}

export const publication = Publication.statechart({
  state: PublicationState,
  transitions: [
    Core.transition({
      from: Draft,
      tag: "SUBMIT",
      to: InReview,
      triggers: Core.invoke(Review, { forward: ["COMMENT", "RESUBMIT", "APPROVE", "DECLINE"] }),
    }),
    Core.transition({ from: InReview, tag: "APPROVED", to: Accepted }),
    Core.transition({ from: InReview, tag: "DECLINED", to: Rejected }),
    Core.transition({ from: InReview, when: Review.Stopped, to: Draft }),
    Core.transition({ from: Rejected, tag: "REVISE", to: Draft }),
    Core.transition({
      from: Accepted,
      tag: "UPLOAD",
      after: "2 seconds",
      to: Uploading,
      triggers: Upload,
    }),
    Core.transition({ from: Uploading, tag: "PROGRESS", to: Uploading }),
    Core.transition({ from: Uploading, tag: "UPLOADED", to: Published }),
    Core.transition({ from: Uploading, when: Upload.Stopped, to: Rejected }),
  ],
}).implement({
  reducers: {
    SUBMIT: () => new InReview(),
    APPROVED: () => new Accepted(),
    DECLINED: ({ payload: { reason } }) => new Rejected({ reason }),
    Review: { Stopped: () => new Draft() },
    REVISE: () => new Draft(),
    UPLOAD: () => new Uploading({ percent: 0 }),
    PROGRESS: ({ payload: percent }) => new Uploading({ percent }),
    UPLOADED: ({ payload: { url } }) => new Published({ url }),
    Upload: {
      Stopped: ({ payload: { _tag } }) => new Rejected({ reason: `Upload ${_tag.toLowerCase()}` }),
    },
  },
  programs: {
    Review: review,
    Upload: ({ emit }) =>
      Effect.gen(function* () {
        for (const percent of [25, 50, 75, 100]) {
          yield* Effect.sleep("700 millis");
          yield* emit.PROGRESS(percent);
        }
        yield* emit.UPLOADED({ url: "https://example.com/document.pdf" });
      }),
  },
});
