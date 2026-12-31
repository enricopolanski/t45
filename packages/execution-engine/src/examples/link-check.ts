import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../core.ts";

const address = { url: Schema.String };
/** Where the page is now, or null if it's nowhere on its site. */
const answer = { page: Schema.NullOr(Schema.String) };

/** What a document sees of a link check. It can't tell the two implementations below apart. */
class CheckLink extends Core.Program<CheckLink>()("CheckLink", {
  input: Schema.Struct(address),
  outgoing: Core.MessageGroup.make(Core.Message.make("LINK_CHECKED", { payload: answer })),
}) {}

export class Browser extends Core.Capability<Browser>()(
  "@t45/execution-engine/examples/link-check/Browser",
  {
    needs: ["browser"],
    tools: {
      hasPage: { input: Schema.String, output: Schema.Boolean, error: Schema.String },
      /** Searches the page's site for it. */
      findPage: {
        input: Schema.String,
        output: Schema.NullOr(Schema.String),
        error: Schema.String,
      },
    },
  },
) {}

/** Code: it does both steps itself, and nobody sees which one it's on. */
export const checkByCode = CheckLink.implement({
  capabilities: [Browser],
  run: ({ input: { url }, emit }) =>
    Effect.gen(function* () {
      const browser = yield* Browser;
      const page = (yield* browser.hasPage(url)) ? url : yield* browser.findPage(url);
      yield* emit.LINK_CHECKED({ page });
    }),
});

const PAGE_OPENED = Core.Message.make("PAGE_OPENED");
const PAGE_GONE = Core.Message.make("PAGE_GONE");
const SEARCHED = Core.Message.make("SEARCHED", { payload: answer });

/** Keeps its browser open, and does what it's told, one instruction at a time. */
class Agent extends Core.Program<Agent>()("Agent", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("OPEN_PAGE", { payload: address }),
    Core.Message.make("SEARCH_SITE", { payload: address }),
  ),
  outgoing: Core.MessageGroup.make(Core.Message.make("READY"), PAGE_OPENED, PAGE_GONE, SEARCHED),
}) {}
export const agent = Agent.implement({
  capabilities: [Browser],
  run: ({ receive, emit }) =>
    Effect.gen(function* () {
      const browser = yield* Browser;
      yield* emit.READY();
      while (true) {
        const { tag, payload } = yield* receive;
        if (tag === "SEARCH_SITE")
          yield* emit.SEARCHED({ page: yield* browser.findPage(payload.url) });
        else if (yield* browser.hasPage(payload.url)) yield* emit.PAGE_OPENED();
        else yield* emit.PAGE_GONE();
      }
    }),
});

class OpenPage extends Core.Program<OpenPage>()("OpenPage", {
  input: Schema.Struct(address),
  outgoing: Core.MessageGroup.make(PAGE_OPENED, PAGE_GONE),
}) {}
class SearchSite extends Core.Program<SearchSite>()("SearchSite", {
  input: Schema.Struct(address),
  outgoing: Core.MessageGroup.make(SEARCHED),
}) {}

class Unchecked extends Core.State<Unchecked>()("Unchecked", {}) {}
class StartingAgent extends Core.State<StartingAgent>()("StartingAgent", address) {}
class OpeningPage extends Core.State<OpeningPage>()("OpeningPage", address) {}
export class SearchingSite extends Core.State<SearchingSite>()("SearchingSite", address) {}
class Step extends Core.State<Step>()("step", address, {
  states: [StartingAgent, OpeningPage, SearchingSite],
  initial: StartingAgent,
}) {}
/** The agent belongs to this state, so it stays open while the steps inside it change. */
class WithAgent extends Core.State<WithAgent>()("WithAgent", {}, { parallel: [Step] }) {}
class Checked extends Core.State<Checked>()("Checked", answer) {}
class LinkState extends Core.State<LinkState>()(
  "LinkState",
  {},
  { states: [Unchecked, WithAgent, Checked, Core.Failed], initial: Unchecked },
) {}

