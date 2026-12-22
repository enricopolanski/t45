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
class Failed extends Core.State<Failed>()("failed", {
  ...fields,
  jobId: Schema.NullOr(Schema.String),
}) {}

class PollingState extends Core.State<PollingState>()(
  "PollingState",
  {},
  { states: [Starting, Submitting, Polling, Checking, Succeeded, Failed], initial: Starting },
) {}

export class Jobs extends Core.Capability<Jobs>()(
  "@t45/execution-engine/examples/xstate-examples/polling/Jobs",
  {
    needs: [],
    tools: {
      submit: { input: Schema.String, output: Schema.String, error: Schema.Never },
      status: { input: Schema.String, output: fields.status, error: Schema.Never },
    },
  },
) {}

class SubmitJob extends Core.Program<SubmitJob>()("SubmitJob", {
  input: Submitting,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("submitted", { payload: { jobId: Schema.String } }),
  ),
}) {}

const submitJob = SubmitJob.implement({
  capabilities: [Jobs],
  run: ({ input, emit }) =>
    Jobs.use((api) => api.submit(input.name)).pipe(
      Effect.flatMap((jobId) => emit.submitted({ jobId })),
    ),
});

class GetJobStatus extends Core.Program<GetJobStatus>()("GetJobStatus", {
  input: Checking,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("checked", { payload: { status: fields.status } }),
  ),
}) {}

const getJobStatus = GetJobStatus.implement({
  capabilities: [Jobs],
  run: ({ input, emit }) =>
    Jobs.use((api) => api.status(input.jobId)).pipe(
      Effect.flatMap((status) => emit.checked({ status })),
    ),
});

class PollJob extends Core.Actor<PollJob>()("PollJob", {
  incoming: Core.MessageGroup.make(Core.Message.make("poll")),
}) {}

const chart = PollJob.statechart({
  state: PollingState,
  start: "begin",
  transitions: [
    Core.transition({ from: Starting, tag: "begin", to: Submitting, triggers: SubmitJob }),
    Core.transition({ from: Submitting, tag: "submitted", to: Polling }),
    Core.transition({ from: Submitting, when: SubmitJob.Stopped, to: Failed }),
    Core.transition({
      from: Polling,
      tag: "poll",
      to: Checking,
      after: 500,
      triggers: GetJobStatus,
    }),
    Core.transition({ from: Checking, tag: "checked", to: [Polling, Succeeded, Failed] }),
    Core.transition({ from: Checking, when: GetJobStatus.Stopped, to: Polling }),
  ],
});

export const initial = new Starting({ name: "render" });
export const machine = chart.implement({
  reducers: {
    begin: ({ state }) => new Submitting({ name: state.name }),
    poll: ({ state }) =>
      new Checking({ jobId: state.jobId, polls: state.polls, status: state.status }),
    submitted: ({ payload }) => new Polling({ ...payload, polls: 0, status: "pending" }),
    checked: ({ state, payload: { status } }) => {
      const data = { jobId: state.jobId, polls: state.polls + 1, status };
      if (status === "failed") return new Failed(data);
      if (status === "succeeded") return new Succeeded(data);
      return new Polling(data);
    },
    SubmitJob: { Stopped: () => new Failed({ jobId: null, polls: 0, status: "failed" }) },
    GetJobStatus: {
      Stopped: ({ state }) =>
        new Polling({ jobId: state.jobId, polls: state.polls, status: state.status }),
    },
  },
  programs: { SubmitJob: submitJob, GetJobStatus: getJobStatus },
});
