import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

class Starting extends Core.State<Starting>()("starting", { request: Schema.String }) {}
class Notifying extends Core.State<Notifying>()("notifying", {
  request: Schema.String,
  reminders: Schema.Number,
}) {}
export class AwaitingDecision extends Core.State<AwaitingDecision>()("awaitingDecision", {
  request: Schema.String,
  reminders: Schema.Number,
}) {}
export class LastChance extends Core.State<LastChance>()("lastChance", {
  request: Schema.String,
  reminders: Schema.Number,
}) {}
class Recording extends Core.State<Recording>()("recording", {
  request: Schema.String,
  reminders: Schema.Number,
  decision: Schema.String,
}) {}
export class Settled extends Core.State<Settled>()("settled", {
  outcome: Schema.String,
  reminders: Schema.Number,
}) {}
class Expired extends Core.State<Expired>()("expired", { reminders: Schema.Number }) {}
/** The notice or the decision didn't get through, so a person has to look at the request. */
class Broken extends Core.State<Broken>()("broken", {
  request: Schema.String,
  reminders: Schema.Number,
}) {}

class LongApprovalState extends Core.State<LongApprovalState>()(
  "LongApprovalState",
  {},
  {
    states: [
      Starting,
      Notifying,
      AwaitingDecision,
      LastChance,
      Recording,
      Settled,
      Expired,
      Broken,
    ],
    initial: Starting,
  },
) {}

class Notify extends Core.Program<Notify>()("Notify", { input: Notifying }) {}

class RecordDecision extends Core.Program<RecordDecision>()("RecordDecision", {
  input: Recording,
}) {}

class LongApproval extends Core.Actor<LongApproval>()("LongApproval", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("approve"),
    Core.Message.make("reject", { payload: { reason: Schema.String } }),
    Core.Message.make("reminder"),
    Core.Message.make("expire"),
  ),
}) {}

const chart = LongApproval.statechart({
  state: LongApprovalState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Notifying, triggers: Notify }),
    Core.transition({ from: Notifying, when: Notify.Ended, to: [AwaitingDecision, LastChance] }),
    Core.transition({ from: Notifying, when: Notify.Stopped, to: Broken }),
    Core.transition({
      from: AwaitingDecision,
      tag: "approve",
      to: Recording,
      triggers: RecordDecision,
    }),
    Core.transition({
      from: AwaitingDecision,
      tag: "reject",
      to: Recording,
      triggers: RecordDecision,
    }),
    Core.transition({
      from: AwaitingDecision,
      tag: "reminder",
      to: Notifying,
      after: 700,
      triggers: Notify,
    }),
    Core.transition({ from: LastChance, tag: "expire", to: Expired, after: 700 }),
    Core.transition({ from: LastChance, tag: "approve", to: Recording, triggers: RecordDecision }),
    Core.transition({ from: LastChance, tag: "reject", to: Recording, triggers: RecordDecision }),
    Core.transition({ from: Recording, when: RecordDecision.Ended, to: Settled }),
    Core.transition({ from: Recording, when: RecordDecision.Stopped, to: Broken }),
  ],
});

export const initial = new Starting({ request: "access" });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Notifying({ request: state.request, reminders: 0 }),
    approve: ({ state }) =>
      new Recording({ request: state.request, reminders: state.reminders, decision: "approved" }),
    reject: ({ state, payload }) =>
      new Recording({
        request: state.request,
        reminders: state.reminders,
        decision: "rejected: " + payload.reason,
      }),
    reminder: ({ state }) =>
      new Notifying({ request: state.request, reminders: state.reminders + 1 }),
    expire: ({ state }) => new Expired({ reminders: state.reminders }),
    Notify: {
      Ended: ({ state: { request, reminders } }) =>
        reminders === 2
          ? new LastChance({ request, reminders })
          : new AwaitingDecision({ request, reminders }),
      Stopped: ({ state }) => new Broken({ request: state.request, reminders: state.reminders }),
    },
    RecordDecision: {
      Ended: ({ state }) => new Settled({ outcome: state.decision, reminders: state.reminders }),
      Stopped: ({ state }) => new Broken({ request: state.request, reminders: state.reminders }),
    },
  },
  programs: {
    Notify: () => Effect.sleep(100),
    RecordDecision: () => Effect.sleep(100),
  },
});
