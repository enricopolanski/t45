import { assert, it } from "@effect/vitest";
import { Deferred, Effect } from "effect";

import * as Adapter from "../src/adapter.ts";
import * as Core from "../src/core.ts";
import {
  approval,
  AwaitingApproval,
  Cancelled,
  Deployed,
  DeploymentError,
  Deployments,
  Failed,
} from "../src/examples/pure-reducers.ts";

it.effect("RETRY starts a fresh deployment for the release that failed", () =>
  Effect.gen(function* () {
    const release = "v2.0.0";
    const url = "https://example.com/v2.0.0";
    const attempts: string[] = [];
    const actor = yield* Adapter.createActor(approval, {
      initial: new AwaitingApproval({ release }),
    }).pipe(
      Effect.provideService(Deployments, {
        deploy: (version) => {
          attempts.push(version);
          return attempts.length === 1
            ? Effect.fail(new DeploymentError({ message: "Unavailable" }))
            : Effect.succeed(url);
        },
      }),
    );

    yield* actor.send.APPROVE();
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(Failed)),
      new Failed({ release, reason: "Unavailable" }),
    );
    yield* actor.send.RETRY();
    assert.deepEqual(
      yield* actor.states.pipe(Core.waitFor(Deployed)),
      new Deployed({ release, url }),
    );
    assert.deepEqual(attempts, [release, release]);
  }),
);

it.effect("CANCEL interrupts the active deployment", () =>
  Effect.gen(function* () {
    const release = "v3.0.0";
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const actor = yield* Adapter.createActor(approval, {
      initial: new AwaitingApproval({ release }),
    }).pipe(
      Effect.provideService(Deployments, {
        deploy: () =>
          Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
      }),
    );

    yield* actor.send.APPROVE();
    yield* Deferred.await(started);
    yield* actor.send.CANCEL();
    yield* Deferred.await(interrupted);
    assert.deepEqual(yield* actor.state, new Cancelled({ release }));
  }),
);
