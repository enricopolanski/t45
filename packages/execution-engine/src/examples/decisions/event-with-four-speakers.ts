import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

// An evening needs a room and four speakers, one for each topic. Every topic has a list of names to
// ring, best first. Six weeks before the evening, speakers and room must be there.

/** The names left for a topic. The first one is being rung, or has said yes. */
const names = Schema.Array(Schema.String);
const lists = { open: Schema.Array(names), filled: Schema.Array(names) };
const held = { topics: Schema.Struct({ ...lists, calls: Schema.Number }) };
export class GoingDownTheNames extends Core.State<GoingDownTheNames>()("GoingDownTheNames", held) {}
export class RingingSpeaker extends Core.State<RingingSpeaker>()("RingingSpeaker", held) {}
export class WaitingADay extends Core.State<WaitingADay>()("WaitingADay", held) {}
export class ManagingDirectorGivesNewNames extends Core.State<ManagingDirectorGivesNewNames>()(
  "ManagingDirectorGivesNewNames",
  held,
) {}
export class SpeakersDone extends Core.State<SpeakersDone>()("Done", held) {}
const search = [RingingSpeaker, WaitingADay, ManagingDirectorGivesNewNames] as const;
class Speakers extends Core.State<Speakers>()(
  "Speakers",
  {},
  { states: [GoingDownTheNames, ...search, SpeakersDone], initial: GoingDownTheNames },
) {}
export class FindingRoom extends Core.State<FindingRoom>()("FindingRoom", {}) {}
export class RoomDone extends Core.State<RoomDone>()("Done", {}) {}
class Room extends Core.State<Room>()(
  "Room",
  {},
  { states: [FindingRoom, RoomDone], initial: FindingRoom },
) {}

const evening = { daysUntilEvening: Schema.Number };
export class ChoosingTopics extends Core.State<ChoosingTopics>()("ChoosingTopics", {}) {}
export class Preparing extends Core.State<Preparing>()("Preparing", evening, {
  parallel: [Speakers, Room],
}) {}
export class InvitationsOut extends Core.State<InvitationsOut>()("InvitationsOut", held) {}
export class ManagingDirectorGivesTheTalk extends Core.State<ManagingDirectorGivesTheTalk>()(
  "ManagingDirectorGivesTheTalk",
  {},
) {}
export class EveningHeld extends Core.State<EveningHeld>()("EveningHeld", {}) {}
export class TellingEveryoneWhoSaidYes extends Core.State<TellingEveryoneWhoSaidYes>()(
  "TellingEveryoneWhoSaidYes",
  held,
) {}
export class CalledOff extends Core.State<CalledOff>()("CalledOff", {}) {}
const ahead = [InvitationsOut, ManagingDirectorGivesTheTalk, EveningHeld] as const;
class EventState extends Core.State<EventState>()(
  "EventState",
  {},
  {
    states: [ChoosingTopics, Preparing, ...ahead, TellingEveryoneWhoSaidYes, CalledOff],
    initial: ChoosingTopics,
  },
) {}

class WaitUntilSixWeeksBefore extends Core.Program<WaitUntilSixWeeksBefore>()(
  "WaitUntilSixWeeksBefore",
  { input: Preparing, outgoing: Core.MessageGroup.make(Core.Message.make("SIX_WEEKS_LEFT")) },
) {}
export class Event extends Core.Actor<Event>()("Event", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("TOPICS_CHOSEN", { payload: { ...evening, names: lists.open } }),
    Core.Message.make("LOOKED"),
    Core.Message.make("SAID_YES"),
    Core.Message.make("SAID_NO"),
    Core.Message.make("NOT_REACHED"),
    Core.Message.make("DAY_IS_OVER"),
    Core.Message.make("NEW_NAMES", { payload: { names } }),
    Core.Message.make("ROOM_CONFIRMED"),
    Core.Message.make("BOTH_DONE"),
    Core.Message.make("SPEAKER_CHANGED_THEIR_MIND", {
      payload: { speaker: Schema.String, ...evening },
    }),
    Core.Message.make("EVENING_IS_OVER"),
    Core.Message.make("EVERYONE_TOLD"),
  ),
}) {}

