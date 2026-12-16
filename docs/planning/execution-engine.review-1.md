# Execution engine review 1 — Release approval

The [T45 approval example](../../packages/execution-engine/src/examples/base.ts) and the [XState Effect quick start](https://stately.ai/docs/xstate/v6/effect/quick-start) describe the same release workflow. The key difference is who starts and stops the deployment. In XState, entering `deploying` starts the work. In T45, the caller sends `APPROVE`, calls the deployment service, then sends the result back to the actor.

That difference becomes visible on retry. Both `APPROVE` and `RETRY` lead to `Deploying`, but only the caller's approval path calls the service. After a retry, the actor says it is deploying while no deployment is running.

## What the examples cover

| Behavior            | XState Effect                                                               | T45                                                                             |
| ------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Approval deadline   | A 30-second timer runs while awaiting approval.                             | The actor accepts `EXPIRE`. Someone must send it.                               |
| Deployment          | Entering `deploying` invokes the service with the release from the machine. | The caller passes its own release value to the service after sending `APPROVE`. |
| Success and failure | `onDone` and `onError` select the next state.                               | The caller maps the result to `DEPLOY_SUCCEEDED` or `DEPLOY_FAILED`.            |
| Cancellation        | Leaving `deploying` interrupts the invoked Effect.                          | `CANCEL` changes the state. The caller's deployment continues.                  |
| Retry               | Re-entering `deploying` starts a fresh attempt.                             | `RETRY` changes the state.                                                      |
| Completion          | `deployed`, `expired` and `cancelled` are explicitly final.                 | Those states have no outgoing transitions. The actor remains active.            |
| Observation         | The caller waits up to five seconds for `deployed`.                         | The caller reads `getState()` synchronously after sending the result.           |
| Lifetime            | The enclosing Effect scope owns the actor.                                  | The adapter already provides the same scope ownership.                          |

The five-second wait bounds how long the caller waits for a result. The 30-second approval deadline is a workflow rule. They serve different purposes.

## What to preserve

- Schema-backed state classes keep data specific to each outcome. Only `Deployed` carries a URL, and only `Failed` carries a reason. The XState example initializes a shared URL to an empty string and discards the failure reason.
- The transition list makes the graph inspectable independently of handler implementations.
- The message contract gives callers typed methods such as `actor.send.APPROVE()` and types the corresponding handlers.
- The actor definition stays separate from its implementation. Effect supplies the deployment service, so the same program can demonstrate success and failure.

## Terminal states and completion

A state with no outgoing transitions answers “Where can this actor go next?” Declaring a state final answers “Has this actor finished?” An actor can stay active indefinitely in a state with no outgoing transitions, for example to keep a subscription open for observers. Inferring completion from the graph would end that subscription.

In the approval example, `Deployed`, `Expired` and `Cancelled` all finish the workflow. Only one represents a successful deployment. Conversely, `Failed` ends an attempt while the workflow remains open for retry or cancellation.

Explicit finality lets a caller await any terminal outcome, lets a parent react when a child actor finishes, and gives the runtime a point to release actor-owned resources. In a nested machine, reaching a final child completes its enclosing compound state. The parent can then transition and continue working. Only completion at the root finishes the whole actor.

The [core](../../packages/execution-engine/src/core.ts) distinguishes atomic and compound states. It has no declaration for finality. The [adapter](../../packages/execution-engine/src/adapter.ts) tracks which message finished processing so a sender can resume. That acknowledgment says nothing about whether the workflow has finished.

## Recommended changes in priority order

1. **Tie Effects to state lifetime.** Start a deployment on every entry into `Deploying`, using the release stored in that state. Map success and failure to typed outcomes. Keep the actor responsive to `CANCEL` during the attempt and interrupt the local Effect on exit. Interruption cannot undo work already accepted by a remote service. Remote cancellation requires an explicit operation.
2. **Support delayed transitions.** Start the approval timer on entry into `AwaitingApproval` and cancel it on exit. Approval or cancellation should retire the deadline automatically.
3. **Declare final states explicitly.** Allow the definition to mark the three terminal outcomes as final. Expose completion to callers and parents, and preserve the final state so they can distinguish the outcomes.
4. **Expose Effect-based observation.** Offer an Effect for reading the current state, a typed `waitFor` with an optional timeout, and a stream of state changes. Waiting for one state and waiting for completion are distinct operations.

The adapter already uses `createEffectLogic`, `sendAndAwait` and `waitFor` to process one message at a time. Running the deployment inside the existing `APPROVE` handler would hold the adapter's semaphore and leave `CANCEL` waiting behind the deployment. The handler needs to finish the transition promptly so the actor can process messages while the work runs. This follows the [delegated execution model](./execution-engine.md#delegated-execution) and [XState's actor lifetime rules](https://stately.ai/docs/xstate/v6/effect/actors).

## Proposed caller experience

For a caller interested in successful deployment, the API could look like this.

```ts
const actor =
  yield *
  Adapter.createActor(approval, {
    initial: new AwaitingApproval({ release }),
  });

yield * actor.send.APPROVE();

const deployed = yield * actor.waitFor(Deployed);
return deployed.url;
```

This sketch assumes a successful deployment. A caller that needs to decide whether to retry should observe `Failed` as well. A caller that needs the workflow's eventual outcome should await completion and handle `Deployed`, `Expired` or `Cancelled`.
