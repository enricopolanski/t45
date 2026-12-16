import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = { name: Schema.String, willFail: Schema.Boolean, progress: Schema.Number };

function file({ name, progress, willFail }: Starting | Uploading) {
  return { name, progress, willFail };
}
class Starting extends Core.State<Starting>()("starting", fields) {}
class Uploading extends Core.State<Uploading>()("uploading", fields) {}
class Failed extends Core.State<Failed>()("failed", fields) {}
class Done extends Core.State<Done>()("done", fields) {}
class Cancelled extends Core.State<Cancelled>()("cancelled", fields) {}

class FileUploadState extends Core.State<FileUploadState>()(
  "FileUploadState",
  {},
  { states: [Starting, Uploading, Failed, Done, Cancelled], initial: Starting },
) {}

class Transport extends Core.Program<Transport>()("Transport", {
  input: Uploading,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("PROGRESS", { payload: { progress: Schema.Number } }),
    Core.Message.make("COMPLETED"),
    Core.Message.make("FAILED"),
  ),
}) {}

class FileUpload extends Core.Program<FileUpload>()("FileUpload", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("PROGRESS", { payload: { progress: Schema.Number } }),
    Core.Message.make("COMPLETED"),
    Core.Message.make("FAILED"),
    Core.Message.make("CANCEL"),
    Core.Message.make("RETRY"),
  ),
}) {}

const chart = FileUpload.statechart({
  state: FileUploadState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Uploading, triggers: Transport }),
    Core.transition({ from: Uploading, tag: "PROGRESS", to: Uploading }),
    Core.transition({ from: Uploading, tag: "COMPLETED", to: Done }),
    Core.transition({ from: Uploading, tag: "FAILED", to: Failed }),
    Core.transition({ from: Uploading, tag: "CANCEL", to: Cancelled }),
    Core.transition({ from: Failed, tag: "RETRY", to: Uploading, triggers: Transport }),
  ],
});

export const initial = new Starting({ name: "report.pdf", willFail: true, progress: 0 });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Uploading(file(state)),
    PROGRESS: ({ state, payload }) => new Uploading({ ...state, ...payload }),
    COMPLETED: ({ state }) => new Done(file(state)),
    FAILED: ({ state }) => new Failed(file(state)),
    CANCEL: ({ state }) => new Cancelled(file(state)),
    RETRY: ({ state }) => new Uploading({ name: state.name, progress: 0, willFail: false }),
  },
  programs: {
    Transport: ({ input, emit }) =>
      Effect.gen(function* () {
        for (let progress = 10; progress <= 100; progress += 10) {
          yield* Effect.sleep(200);
          if (progress === 50 && input.willFail) return yield* emit.FAILED();
          yield* emit.PROGRESS({ progress });
        }
        yield* emit.COMPLETED();
      }),
  },
});
