import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = {
  transcript: Schema.Array(
    Schema.Struct({ role: Schema.Literals(["user", "assistant"]), text: Schema.String }),
  ),
};
class Idle extends Core.State<Idle>()("idle", fields) {}
class Listening extends Core.State<Listening>()("listening", fields) {}
class Thinking extends Core.State<Thinking>()("thinking", fields) {}
class Responding extends Core.State<Responding>()("responding", {
  ...fields,
  pendingReply: Schema.String,
}) {}
class SessionEnded extends Core.State<SessionEnded>()("sessionEnded", fields) {}

class ConversationState extends Core.State<ConversationState>()(
  "ConversationState",
  {},
  { states: [Idle, Listening, Thinking, Responding, SessionEnded], initial: Idle },
) {}

class Turn extends Core.Program<Turn>()("Turn", {}) {}

class Think extends Core.Program<Think>()("Think", {
  input: Thinking,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("reply", { payload: { text: Schema.String } }),
  ),
}) {}

class Respond extends Core.Program<Respond>()("Respond", { input: Responding }) {}

class Conversation extends Core.Actor<Conversation>()("Conversation", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("userMessage", { payload: { text: Schema.String } }),
    Core.Message.make("inactivity"),
  ),
}) {}

const chart = Conversation.statechart({
  state: ConversationState,
  transitions: [
    Core.transition({ from: Idle, tag: "userMessage", to: Listening, triggers: Turn }),
    Core.transition({ from: Listening, tag: "userMessage", to: Listening, triggers: Turn }),
    Core.transition({ from: Thinking, tag: "userMessage", to: Listening, triggers: Turn }),
    Core.transition({ from: Responding, tag: "userMessage", to: Listening, triggers: Turn }),
    Core.transition({ from: Idle, tag: "inactivity", to: SessionEnded, after: 1200 }),
    Core.transition({ from: Listening, when: Turn.Ended, to: Thinking, triggers: Think }),
    Core.transition({ from: Listening, when: Turn.Stopped, to: Idle }),
    Core.transition({ from: Thinking, tag: "reply", to: Responding, triggers: Respond }),
    Core.transition({ from: Thinking, when: Think.Stopped, to: Idle }),
    Core.transition({ from: Responding, when: Respond.Ended, to: Idle }),
    Core.transition({ from: Responding, when: Respond.Stopped, to: Idle }),
  ],
});

export const initial = new Idle({ transcript: [] });
export const machine = chart.implement({
  reducers: {
    userMessage: ({ state, payload }) => {
      const transcript = [...state.transcript];
      if (state._tag === "responding")
        transcript.push({ role: "assistant", text: "(interrupted)" });
      transcript.push({ role: "user", text: payload.text });
      return new Listening({ transcript });
    },
    inactivity: ({ state }) => new SessionEnded({ transcript: state.transcript }),
    Turn: {
      Ended: ({ state }) => new Thinking({ transcript: state.transcript }),
      Stopped: ({ state }) => new Idle({ transcript: state.transcript }),
    },
    reply: ({ state, payload }) =>
      new Responding({ transcript: state.transcript, pendingReply: payload.text }),
    Think: { Stopped: ({ state }) => new Idle({ transcript: state.transcript }) },
    Respond: {
      Ended: ({ state }) =>
        new Idle({
          transcript: [...state.transcript, { role: "assistant", text: state.pendingReply }],
        }),
      Stopped: ({ state }) => new Idle({ transcript: state.transcript }),
    },
  },
  programs: {
    Turn: () => Effect.sleep(200),
    Think: ({ input, emit }) =>
      Effect.andThen(
        Effect.sleep(300),
        emit.reply({
          text: 'Here is what I know about "' + (input.transcript.at(-1)?.text ?? "") + '".',
        }),
      ),
    Respond: () => Effect.sleep(500),
  },
});
