import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";

// A document is ready once its links and its spelling have both been checked.
const found = { found: Schema.Array(Schema.String) };
class CheckLinks extends Core.Program<CheckLinks>()("CheckLinks", {
  outgoing: Core.MessageGroup.make(Core.Message.make("DEAD_LINK", { payload: Schema.String })),
}) {}
class CheckSpelling extends Core.Program<CheckSpelling>()("CheckSpelling", {
  outgoing: Core.MessageGroup.make(Core.Message.make("TYPO", { payload: Schema.String })),
}) {}

class LinksUnchecked extends Core.State<LinksUnchecked>()("LinksUnchecked", {}) {}
class CheckingLinks extends Core.State<CheckingLinks>()("CheckingLinks", found) {}
class LinksChecked extends Core.State<LinksChecked>()("LinksChecked", found) {}
class LinkCheckFailed extends Core.State<LinkCheckFailed>()("LinkCheckFailed", {}) {}
class Links extends Core.State<Links>()(
  "links",
  {},
  {
    states: [LinksUnchecked, CheckingLinks, LinksChecked, LinkCheckFailed],
    initial: LinksUnchecked,
  },
) {}
class SpellingUnchecked extends Core.State<SpellingUnchecked>()("SpellingUnchecked", {}) {}
class CheckingSpelling extends Core.State<CheckingSpelling>()("CheckingSpelling", found) {}
class SpellingChecked extends Core.State<SpellingChecked>()("SpellingChecked", found) {}
class SpellCheckFailed extends Core.State<SpellCheckFailed>()("SpellCheckFailed", {}) {}
class Spelling extends Core.State<Spelling>()(
  "spelling",
  {},
  {
    states: [SpellingUnchecked, CheckingSpelling, SpellingChecked, SpellCheckFailed],
    initial: SpellingUnchecked,
  },
) {}
class Checking extends Core.State<Checking>()("Checking", {}, { parallel: [Links, Spelling] }) {}
class Checked extends Core.State<Checked>()("Checked", {
  deadLinks: Schema.Array(Schema.String),
  typos: Schema.Array(Schema.String),
}) {}
class DocumentState extends Core.State<DocumentState>()(
  "DocumentState",
  {},
  { states: [Checking, Checked], initial: Checking },
) {}

class Document extends Core.Actor<Document>()("Document", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("BEGIN"),
    Core.Message.make("CHECK_LINKS"),
    Core.Message.make("FINISH"),
  ),
}) {}
const chart = Document.statechart({
  state: DocumentState,
  transitions: [
    Core.transition({
      from: LinksUnchecked,
      tag: "BEGIN",
      after: 0,
      to: CheckingLinks,
      triggers: CheckLinks,
    }),
    Core.transition({ from: CheckingLinks, tag: "DEAD_LINK", to: CheckingLinks }),
    Core.transition({ from: CheckingLinks, when: CheckLinks.Ended, to: LinksChecked }),
    Core.transition({ from: CheckingLinks, when: CheckLinks.Stopped, to: LinkCheckFailed }),
    Core.transition({
      from: LinkCheckFailed,
      tag: "CHECK_LINKS",
      to: CheckingLinks,
      triggers: CheckLinks,
    }),
    Core.transition({
      from: SpellingUnchecked,
      tag: "BEGIN",
      after: 0,
      to: CheckingSpelling,
      triggers: CheckSpelling,
    }),
    Core.transition({ from: CheckingSpelling, tag: "TYPO", to: CheckingSpelling }),
    Core.transition({ from: CheckingSpelling, when: CheckSpelling.Ended, to: SpellingChecked }),
    Core.transition({ from: CheckingSpelling, when: CheckSpelling.Stopped, to: SpellCheckFailed }),
    Core.transition({
      from: [LinksChecked, SpellingChecked],
      tag: "FINISH",
      after: 0,
      to: Checked,
    }),
  ],
});
const reducers = chart.reducers({
  BEGIN: ({ state }) =>
    state._tag === "LinksUnchecked"
      ? new CheckingLinks({ found: [] })
      : new CheckingSpelling({ found: [] }),
  DEAD_LINK: ({ state, payload }) => new CheckingLinks({ found: [...state.found, payload] }),
  CheckLinks: {
    Ended: ({ state: { found } }) => new LinksChecked({ found }),
    Stopped: () => new LinkCheckFailed(),
  },
  CHECK_LINKS: () => new CheckingLinks({ found: [] }),
  TYPO: ({ state, payload }) => new CheckingSpelling({ found: [...state.found, payload] }),
  CheckSpelling: {
    Ended: ({ state: { found } }) => new SpellingChecked({ found }),
    Stopped: () => new SpellCheckFailed(),
  },
  FINISH: ({ state: [links, spelling] }) =>
    new Checked({ deadLinks: links.found, typos: spelling.found }),
});
const checked = new Checked({ deadLinks: ["/gone"], typos: ["teh"] });

