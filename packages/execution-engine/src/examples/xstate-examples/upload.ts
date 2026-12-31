import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { file: Schema.String, total: Schema.Number, sent: Schema.Number };

function progress({ file, sent, total }: Idle | Uploading) {
  return { file, sent, total };
}
class Idle extends Core.State<Idle>()("idle", fields) {}
class Uploading extends Core.State<Uploading>()("uploading", fields) {}
class Complete extends Core.State<Complete>()("complete", fields) {}
class Cancelled extends Core.State<Cancelled>()("cancelled", fields) {}

class UploadState extends Core.State<UploadState>()(
  "UploadState",
  {},
  { states: [Idle, Uploading, Complete, Cancelled], initial: Idle },
) {}

class Chunks extends Core.Program<Chunks>()("Chunks", {
  outgoing: Core.MessageGroup.make(
    Core.Message.make("chunk", { payload: { bytes: Schema.Number } }),
  ),
}) {}

class Upload extends Core.Actor<Upload>()("Upload", {
  incoming: Core.MessageGroup.make(Core.Message.make("start"), Core.Message.make("cancel")),
}) {}

const chart = Upload.statechart({
  state: UploadState,
  transitions: [
    Core.transition({ from: Idle, tag: "start", to: Uploading, triggers: Chunks }),
    Core.transition({ from: Uploading, tag: "chunk", to: [Uploading, Complete] }),
    Core.transition({ from: Uploading, when: Chunks.Stopped, to: Idle }),
    Core.transition({ from: Uploading, tag: "cancel", to: Cancelled }),
  ],
});

export const initial = new Idle({ file: "report.pdf", sent: 0, total: 1024 });
export const machine = chart.implement({
  reducers: {
    start: ({ state }) => new Uploading(progress(state)),
    chunk: ({ state, payload }) => {
      const sent = Math.min(state.total, state.sent + payload.bytes);
      const data = { ...progress(state), sent };
      return sent === state.total ? new Complete(data) : new Uploading(data);
    },
    cancel: ({ state }) => new Cancelled(progress(state)),
    Chunks: { Stopped: ({ state }) => new Idle(progress(state)) },
  },
  programs: {
    Chunks: ({ emit }) =>
      Effect.forever(Effect.andThen(Effect.sleep(50), emit.chunk({ bytes: 256 }))),
  },
});
