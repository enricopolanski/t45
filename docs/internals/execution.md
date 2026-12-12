# Execution boundaries

A ticket’s workflow version is part of its saved position. XState node keys come from that version’s view tree. Reordering it in place would give an existing position a different meaning. A view ID identifies the definition, a visit ID identifies one entry, and a call handle identifies one invocation. Delayed replies must match the invocation even when the ticket has returned to the same view.

Both workflow and program charts compile to XState. When a workflow version has no explicit chart, `defaultChart` derives a chart from the ordered steps and parallel substeps. Tickets and chart programs run as Shem actors. XState decides each transition. Shem owns the pending calls, streamed replies and cancellation, and coordinates automation phases. A program invoked by a visit ends when the visit leaves or blocks. A spawned program belongs to the ticket and can outlive that visit.

A ticket saved before the actor rollout has only its XState position. The next accepted turn adopts live programs and queued results using their original execution IDs. It must never run the entry actions again. Benchmark copies carry only the chart position. Copying a live call would let a replay address a real program.

A blocked visit keeps its identity. Interrupt its automation calls and preserve the actor’s turn number until the visit exits. Recreating the actor at turn zero could reuse the old handle and accept a delayed result for a replacement run.

XState computes transitions without running external actions. T45 runs Shem’s provider inside the existing PostgreSQL transaction so the checkpoint, application writes and pending deliveries have one commit boundary. A second durable store here would leave a crash window between the actor and the application. Restore a checkpoint without starting the chart again.

A ticket may lock programs while applying a transition. A program reply therefore crosses back through a durable delivery consumed after commit. Acquiring the ticket lock inline while holding a program lock would reverse the order. The same constraint applies to chat endings. A worker wakeup can be lost or coalesced because the pending row survives it.

Dispatch to a runner crosses the database boundary. A queued call is safe to dispatch after restart. A dispatched agent may already have used a tool even if it produced no transcript, so an uncertain outcome requires reconciliation. Isolated calculations can run again against their captured inputs. Only the matching revision may consume the answer.

## Visualizing a statechart

The executable definition answers which paths are possible. The saved position answers which states are active. A diagram needs both for a running ticket, using the version that ticket started with. The existing per-step `step.flow` diagram describes benchmark paths and cannot answer either question. Keep layout separate so moving a box cannot change transition priority or the initial state.

An invocation connects two executions. Rendering it as a nested state would imply the child shares the parent’s state and visibility. Show the call at its slot and open the child separately when access permits. Public events and output do not grant access to the child’s private context or actor snapshot.
