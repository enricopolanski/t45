import { Context, Data, Effect, Schema } from "effect";
import * as Console from "effect/Console";

import * as Adapter from "../adapter.ts";
import * as Core from "../core.ts";

class Deployments extends Context.Service<
  Deployments,
  { readonly deploy: (release: string) => Effect.Effect<string, Error> }
>()("@t45/execution-engine/examples/base/Deployments") {}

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
      Core.transition(AwaitingApproval, "APPROVE", Deploying),
      Core.transition(Deploying, "DEPLOY_SUCCEEDED", Deployed),
      Core.transition(Deploying, "DEPLOY_FAILED", Failed),
      Core.transition(AwaitingApproval, "CANCEL", Cancelled),
      Core.transition(Deploying, "CANCEL", Cancelled),
      Core.transition(Failed, "CANCEL", Cancelled),
      Core.transition(AwaitingApproval, "EXPIRE", Expired),
      Core.transition(Failed, "RETRY", Deploying),
    ],
  },
) {}

const approval = ApprovalActor.implement({
  APPROVE: ({ updateState }) => updateState(({ release }) => new Deploying({ release })),
  DEPLOY_SUCCEEDED: ({ payload: url, updateState }) =>
    updateState(({ release }) => new Deployed({ release, url })),
  DEPLOY_FAILED: ({ payload: reason, updateState }) =>
    updateState(({ release }) => new Failed({ release, reason })),
  CANCEL: ({ updateState }) => updateState(({ release }) => new Cancelled({ release })),
  EXPIRE: ({ updateState }) => updateState(({ release }) => new Expired({ release })),
  RETRY: ({ updateState }) => updateState(({ release }) => new Deploying({ release })),
});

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
  // TODO: getState shouldn't be a sync getter
  yield* Console.log(actor.getState());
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

if (import.meta.main) {
  await Effect.runPromise(failingProgram);
  await Effect.runPromise(succeedingProgram);
}
