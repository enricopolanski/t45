# Execution boundaries

A ticket’s workflow version is part of its saved position. XState node keys come from that version’s view tree. Reordering it in place would give an existing position a different meaning. A view ID identifies the definition, a visit ID identifies one entry, and a call handle identifies one invocation. Delayed replies must match the invocation even when the ticket has returned to the same view.

XState computes transitions without running external actions. Shem owns the program calls and their lifetimes. Its provider runs inside the existing PostgreSQL transaction so the checkpoint, application writes and pending deliveries have one commit boundary. A second durable store here would leave a crash window between the actor and the application. Restore a checkpoint without starting the chart again.

A ticket may lock programs while applying a transition. A program reply therefore crosses back through a durable delivery consumed after commit. Acquiring the ticket lock inline while holding a program lock would reverse the order. The same constraint applies to chat endings. A worker wakeup can be lost or coalesced because the pending row survives it.

Dispatch to a runner crosses the database boundary. A queued call is safe to dispatch after restart. A dispatched agent may already have used a tool even if it produced no transcript, so an uncertain outcome requires reconciliation. Isolated calculations can run again against their captured inputs. Only the matching revision may consume the answer.
