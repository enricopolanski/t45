import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../../src/adapter.ts";
import * as Feed from "../../src/examples/xstate-examples/feed.ts";
import * as Fetch from "../../src/examples/xstate-examples/fetch.ts";
import * as FileUpload from "../../src/examples/xstate-examples/file-upload.ts";
import * as Friend from "../../src/examples/xstate-examples/friend.ts";
import * as Matching from "../../src/examples/xstate-examples/matching.ts";
import * as Review from "../../src/examples/xstate-examples/review.ts";
import * as ReviewAudit from "../../src/examples/xstate-examples/review-audit.ts";
import * as ReviewDeadline from "../../src/examples/xstate-examples/review-deadline.ts";
import * as ReviewStatus from "../../src/examples/xstate-examples/review-status.ts";
import * as StateSchemas from "../../src/examples/xstate-examples/state-schemas.ts";
import * as Upload from "../../src/examples/xstate-examples/upload.ts";

it.effect("review-deadline expires at thirty seconds", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(ReviewDeadline.machine, {
      initial: ReviewDeadline.initial,
    });
    yield* TestClock.adjust(29999);
    assert.deepInclude(yield* actor.getState(), { _tag: "pending" });
    yield* TestClock.adjust(1);
    assert.deepInclude(yield* actor.getState(), { _tag: "expired" });
  }),
);

it.effect("review-deadline accepts approval before expiry", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(ReviewDeadline.machine, {
      initial: ReviewDeadline.initial,
    });
    yield* actor.send.APPROVE();
    assert.deepInclude(yield* actor.getState(), { _tag: "approved" });
  }),
);

it.effect("fetch retries a failed greeting automatically", () =>
  Effect.gen(function* () {
    let calls = 0;
    const actor = yield* Adapter.createActor(Fetch.machine, { initial: Fetch.initial }).pipe(
      Effect.provideService(Fetch.Greetings, {
        get: (name) =>
          ++calls === 1 ? Effect.fail("offline") : Effect.succeed("Hello, " + name + "!"),
      }),
    );
    yield* actor.send.FETCH();
    yield* actor.waitFor(Fetch.Failure);
    yield* TestClock.adjust(1000);
    yield* actor.waitFor(Fetch.Success);
    assert.deepInclude(yield* actor.getState(), {
      _tag: "success",
      data: { greeting: "Hello, World!" },
    });
  }),
);

it.effect("upload cancels after a partial upload", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Upload.machine, { initial: Upload.initial });
    yield* actor.send.start();
    yield* TestClock.adjust(100);
    yield* actor.send.cancel();
    assert.deepInclude(yield* actor.getState(), { _tag: "cancelled", sent: 512 });
  }),
);

it.effect("upload completes at the byte limit", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Upload.machine, { initial: Upload.initial });
    yield* actor.send.start();
    yield* TestClock.adjust(200);
    assert.deepInclude(yield* actor.getState(), { _tag: "complete", sent: 1024 });
  }),
);

it.effect("state-schemas publishes once the upload is stored", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(StateSchemas.machine, {
      initial: StateSchemas.initial,
    });
    yield* actor.send.submit({ draft: "text", reviewer: "Sam" });
    yield* actor.send.approve();
    assert.deepInclude(yield* actor.getState(), { _tag: "uploading" });
    yield* TestClock.adjust(10);
    assert.deepInclude(yield* actor.getState(), {
      _tag: "published",
      publication: { url: "https://example.test/doc_42", publishedAt: 0 },
    });
  }),
);

it.effect("feed retries the same page and appends once", () =>
  Effect.gen(function* () {
    let failed = false;
    const actor = yield* Adapter.createActor(Feed.machine, { initial: Feed.initial }).pipe(
      Effect.provideService(Feed.Pages, {
        load: (page) => {
          if (page === 2 && !failed) {
            failed = true;
            return Effect.fail("offline");
          }
          return Effect.succeed({
            items: [{ id: String(page), title: "Page " + page }],
            hasMore: page < 2,
          });
        },
      }),
    );
    yield* actor.send.LOAD_MORE();
    yield* actor.waitFor(Feed.Idle);
    yield* actor.send.LOAD_MORE();
    yield* actor.waitFor(Feed.ErrorPage);
    yield* actor.send.RETRY();
    yield* actor.waitFor(Feed.End);
    assert.deepInclude(yield* actor.getState(), {
      _tag: "end",
      page: 3,
      items: [
        { id: "1", title: "Page 1" },
        { id: "2", title: "Page 2" },
      ],
    });
  }),
);

it.effect("file-upload restarts after transport failure", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(FileUpload.machine, { initial: FileUpload.initial });
    yield* TestClock.adjust(1000);
    assert.deepInclude(yield* actor.getState(), { _tag: "failed", progress: 40 });
    yield* actor.send.RETRY();
    yield* TestClock.adjust(2000);
    assert.deepInclude(yield* actor.getState(), { _tag: "done", progress: 100, willFail: false });
  }),
);

it.effect("friend cancels an in-flight save and accepts the next edit", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Friend.machine, { initial: Friend.initial });
    yield* actor.send.EDIT();
    yield* actor.send.SET_NAME({ value: "Sam" });
    yield* actor.send.SAVE();
    yield* actor.send.CANCEL();
    assert.deepInclude(yield* actor.getState(), { _tag: "reading", name: "Ada" });
    yield* actor.send.EDIT();
    yield* actor.send.SET_NAME({ value: "Jo" });
    yield* actor.send.SAVE();
    yield* TestClock.adjust(1000);
    yield* actor.waitFor(Friend.Reading);
    assert.deepInclude(yield* actor.getState(), { _tag: "reading", name: "Jo", prevName: "Jo" });
  }),
);

it.effect("review-audit goes on once the reviewer has been recorded", () =>
  Effect.gen(function* () {
    const receipt = yield* Deferred.make<string>();
    const actor = yield* Adapter.createActor(ReviewAudit.machine, {
      initial: ReviewAudit.initial,
    }).pipe(
      Effect.provideService(ReviewAudit.AuditLog, {
        record: (name) => Effect.asVoid(Deferred.succeed(receipt, name)),
      }),
    );
    yield* actor.send.APPROVE({ reviewer: "Jo" });
    assert.deepEqual(
      yield* actor.waitFor(ReviewAudit.Recorded),
      new ReviewAudit.Recorded({ reviewer: "Jo" }),
    );
    assert.equal(yield* Deferred.await(receipt), "Jo");
  }),
);

it.effect("matching preserves the approved state refinement", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Matching.machine, { initial: Matching.initial });
    yield* actor.send.APPROVE();
    assert.deepInclude(yield* actor.getState(), { _tag: "approved", reviewer: "Ada" });
  }),
);

it.effect("review finishes with approval output", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(Review.machine, { initial: Review.initial });
    yield* actor.send.APPROVE();
    assert.deepInclude(yield* actor.getState(), { _tag: "approved", approved: true });
  }),
);

it.effect("review-status leaves the approved state active", () =>
  Effect.gen(function* () {
    const actor = yield* Adapter.createActor(ReviewStatus.machine, {
      initial: ReviewStatus.initial,
    });
    yield* actor.send.APPROVE();
    yield* actor.send.APPROVE();
    assert.deepInclude(yield* actor.getState(), { _tag: "approved" });
  }),
);