it.effect.each([
  { order: ["links", "spelling"] },
  { order: ["spelling", "links"] },
  { order: [] },
] as const)("goes on once both programs have ended, in the order $order", ({ order }) =>
  Effect.gen(function* () {
    const isDone = { links: yield* Deferred.make<void>(), spelling: yield* Deferred.make<void>() };
    const ended = { links: LinksChecked, spelling: SpellingChecked };
    const actor = yield* Adapter.createActor(
      chart.implement({
        reducers,
        programs: {
          CheckLinks: ({ emit }) =>
            Effect.andThen(Deferred.await(isDone.links), emit.DEAD_LINK("/gone")),
          CheckSpelling: ({ emit }) =>
            Effect.andThen(Deferred.await(isDone.spelling), emit.TYPO("teh")),
        },
      }),
    );
    // One ends, and the document waits for the other; with no order, both end together.
    const [first] = order;
    if (first) {
      yield* Deferred.succeed(isDone[first], undefined);
      yield* actor.states.pipe(Core.waitFor(ended[first]));
      assert.equal((yield* actor.state)._tag, "Checking");
    }
    yield* Deferred.succeed(isDone.links, undefined);
    yield* Deferred.succeed(isDone.spelling, undefined);
    assert.deepEqual(yield* actor.states.pipe(Core.waitFor(Checked)), checked);
  }),
);

it.effect("waits when one program fails, and goes on once it has been run again", () =>
  Effect.gen(function* () {
    let runs = 0;
    const isLinkCheckDown = yield* Deferred.make<void>();
    const actor = yield* Adapter.createActor(
      chart.implement({
        reducers,
        programs: {
          CheckLinks: ({ emit }) =>
            ++runs === 1 ? Effect.fail("offline") : emit.DEAD_LINK("/gone"),
          CheckSpelling: ({ emit }) =>
            Effect.andThen(emit.TYPO("teh"), Deferred.await(isLinkCheckDown)),
        },
      }),
    );
    yield* actor.states.pipe(Core.waitFor(LinkCheckFailed));
    yield* Deferred.succeed(isLinkCheckDown, undefined);
    yield* actor.states.pipe(Core.waitFor(SpellingChecked));
    // Nobody can go past the check by sending the message themselves.
    assert.deepEqual(
      yield* actor.send.FINISH(),
      new Core.Refused({ reason: '"Checking" has no transition for "FINISH".' }),
    );
    yield* TestClock.adjust(1000);
    assert.equal((yield* actor.state)._tag, "Checking");
    yield* actor.send.CHECK_LINKS();
    assert.deepEqual(yield* actor.states.pipe(Core.waitFor(Checked)), checked);
  }),
);

it("refuses states that can't be active together", () => {
  assert.throws(
    () =>
      Document.statechart({
        state: DocumentState,
        transitions: [
          Core.transition({ from: [LinksChecked, LinkCheckFailed], tag: "FINISH", to: Checked }),
        ],
      }),
    `"LinksChecked" and "LinkCheckFailed" can't be active together.`,
  );
});

it("has ended once the states it waits for can't all be active anymore", () => {
  const isAtEnd = (spelling: SpellingChecked | SpellCheckFailed) => {
    const links = new LinksChecked({ found: [] });
    return Core.isAtEnd(chart.definition, new Checking({ links, spelling }), []);
  };
  assert.isFalse(isAtEnd(new SpellingChecked({ found: [] })));
  assert.isTrue(isAtEnd(new SpellCheckFailed()));
});

it("goes before what one of its states does on the same message", () => {
  const { reduce } = Document.statechart({
    state: DocumentState,
    transitions: [
      Core.transition({ from: SpellingUnchecked, tag: "FINISH", to: SpellingChecked }),
      Core.transition({ from: [LinksChecked, SpellingUnchecked], tag: "FINISH", to: Checked }),
    ],
  }).implement({
    reducers: {
      FINISH: ({ state }) =>
        "length" in state
          ? new Checked({ deadLinks: state[0].found, typos: [] })
          : new SpellingChecked({ found: [] }),
    },
  });
  const links = new LinksChecked({ found: ["/gone"] });
  assert.deepEqual(
    reduce(new Checking(), "FINISH", undefined)?.next,
    new Checking({ spelling: new SpellingChecked({ found: [] }) }),
  );
  assert.deepEqual(
    reduce(new Checking({ links }), "FINISH", undefined)?.next,
    new Checked({ deadLinks: ["/gone"], typos: [] }),
  );
});

it("doesn't handle a program's stop: the other state may not be active yet", () => {
  assert.throws(
    () =>
      Document.statechart({
        state: DocumentState,
        transitions: [
          Core.transition({
            from: LinksUnchecked,
            tag: "CHECK_LINKS",
            to: CheckingLinks,
            triggers: CheckLinks,
          }),
          Core.transition({
            from: [CheckingLinks, SpellingChecked],
            when: CheckLinks.Stopped,
            to: Checked,
          }),
        ],
      }),
    '"CheckingLinks" must say what happens on "CheckLinks.Ended".',
  );
});

it("can't have a delay, because its states aren't entered together", () => {
  assert.throws(
    () =>
      Document.statechart({
        state: DocumentState,
        transitions: [
          Core.transition({
            from: [LinksChecked, SpellingChecked],
            tag: "FINISH",
            after: "1 minute",
            to: Checked,
          }),
        ],
      }),
    'Only a single state can have a delay: "FINISH" waits for several.',
  );
});
