import { Effect, Schema } from "effect";
import * as Console from "effect/Console";

import * as Adapter from "../adapter.ts";
import * as Core from "../core.ts";

export class DeploymentError extends Schema.TaggedError<DeploymentError>()("DeploymentError", {
  message: Schema.String,
}) {}

export class Deployments extends Core.Capability<Deployments>()(
  "@t45/execution-engine/examples/pure-reducers/Deployments",
  {
    needs: [],
    tools: {
      deploy: { input: Schema.String, output: Schema.String, error: DeploymentError },
    },
  },
) {}

export class AwaitingApproval extends Core.State<AwaitingApproval>()("AwaitingApproval", {
  release: Schema.NonEmptyString,
}) {}

class Deploying extends Core.State<Deploying>()("Deploying", {
  release: Schema.NonEmptyString,
}) {}

export class Deployed extends Core.State<Deployed>()("Deployed", {
  release: Schema.NonEmptyString,
  url: Schema.String,
}) {}

export class Failed extends Core.State<Failed>()("Failed", {
  release: Schema.NonEmptyString,
  reason: Schema.String,
}) {}

class Expired extends Core.State<Expired>()("Expired", {
  release: Schema.NonEmptyString,
}) {}

export class Cancelled extends Core.State<Cancelled>()("Cancelled", {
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

class Deploy extends Core.Program<Deploy>()("Deploy", {
  input: Deploying,
  outgoing: Core.MessageGroup.make(
    Core.Message.make("DEPLOYED", { payload: { url: Schema.String } }),
  ),
}) {}
const deploy = Deploy.implement({
  capabilities: [Deployments],
  run: ({ input: { release }, emit }) =>
    Effect.flatMap(
      Deployments.use((api) => api.deploy(release)),
      (url) => emit.DEPLOYED({ url }),
    ),
});

class Approval extends Core.Actor<Approval>()("ApprovalActor", {
  incoming: Core.MessageGroup.make(
    Core.Message.make("APPROVE"),
    Core.Message.make("CANCEL"),
    Core.Message.make("EXPIRE"),
    Core.Message.make("RETRY"),
  ),
}) {}

const ApprovalActor = Approval.statechart({
  state: ApprovalState,
  transitions: [
    Core.transition({ from: AwaitingApproval, to: Deploying, tag: "APPROVE", triggers: Deploy }),
    Core.transition({ from: Failed, to: Deploying, tag: "RETRY", triggers: Deploy }),
    Core.transition({ from: Deploying, to: Deployed, tag: "DEPLOYED" }),
    Core.transition({ from: Deploying, to: Failed, when: Deploy.Failed }),
    Core.transition({ from: Deploying, to: Failed, when: Deploy.Stopped }),
    Core.transition({ from: AwaitingApproval, to: Cancelled, tag: "CANCEL" }),
    Core.transition({ from: Deploying, to: Cancelled, tag: "CANCEL" }),
    Core.transition({ from: Failed, to: Cancelled, tag: "CANCEL" }),
    Core.transition({ from: AwaitingApproval, to: Expired, tag: "EXPIRE", after: "30 seconds" }),
  ],
});

const reducers = ApprovalActor.reducers({
  APPROVE: ({ state }) => new Deploying({ release: state.release }),
  RETRY: ({ state }) => new Deploying({ release: state.release }),
  DEPLOYED: ({ state, payload }) => new Deployed({ release: state.release, url: payload.url }),
  Deploy: {
    Failed: ({ state, payload }) => new Failed({ release: state.release, reason: payload.error }),
    Stopped: ({ state, payload }) => new Failed({ release: state.release, reason: payload._tag }),
  },
  CANCEL: ({ state }) => new Cancelled({ release: state.release }),
  EXPIRE: ({ state }) => new Expired({ release: state.release }),
});

export const approval = ApprovalActor.implement({
  reducers,
  programs: { Deploy: deploy },
});

const approvalProgram = Effect.gen(function* () {
  const actor = yield* Adapter.createActor(approval, {
    initial: new AwaitingApproval({ release: "v1.2.0" }),
  });

  yield* actor.send.APPROVE();
  yield* Console.log(yield* actor.states.pipe(Core.waitFor(Deployed, Failed)));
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
