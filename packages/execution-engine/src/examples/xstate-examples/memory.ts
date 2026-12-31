import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = {
  messages: Schema.Array(
    Schema.Struct({ role: Schema.Literals(["user", "assistant"]), text: Schema.String }),
  ),
  summary: Schema.NullOr(Schema.String),
  compactions: Schema.Number,
};

function memory({ messages, summary, compactions }: Schema.Struct.Type<typeof fields>) {
  return { messages, summary, compactions };
}
class Chatting extends Core.State<Chatting>()("chatting", fields) {}
class Replying extends Core.State<Replying>()("replying", fields) {}
class CheckingWindow extends Core.State<CheckingWindow>()("checkingWindow", fields) {}
class Summarizing extends Core.State<Summarizing>()("summarizing", fields) {}
class Ended extends Core.State<Ended>()("ended", fields) {}

class MemoryState extends Core.State<MemoryState>()(
  "MemoryState",
  {},
  { states: [Chatting, Replying, CheckingWindow, Summarizing, Ended], initial: Chatting },
) {}

class Reply extends Core.Program<Reply>()("Reply", {
  input: Replying,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("reply", { payload: { text: Schema.String } }),
  ),
}) {}

class Memory extends Core.Actor<Memory>()("Memory", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("userMessage", { payload: { text: Schema.String } }),
    Core.Message.make("endSession"),
    Core.Message.make("check"),
    Core.Message.make("compact"),
  ),
}) {}

const chart = Memory.statechart({
  state: MemoryState,
  transitions: [
    Core.transition({ from: Chatting, tag: "userMessage", to: Replying, triggers: Reply }),
    Core.transition({ from: Chatting, tag: "endSession", to: Ended }),
    Core.transition({ from: Replying, tag: "reply", to: CheckingWindow }),
    Core.transition({ from: Replying, when: Reply.Stopped, to: Chatting }),
    Core.transition({ from: CheckingWindow, tag: "check", to: [Chatting, Summarizing], after: 0 }),
    Core.transition({ from: Summarizing, tag: "compact", to: Chatting, after: 150 }),
  ],
});

export const initial = new Chatting({ messages: [], summary: null, compactions: 0 });
export const machine = chart.implement({
  reducers: {
    userMessage: ({ state, payload }) =>
      new Replying({
        ...memory(state),
        messages: [...state.messages, { role: "user", text: payload.text }],
      }),
    endSession: ({ state }) => new Ended(memory(state)),
    reply: ({ state, payload }) =>
      new CheckingWindow({
        ...memory(state),
        messages: [...state.messages, { role: "assistant", text: payload.text }],
      }),
    Reply: { Stopped: ({ state }) => new Chatting(memory(state)) },
    check: ({ state }) =>
      state.messages.length > 6 ? new Summarizing(memory(state)) : new Chatting(memory(state)),
    compact: ({ state }) => {
      const topics = state.messages
        .slice(0, 4)
        .filter((m) => m.role === "user")
        .map((m) => m.text)
        .join("; ");
      const summary = state.summary ? state.summary + " | then: " + topics : "earlier: " + topics;
      return new Chatting({
        summary,
        messages: state.messages.slice(4),
        compactions: state.compactions + 1,
      });
    },
  },
  programs: {
    Reply: ({ input, emit }) =>
      Effect.andThen(Effect.sleep(80), emit.reply({ text: "re: " + input.messages.at(-1)?.text })),
  },
});