const prepare = { to: Preparing, triggers: WaitUntilSixWeeksBefore } as const;
const tag = "SPEAKER_CHANGED_THEIR_MIND";
const chart = Event.statechart({
  state: EventState,
  transitions: [
    Core.transition({ from: ChoosingTopics, tag: "TOPICS_CHOSEN", ...prepare }),
    Core.transition({
      from: GoingDownTheNames,
      tag: "LOOKED",
      after: 0,
      to: [SpeakersDone, RingingSpeaker, ManagingDirectorGivesNewNames],
      description: {
        Done: { "Does every topic have a speaker?": "yes" },
        RingingSpeaker: {
          "Does every topic have a speaker?": "no",
          "Is there a name left for the next topic?": "yes",
        },
        ManagingDirectorGivesNewNames: {
          "Does every topic have a speaker?": "no",
          "Is there a name left for the next topic?": "no",
        },
      },
    }),
    Core.transition({ from: RingingSpeaker, tag: "SAID_YES", to: GoingDownTheNames }),
    Core.transition({ from: RingingSpeaker, tag: "SAID_NO", to: GoingDownTheNames }),
    Core.transition({
      from: RingingSpeaker,
      tag: "NOT_REACHED",
      to: [WaitingADay, GoingDownTheNames],
      description: {
        WaitingADay: { "Which call was this?": "the first or second" },
        GoingDownTheNames: { "Which call was this?": "the third" },
      },
    }),
    Core.transition({ from: WaitingADay, tag: "DAY_IS_OVER", after: "1 day", to: RingingSpeaker }),
    Core.transition({
      from: ManagingDirectorGivesNewNames,
      tag: "NEW_NAMES",
      to: GoingDownTheNames,
    }),
    Core.transition({ from: FindingRoom, tag: "ROOM_CONFIRMED", to: RoomDone }),
    Core.transition({
      from: [SpeakersDone, RoomDone],
      tag: "BOTH_DONE",
      after: 0,
      to: InvitationsOut,
    }),
    Core.transition({ from: Preparing, tag: "SIX_WEEKS_LEFT", to: TellingEveryoneWhoSaidYes }),
    Core.transition({ from: Preparing, when: WaitUntilSixWeeksBefore.Stopped, to: Preparing }),
    // Their topic is open again. While I'm busy with another one, it comes last.
    ...search.map((from) => Core.transition({ from, tag, to: from })),
    Core.transition({ from: SpeakersDone, tag, to: GoingDownTheNames }),
    Core.transition({
      from: InvitationsOut,
      tag,
      ...prepare,
      description: { Preparing: { "How long is it until the evening?": "more than two weeks" } },
    }),
    Core.transition({
      from: InvitationsOut,
      tag,
      to: ManagingDirectorGivesTheTalk,
      description: {
        ManagingDirectorGivesTheTalk: { "How long is it until the evening?": "two weeks or less" },
      },
    }),
    Core.transition({ from: InvitationsOut, tag: "EVENING_IS_OVER", to: EveningHeld }),
    Core.transition({ from: TellingEveryoneWhoSaidYes, tag: "EVERYONE_TOLD", to: CalledOff }),
  ],
});

type Held = { readonly state: Pick<RingingSpeaker, "topics"> };
const ring = ({ state: { topics } }: Held) =>
  new RingingSpeaker({ topics: { ...topics, calls: topics.calls + 1 } });
/** Goes on with these names for the topic at the front. */
const goOn = ({ topics }: Held["state"], names: readonly string[]) =>
  new GoingDownTheNames({
    topics: { ...topics, open: [names, ...topics.open.slice(1)], calls: 0 },
  });
const nextName = ({ state }: Held) => goOn(state, state.topics.open[0]?.slice(1) ?? []);
const reopen = ({ state: { topics }, payload }: Held & { payload: { speaker: string } }) => {
  const isTheirs = ([name]: readonly string[]) => name === payload.speaker;
  const left = topics.filled.filter(isTheirs).map((names) => names.slice(1));
  const filled = topics.filled.filter((names) => !isTheirs(names));
  return { topics: { ...topics, open: [...topics.open, ...left], filled } };
};
export const initial = new ChoosingTopics();
export const machine = chart.implement({
  reducers: {
    TOPICS_CHOSEN: ({ payload: { daysUntilEvening, names: open } }) =>
      new Preparing({
        daysUntilEvening,
        Speakers: new GoingDownTheNames({ topics: { open, filled: [], calls: 0 } }),
      }),
    LOOKED: ({ state }) => {
      const { topics } = state;
      if (topics.filled.length === 4) return new SpeakersDone({ topics });
      return topics.open[0]?.length
        ? ring({ state })
        : new ManagingDirectorGivesNewNames({ topics });
    },
    SAID_YES: ({ state: { topics } }) => {
      const [yes = [], ...open] = topics.open;
      return new GoingDownTheNames({ topics: { open, filled: [...topics.filled, yes], calls: 0 } });
    },
    SAID_NO: nextName,
    NOT_REACHED: ({ state }) =>
      state.topics.calls < 3 ? new WaitingADay({ topics: state.topics }) : nextName({ state }),
    DAY_IS_OVER: ring,
    NEW_NAMES: ({ state, payload: { names } }) => goOn(state, names),
    ROOM_CONFIRMED: () => new RoomDone(),
    BOTH_DONE: ({ state: [{ topics }] }) => new InvitationsOut({ topics }),
    SIX_WEEKS_LEFT: ({ state }) =>
      new TellingEveryoneWhoSaidYes({ topics: (state.Speakers as SpeakersDone).topics }),
    WaitUntilSixWeeksBefore: { Stopped: ({ state }) => state },
    SPEAKER_CHANGED_THEIR_MIND: (change) => {
      switch (change.state._tag) {
        case "RingingSpeaker":
          return new RingingSpeaker(reopen(change));
        case "WaitingADay":
          return new WaitingADay(reopen(change));
        case "ManagingDirectorGivesNewNames":
          return new ManagingDirectorGivesNewNames(reopen(change));
        case "Done":
          return new GoingDownTheNames(reopen(change));
        case "InvitationsOut":
          return change.payload.daysUntilEvening > 14
            ? new Preparing({
                daysUntilEvening: change.payload.daysUntilEvening,
                Speakers: new GoingDownTheNames(reopen(change)),
                // The room stays booked.
                Room: new RoomDone(),
              })
            : new ManagingDirectorGivesTheTalk();
      }
    },
    EVENING_IS_OVER: () => new EveningHeld(),
    EVERYONE_TOLD: () => new CalledOff(),
  },
  programs: {
    // In the last six weeks it has nothing to say.
    WaitUntilSixWeeksBefore: ({ input: { daysUntilEvening }, emit }) =>
      daysUntilEvening < 42
        ? Effect.void
        : Effect.andThen(Effect.sleep(`${daysUntilEvening - 42} days`), emit.SIX_WEEKS_LEFT()),
  },
});
