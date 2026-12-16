# Execution engine architecture

## Actor definitions and hosting

An actor definition combines a state tree, a message contract, and handlers. The contract types both sends and handlers. Each handler receives the current state and a decoded payload, then returns an Effect that yields the next state. An actor instance owns its current state. [Execution engine core](../../packages/execution-engine/src/core.ts)

Use Effect layers to supply the services an actor needs, such as a runner client or snapshot storage. A Node host can keep instances in process. A Cloudflare host can use a Durable Object to persist a snapshot and restore the actor when the object wakes. A complete snapshot is enough to resume from the last saved state. Keep a history when the product needs to show how the workflow reached that state.

## Delegated execution

The workflow actor owns workflow state and delegates work through a typed message contract. A delegated actor can run work locally, start a VM, or submit a run to a remote runner and listen for updates. It reports progress and outcomes to the workflow as messages correlated by run ID. The workflow can continue handling messages while the run is in progress.

When the relay and runner need a shared contract, define a message group in each direction. The relay sends commands such as `START_RUN` and `CANCEL_RUN`. The runner reports events such as `RUN_PROGRESS`, `RUN_COMPLETED`, and `RUN_FAILED`. Each side implements the handlers for the messages it receives. The workflow continues to use the delegated actor's contract.

## Human interaction

An actor can represent the workflow's point of contact with a person. On `REQUEST_APPROVAL`, its handler can post a T45 notification or comment. When the person responds, T45 forwards the action with the authenticated user ID and the request ID. The actor matches the response to the open request and reports the decision to the workflow. Read queries such as `GET_PENDING_APPROVALS` can return typed results while preserving the actor's state.
