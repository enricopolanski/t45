import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import {
  Browser,
  documentWithAgent,
  documentWithCode,
  NotReviewed,
  Reviewed,
  SearchingSite,
} from "../src/examples/link-check.ts";
import { makeMemoryStorage } from "../src/memory.ts";
import { only, startServer } from "./host.testkit.ts";

const url = "/pricing";
const review = { actor: "document", id: "review", version: "A", tag: "REVIEW", payload: { url } };

/** A document whose link check has its agent ready, and is on its first step. */
const startReview = Effect.gen(function* () {
  const storage = makeMemoryStorage();
  const server = yield* startServer({ storage, resolve: only(documentWithAgent, "A") });
  const { host, work, say } = server;
  yield* host.start({ id: "document", chart: "Document", version: "A" });
  yield* host.send(review);
  const agent = work[0]!.run;
  yield* say(agent, "READY");
  const instruction = () => work.flatMap((one) => (one.type === "send" ? [one] : [])).at(-1)!;
  const [check] = (yield* host.saved("document"))!.runs;
  const step = Effect.map(host.state(check!.id), (state) => (state as { step?: unknown }).step);
  return { ...server, storage, agent, check: check!.id, instruction, step };
});

const answers = [
  { page: url, hasPage: true, found: null },
  { page: "/plans", hasPage: false, found: "/plans" },
  { page: null, hasPage: false, found: null },
];
it.effect.each(answers)(
  "a document gets the same answer from code and from a chart with an agent: $page",
  ({ page, hasPage, found }) =>
    Effect.forEach([documentWithCode, documentWithAgent], (document) =>
      Effect.gen(function* () {
        const actor = yield* Adapter.createActor(document);
        yield* actor.send.REVIEW({ url });
        assert.deepEqual(
          yield* actor.states.pipe(Core.waitFor(Reviewed, NotReviewed)),
          new Reviewed({ url, page }),
        );
      }),
    ).pipe(
      Effect.provideService(Browser, {
        hasPage: () => Effect.succeed(hasPage),
        findPage: () => Effect.succeed(found),
      }),
    ),
);

it.effect("either way, the document hears why the check failed", () =>
  Effect.forEach([documentWithCode, documentWithAgent], (document) =>
    Effect.gen(function* () {
      const actor = yield* Adapter.createActor(document);
      yield* actor.send.REVIEW({ url });
      assert.deepEqual(
        yield* actor.states.pipe(Core.waitFor(Reviewed, NotReviewed)),
        new NotReviewed({ why: "offline" }),
      );
    }),
  ).pipe(
    Effect.provideService(Browser, {
      hasPage: () => Effect.fail("offline"),
      findPage: () => Effect.fail("offline"),
    }),
  ),
);

it.effect(
  "the agent starts and stops with its actor, and stays open between two instructions",
  () =>
    Effect.gen(function* () {
      const { host, work, say, agent, check, instruction } = yield* startReview;
      const steps = yield* host.states(check).pipe(
        Stream.map((state) => (state as { step?: { _tag: string } }).step?._tag),
        Stream.takeUntil((step) => step === undefined),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* say(agent, "PAGE_GONE", null, { after: instruction().id });
      yield* say(agent, "SEARCHED", { page: "/plans" }, { after: instruction().id });

      assert.deepEqual(yield* host.state("document"), new Reviewed({ url, page: "/plans" }));
      assert.deepEqual(
        work.map((one) => [one.type, one.run, "tag" in one ? one.tag : undefined]),
        [
          ["start", agent, undefined],
          ["send", agent, "OPEN_PAGE"],
          ["send", agent, "SEARCH_SITE"],
          ["stop", agent, undefined],
        ],
      );
      // People see the step it's on.
      assert.deepEqual(yield* Fiber.join(steps), ["OpeningPage", "SearchingSite", undefined]);
    }),
);

it.effect("stopping the check stops its agent", () =>
  Effect.gen(function* () {
    const { host, work, agent } = yield* startReview;
    yield* host.send({ ...review, id: "cancel", tag: "CANCEL", payload: null });
    assert.deepEqual(work.at(-1), { type: "stop", run: agent });
  }),
);

it.effect("an answer to an instruction already left is refused", () =>
  Effect.gen(function* () {
    const { host, say, agent, check, instruction, step } = yield* startReview;
    const first = instruction().id;
    yield* say(agent, "PAGE_GONE", null, { after: first });
    assert.deepEqual(yield* step, new SearchingSite({ url }));

    // The search has a transition for it, but this isn't the answer to the search.
    assert.deepEqual(
      yield* say(agent, "SEARCHED", { page: "/wrong" }, { after: first }),
      new Core.Refused({ reason: `The run "${first}" isn't active.` }),
    );
    assert.deepEqual(yield* step, new SearchingSite({ url }));
    assert.equal(
      (yield* say(agent, "SEARCHED", { page: "/plans" }, { after: instruction().id }))._tag,
      "Accepted",
    );
    const senders = (yield* host.history(check)).map(({ tag, sender }) => [tag, sender]);
    assert.deepInclude(senders, ["READY", agent]);
    assert.deepInclude(senders, ["PAGE_GONE", first]);
  }),
);

it.effect("when the agent stops, the chart hears it of the agent, not of a second program", () =>
  Effect.gen(function* () {
    const { host, stop, agent } = yield* startReview;
    yield* stop(agent, "Agent.Lost");
    assert.deepEqual(yield* host.state("document"), new NotReviewed({ why: "Lost" }));
  }),
);

it.effect("after a restart the agent is lost, and its instruction with it", () =>
  Effect.gen(function* () {
    const { storage, agent, check } = yield* startReview;
    const { host, work } = yield* startServer({ storage, resolve: only(documentWithAgent, "A") });
    yield* host.resume("A");
    assert.deepEqual(work, [{ type: "stop", run: agent }]);
    assert.deepEqual(yield* host.state("document"), new NotReviewed({ why: "Lost" }));
    const heard = (yield* host.history(check)).filter(({ tag }) => tag.endsWith(".Lost"));
    assert.deepEqual(
      heard.map(({ tag, refusal }) => [tag, refusal]),
      [["Agent.Lost", null]],
    );
  }),
);