const giveUp = ({ payload }: { readonly payload: { readonly _tag: string; error?: string } }) =>
  new Core.Failed({ error: payload.error ?? payload._tag });

/** A chart: it tells the agent what to do next, so people can see which step it's on. */
const checkWithAgent = CheckLink.statechart({
  state: LinkState,
  start: "CHECK",
  transitions: [
    Core.transition({ from: Unchecked, tag: "CHECK", to: WithAgent, triggers: Agent }),
    Core.transition({ from: StartingAgent, tag: "READY", to: OpeningPage, triggers: OpenPage }),
    Core.transition({ from: OpeningPage, tag: "PAGE_OPENED", to: Checked }),
    Core.transition({
      from: OpeningPage,
      tag: "PAGE_GONE",
      to: SearchingSite,
      triggers: SearchSite,
    }),
    Core.transition({ from: SearchingSite, tag: "SEARCHED", to: Checked }),
    Core.transition({ from: OpeningPage, when: OpenPage.Stopped, to: Core.Failed }),
    Core.transition({ from: SearchingSite, when: SearchSite.Stopped, to: Core.Failed }),
    Core.transition({ from: WithAgent, when: Agent.Stopped, to: Core.Failed }),
  ],
}).implement({
  reducers: {
    CHECK: ({ payload }) => new WithAgent({ step: new StartingAgent(payload) }),
    READY: ({ state: { url } }) => new OpeningPage({ url }),
    PAGE_OPENED: ({ state: { url } }) => new Checked({ page: url }),
    PAGE_GONE: ({ state: { url } }) => new SearchingSite({ url }),
    SEARCHED: ({ payload }) => new Checked(payload),
    OpenPage: { Stopped: giveUp },
    SearchSite: { Stopped: giveUp },
    Agent: { Stopped: giveUp },
  },
  emit: (state) =>
    state._tag === "Checked" ? { tag: "LINK_CHECKED", payload: { page: state.page } } : undefined,
  programs: {
    Agent: agent,
    OpenPage: Core.instruct(Agent, "OPEN_PAGE"),
    SearchSite: Core.instruct(Agent, "SEARCH_SITE"),
  },
});

class Draft extends Core.State<Draft>()("Draft", {}) {}
class Checking extends Core.State<Checking>()("Checking", address) {}
export class Reviewed extends Core.State<Reviewed>()("Reviewed", { ...address, ...answer }) {}
export class NotReviewed extends Core.State<NotReviewed>()("NotReviewed", {
  why: Schema.String,
}) {}
class DocumentState extends Core.State<DocumentState>()(
  "DocumentState",
  {},
  { states: [Draft, Checking, Reviewed, NotReviewed], initial: Draft },
) {}
class Document extends Core.Actor<Document>()("Document", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("REVIEW", { payload: address }),
    Core.Message.make("CANCEL"),
  ),
}) {}

const document = Document.statechart({
  state: DocumentState,
  transitions: [
    Core.transition({ from: Draft, tag: "REVIEW", to: Checking, triggers: CheckLink }),
    Core.transition({ from: Checking, tag: "LINK_CHECKED", to: Reviewed }),
    Core.transition({ from: Checking, tag: "CANCEL", to: Draft }),
    Core.transition({ from: Checking, when: CheckLink.Stopped, to: NotReviewed }),
  ],
});
const reducers = document.reducers({
  REVIEW: ({ payload }) => new Checking(payload),
  LINK_CHECKED: ({ state: { url }, payload: { page } }) => new Reviewed({ url, page }),
  CANCEL: () => new Draft(),
  CheckLink: {
    Stopped: ({ payload }) =>
      new NotReviewed({ why: payload._tag === "Failed" ? payload.error : payload._tag }),
  },
});

export const documentWithCode = document.implement({
  reducers,
  programs: { CheckLink: checkByCode },
});
export const documentWithAgent = document.implement({
  reducers,
  programs: { CheckLink: checkWithAgent },
});
