import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Core from "../../core.ts";

const fields = {
  jobId: Schema.String,
  polls: Schema.Number,
  status: Schema.Literals(["pending", "running", "succeeded", "failed"]),
};
class Starting extends Core.State<Starting>()("starting", { name: Schema.String }) {}
class Submitting extends Core.State<Submitting>()("submitting", { name: Schema.String }) {}
export class Polling extends Core.State<Polling>()("polling", fields) {}
class Checking extends Core.State<Checking>()("checking", fields) {}
export class Succeeded extends Core.State<Succeeded>()("succeeded", fields) {}
class Failed extends Core.State<Failed>()("failed", fields) {}

class PollingState extends Core.State<PollingState>()(
  "PollingState",
  {},
  { states: [Starting, Submitting, Polling, Checking, Succeeded, Failed], initial: Starting },
) {}

class SubmitJob extends Core.Program<SubmitJob>()("SubmitJob", {
  input: Submitting,
  onDone: [Polling],
}) {}

class GetJobStatus extends Core.Program<GetJobStatus>()("GetJobStatus", {
  input: Checking,
  onDone: [Polling, Succeeded, Failed],
}) {}

const submit = Core.invoke(SubmitJob, { onDone: { polling: Polling } });

const check = Core.invoke(GetJobStatus, {
  onDone: { polling: Polling, succeeded: Succeeded, failed: Failed },
});
export class Jobs extends Context.Service<
  Jobs,
  {
    submit: (name: string) => Effect.Effect<string>;
    status: (id: string) => Effect.Effect<Checking["status"]>;
  }
>()("@t45/execution-engine/examples/xstate-examples/polling/Jobs") {}

class PollJob extends Core.Program<PollJob>()("PollJob", {
  incoming: Core.MessageGroup.make(Core.Message.make("poll")),
  onDone: [Succeeded, Failed],
}) {}

const chart = PollJob.statechart({
  state: PollingState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Submitting, triggers: submit }),
    Core.transition({ from: Polling, tag: "poll", to: Checking, after: 500, triggers: check }),
  ],
});

export const initial = new Starting({ name: "render" });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Submitting({ name: state.name }),
    poll: ({ state }) =>
      new Checking({ jobId: state.jobId, polls: state.polls, status: state.status }),
    SubmitJob: { onDone: { polling: ({ payload }) => payload } },
    GetJobStatus: {
      onDone: {
        polling: ({ payload }) => payload,
        succeeded: ({ payload }) => payload,
        failed: ({ payload }) => payload,
      },
    },
  },
  programs: {
    SubmitJob: ({ input }) =>
      Jobs.use((api) => api.submit(input.name)).pipe(
        Effect.map((jobId) => new Polling({ jobId, polls: 0, status: "pending" })),
      ),
    GetJobStatus: ({ input }) =>
      Jobs.use((api) => api.status(input.jobId)).pipe(
        Effect.map((status) => {
          const data = { jobId: input.jobId, polls: input.polls + 1, status };
          if (status === "failed") return new Failed(data);
          if (status === "succeeded") return new Succeeded(data);
          return new Polling(data);
        }),
      ),
  },
});
