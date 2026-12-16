import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = {
  caller: Schema.String,
  intent: Schema.Literals(["human", "support", "billing", "unknown"]),
  transcript: Schema.Array(Schema.String),
  resolution: Schema.String,
};

function call({ caller, intent, transcript, resolution }: Schema.Struct.Type<typeof fields>) {
  return { caller, intent, transcript, resolution };
}

function classify(text: string): Ringing["intent"] {
  if (/agent|human/i.test(text)) return "human";
  if (/bill|charge/i.test(text)) return "billing";
  if (/broken|reset/i.test(text)) return "support";
  return "unknown";
}
class Ringing extends Core.State<Ringing>()("ringing", fields) {}
class Greeting extends Core.State<Greeting>()("greeting", fields) {}
class Listening extends Core.State<Listening>()("listening", fields) {}
class Clarifying extends Core.State<Clarifying>()("clarifying", fields) {}
class Billing extends Core.State<Billing>()("billing", fields) {}
class Support extends Core.State<Support>()("support", fields) {}
class Transferring extends Core.State<Transferring>()("transferring", fields) {}
class Ended extends Core.State<Ended>()("ended", fields) {}

class VoiceState extends Core.State<VoiceState>()(
  "VoiceState",
  {},
  {
    states: [Ringing, Greeting, Listening, Clarifying, Billing, Support, Transferring, Ended],
    initial: Ringing,
  },
) {}

class Voice extends Core.Program<Voice>()("Voice", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("answered"),
    Core.Message.make("utterance", { payload: { text: Schema.String } }),
    Core.Message.make("hangup"),
    Core.Message.make("speechDuration"),
    Core.Message.make("holdMusic"),
  ),
  onDone: [Ended],
}) {}

const chart = Voice.statechart({
  state: VoiceState,
  transitions: [
    Core.transition({ from: Ringing, tag: "answered", to: Greeting }),
    Core.transition({ from: Greeting, tag: "speechDuration", to: Listening, after: 300 }),
    Core.transition({
      from: Listening,
      tag: "utterance",
      to: [Billing, Support, Transferring, Clarifying],
    }),
    Core.transition({ from: Clarifying, tag: "utterance", to: [Billing, Support] }),
    Core.transition({ from: Clarifying, tag: "holdMusic", to: Listening, after: 1200 }),
    Core.transition({ from: Billing, tag: "speechDuration", to: Ended, after: 300 }),
    Core.transition({ from: Support, tag: "speechDuration", to: Ended, after: 300 }),
    Core.transition({ from: Transferring, tag: "holdMusic", to: Ended, after: 1200 }),
    Core.transition({ from: Ringing, tag: "hangup", to: Ended }),
    Core.transition({ from: Greeting, tag: "hangup", to: Ended }),
    Core.transition({ from: Listening, tag: "hangup", to: Ended }),
    Core.transition({ from: Clarifying, tag: "hangup", to: Ended }),
    Core.transition({ from: Billing, tag: "hangup", to: Ended }),
    Core.transition({ from: Support, tag: "hangup", to: Ended }),
    Core.transition({ from: Transferring, tag: "hangup", to: Ended }),
  ],
});

export const initial = new Ringing({
  caller: "Jo",
  intent: "unknown",
  resolution: "incomplete",
  transcript: [],
});
export const machine = chart.implement({
  reducers: {
    answered: ({ state }) => new Greeting(call(state)),
    utterance: ({ state, payload }) => {
      const intent = classify(payload.text);
      const data = { ...call(state), intent, transcript: [...state.transcript, payload.text] };
      if (intent === "billing") return new Billing(data);
      if (state._tag === "clarifying" || intent === "support") return new Support(data);
      if (intent === "human")
        return new Transferring({ ...data, resolution: "waiting for a human" });
      return new Clarifying(data);
    },
    hangup: ({ state }) => new Ended(call(state)),
    speechDuration: ({ state }) =>
      state._tag === "greeting"
        ? new Listening(call(state))
        : new Ended({
            ...call(state),
            resolution: state._tag === "billing" ? "billing question answered" : "reset scheduled",
          }),
    holdMusic: ({ state }) =>
      state._tag === "transferring"
        ? new Ended({ ...call(state), resolution: "human agent joined" })
        : new Listening(call(state)),
  },
});
