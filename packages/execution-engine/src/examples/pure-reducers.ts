import { Context, Data, Effect, Schema } from "effect";
import * as Console from "effect/Console";

import * as Adapter from "../adapter.ts";
import * as Core from "../core.ts";

class Deployments extends Context.Service<
  Deployments,
  { readonly deploy: (release: string) => Effect.Effect<string, Error> }
>()("@t45/execution-engine/examples/pure-reducers/Deployments") {}

class DeploymentError extends Data.TaggedError("DeploymentError")<{ readonly message: string }> {}

class AwaitingApproval extends Core.State<AwaitingApproval>()("AwaitingApproval", {
  release: Schema.NonEmptyString,
}) {}

class Deploying extends Core.State<Deploying>()("Deploying", {
  release: Schema.NonEmptyString,
}) {}

class Deployed extends Core.State<Deployed>()("Deployed", {
  release: Schema.NonEmptyString,
  url: Schema.String,
}) {}

class Failed extends Core.State<Failed>()("Failed", {
  release: Schema.NonEmptyString,
  reason: Schema.String,
}) {}

class Expired extends Core.State<Expired>()("Expired", {
  release: Schema.NonEmptyString,
}) {}

class Cancelled extends Core.State<Cancelled>()("Cancelled", {
  release: Schema.NonEmptyString,
}) {}

class ApprovalState extends Core.State<ApprovalState>()(
  "ApprovalState",
  {},
  {
    states: [AwaitingApproval, Deploying, Deployed, Failed, Expired, Cancelled],
    initial: AwaitingApproval,
  },
) {}

class ApprovalMessages extends Core.MessageGroup.make(
  Core.Message.make("APPROVE"),
  Core.Message.make("DEPLOY_SUCCEEDED", { payload: Schema.String }),
  Core.Message.make("DEPLOY_FAILED", { payload: Schema.String }),
  Core.Message.make("CANCEL"),
  Core.Message.make("EXPIRE"),
  Core.Message.make("RETRY"),
) {}

export class ApprovalActor extends Core.Actor<ApprovalActor>()(
  "ApprovalActor",
  {},
  {
    state: ApprovalState,
    messages: ApprovalMessages,
    transitions: [
      Core.transition({ from: AwaitingApproval, to: Deploying, tag: "APPROVE" }),
      Core.transition({ from: Deploying, to: Deployed, tag: "DEPLOY_SUCCEEDED" }),
      Core.transition({ from: Deploying, to: Failed, tag: "DEPLOY_FAILED" }),
      Core.transition({ from: AwaitingApproval, to: Cancelled, tag: "CANCEL" }),
      Core.transition({ from: Deploying, to: Cancelled, tag: "CANCEL" }),
      Core.transition({ from: Failed, to: Cancelled, tag: "CANCEL" }),
      Core.transition({ from: AwaitingApproval, to: Expired, tag: "EXPIRE", after: "30 seconds" }),
      Core.transition({ from: Failed, to: Deploying, tag: "RETRY" }),
    ],
  },
) {}

const reducers = ApprovalActor.reducers({
  APPROVE: ({ state }) => new Deploying({ release: state.release }),
  DEPLOY_SUCCEEDED: ({ state, payload: url }) => new Deployed({ release: state.release, url }),
  DEPLOY_FAILED: ({ state, payload: reason }) => new Failed({ release: state.release, reason }),
  CANCEL: ({ state }) => new Cancelled({ release: state.release }),
  EXPIRE: ({ state }) => new Expired({ release: state.release }),
  RETRY: ({ state }) => new Deploying({ release: state.release }),
});

const approval = ApprovalActor.implement({ reducers });

const approvalProgram = Effect.gen(function* () {
  const release = "v1.2.0";
  const actor = yield* Adapter.createActor(approval, {
    initial: new AwaitingApproval({ release }),
  });

  yield* actor.send.APPROVE();
  yield* Deployments.use((api) => api.deploy(release)).pipe(
    Effect.matchEffect({
      onSuccess: actor.send.DEPLOY_SUCCEEDED,
      onFailure: (error) => actor.send.DEPLOY_FAILED(error.message),
    }),
  );
  const state = yield* actor.getState();
  yield* Console.log(state);
});

const succeedingProgram = approvalProgram.pipe(
  Effect.provideService(Deployments, {
    deploy: (release) => Effect.succeed(`https://example.com/${release}`),
  }),
  Effect.scoped,
);

const failingProgram = approvalProgram.pipe(
  Effect.provideService(Deployments, {
    deploy: (release) =>
      Effect.fail(new DeploymentError({ message: `Deploy of ${release} failed` })),
  }),
  Effect.scoped,
);

await Effect.runPromise(failingProgram);
await Effect.runPromise(succeedingProgram);
