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

class LongApprovalState extends Core.State<LongApprovalState>()(
  "LongApprovalState",
  {},
  {
    states: [Starting, Notifying, AwaitingDecision, LastChance, Recording, Settled, Expired],
    initial: Starting,
  },
) {}

class Notify extends Core.Program<Notify>()("Notify", {
  input: Notifying,
  onDone: [AwaitingDecision, LastChance],
}) {}

class RecordDecision extends Core.Program<RecordDecision>()("RecordDecision", {
  input: Recording,
  onDone: [Settled],
}) {}

const notify = Core.invoke(Notify, {
  onDone: { awaitingDecision: AwaitingDecision, lastChance: LastChance },
});

const record = Core.invoke(RecordDecision, { onDone: { settled: Settled } });

class LongApproval extends Core.Program<LongApproval>()("LongApproval", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("approve"),
    Core.Message.make("reject", { payload: { reason: Schema.String } }),
    Core.Message.make("reminder"),
    Core.Message.make("expire"),
  ),
  onDone: [Settled, Expired],
}) {}

const chart = LongApproval.statechart({
  state: LongApprovalState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Notifying, triggers: notify }),
    Core.transition({ from: AwaitingDecision, tag: "approve", to: Recording, triggers: record }),
    Core.transition({ from: AwaitingDecision, tag: "reject", to: Recording, triggers: record }),
    Core.transition({
      from: AwaitingDecision,
      tag: "reminder",
      to: Notifying,
      after: 700,
      triggers: notify,
    }),
    Core.transition({ from: LastChance, tag: "expire", to: Expired, after: 700 }),
    Core.transition({ from: LastChance, tag: "approve", to: Recording, triggers: record }),
    Core.transition({ from: LastChance, tag: "reject", to: Recording, triggers: record }),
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
      onDone: { awaitingDecision: ({ payload }) => payload, lastChance: ({ payload }) => payload },
    },
    RecordDecision: { onDone: { settled: ({ payload }) => payload } },
  },
  programs: {
    Notify: ({ input }) =>
      Effect.as(
        Effect.sleep(100),
        input.reminders === 2
          ? new LastChance({ request: input.request, reminders: input.reminders })
          : new AwaitingDecision({ request: input.request, reminders: input.reminders }),
      ),
    RecordDecision: ({ input }) =>
      Effect.as(
        Effect.sleep(100),
        new Settled({ outcome: input.decision, reminders: input.reminders }),
      ),
  },
});
