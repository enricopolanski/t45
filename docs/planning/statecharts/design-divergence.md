# How the statechart branch diverges from the architecture doc (2026-12-12)

The doc is [composable-automations-with-xstate.md](composable-automations-with-xstate.md); line numbers below refer to it. The branch is `feat/shem-execution-engine`.

Method: three independent reviewers covered the statecharts, the actors and durability, and the architecture plus the T45 section. A skeptic per lens then checked every claim against the code and added what they missed. Corrections from that pass are folded in. Items marked "(read, not run)" were worked out by reading the code, not by running it.

## In one line

The branch takes only the doc's narrowest idea. A hidden chart now decides a ticket's step moves (complete, block, unblock, cancel, what a run's end does). The doc's larger shifts are not done:

- no Shem underneath;
- workflows authors draw as statecharts;
- steps becoming views;
- the chart as the single authority over everything a ticket does;
- one-at-a-time actors;
- Participants, Programs, security, durable effects.

## A. Divergences inside what the branch built

1. **No Shem underneath.**
   - Doc 401-407: investigate Shem as the engine's foundation and build a representative workflow directly on it.
   - The interpreter (`Statechart.ts`) being T45's own is not itself a divergence. Doc 405 leaves "interpretation of user-defined statecharts" to T45 even on Shem, and a Shem port would also be a generic interpreter per ticket.
   - What is missing is Shem as the runtime under it: mailbox, durable actor, timers.
   - What was tried:
     - one Shem slice (the run queue), measured and reverted because it grew the code;
     - toy actors (a ticket actor on Postgres, timers and runs inside a Durable Object), outside the repo.
   - No T45 workflow was built on Shem.
2. **Workflows are not statecharts authors draw.**
   - Doc 128, 359: a workflow is a statechart. Doc 164: REJECTED goes back to Drafting. Doc 236-243: reviews can be sequential, parallel, mixed or conditional.
   - The workflow is still a list of steps. `workflowChart(steps)` rebuilds one fixed shape on every event: top-level steps in a line to done, every sub-step opening at once in parallel, cancel from anywhere open.
   - Authors cannot branch, loop back (reject to an earlier step), skip a review conditionally, order the activities inside a step, or resume where they left off (history, doc 188).
   - The author-drawn `StepFlow` is not read by the engine (its own comment says automations don't follow it yet). Like prod, it describes steps and their benchmark cases.
3. **The stored data can only describe forward progress.**
   - Doc 359: a ticket is a persistent instance with its own state.
   - The chart's position is not stored. Each event recomputes it from the ticket's status and each step's working, blocked or completed status (`ticketConfiguration`).
   - No status means "left without completing". Going back to a step, once branching exists, needs a data-model change first (read, not run).
4. **The chart is not the source of truth; the effects write the state.**
   - Doc 200: state changes only through the transition function, never directly by effects.
   - `send` throws away the configuration `take` computes. The actions write the step rows themselves (finish, cancel, complete, block, unblock, enter), and the next event reads the position back from those rows.
   - Nothing in the repo checks that the two agree. Only a temporary check in the parity harness (outside the repo) compared them, and it never found a mismatch.
5. **Most ticket changes bypass the chart.**
   - Doc 204-215: even edits that stay in place (DOCUMENT_UPDATED) go through the same transition function, and outside results arrive as events. Doc 318-322: ticket progression, step completion, automation execution and human participation all share one formalism, and the old mechanisms do not stay alongside it.
   - Through the chart: start, complete, block, unblock, cancel, run end.
   - Outside it:
     - 17 commands that write the ticket directly: field edits, record associations, proposals and their review, calculated rows and items, candidates, approving a calculated step, confirming a record entry, assignee, files;
     - script results and benchmark restores written straight into step values;
     - ticket start's own writes;
     - starting or stopping a run on demand, and mention runs (the stop's run end does go through the chart);
     - run queues, schedules, calculators.
   - Consequence: which edits are allowed in which state is decided inside each command. The workflow cannot react to a field change or a calculation result. "Done once every entry is confirmed" is a hard-coded step setting inside a command, not a chart rule.
6. **No guards.**
   - Doc 219-225: guards are pure predicates, such as "submit only when complete".
   - A transition has only a target and actions. Conditions are refusals inside actions that also read the database: completion and entry refusals, empty block reason, an agent on a review calculator. The transaction rolls back.
   - Consequences: an event takes its one transition or is refused, and can never choose between targets. The rules for why a step can't complete are invisible in the workflow.
7. **No exit effects, and "invoke" does not bind a run's life to its state.**
   - Doc 223 covers effects on exit. Doc 274: an invoked actor stops when its state is left.
   - The interpreter has only entry and invoke actions. Leaving a step stops its runs because the complete, block and cancel actions call stop explicitly, sparing the run that completed the step.
   - Next phases and the "after entry automations finish" runs do start from the chart's own run-end action.
   - Manual runs and agent-started sub-runs start outside it, with no spawn semantics.
8. **No extended state.**
   - Doc 202: event data such as a rejection reason is stored in the state by the transition.
   - Reasons, values and assignees are written by the actions into the step rows. The chart holds nothing.
9. **Smaller interpreter limits.**
   - One event fires one transition, even across parallel regions.
   - The initial substate is the first key, not a declared one (doc 184).
   - A target must be a child of a compound state that holds the source. Upward and cross-level targets work (`open/i+1`, `done`, a sub-step's `completed`); deep targets into another branch do not.
   - There are no final states and no "all parallel parts done" join (doc 245, 298). The sub-step rule and the automation joins live in code.
10. **Blocking a step does not block its sub-steps** (unchanged from prod, kept for parity). "Blocked" is a region beside the sub-steps, so they can still be worked on and completed while the parent is blocked.
11. **Events name step definitions, not step instances** (doc 296 addresses executions), because the stored data has one live row per step definition.

## B. Actor model and durable execution (mostly prod as it was)

12. **No one-at-a-time processing.**
    - Doc 255, 285: a mailbox handles events in order.
    - Each event loads the ticket, transitions it and saves it inside the caller's transaction, with no lock. Two concurrent events or edits on one ticket overwrite each other, as in prod.
    - A row lock deadlocked with a run ending at the same time, so it was removed.
    - This matches what was agreed: the actor is a role, not a process. The serialization the doc requires is missing.
13. **The ticket never sends events to its runs.** When a field changes under a running automation, the run is not told; the workflow can only stop it and run it again.
14. **A run's outcome never drives a transition.**
    - The run-end event carries no success or failure and has no target.
    - "When extraction succeeds move to Review, when it fails block" cannot be expressed. A failed entry automation only notifies, and silently keeps the "after entry automations finish" automations from starting.
15. **The ticket never terminates as an actor** (read, not run). Finishing a ticket stops only the last step's runs, so a done ticket can still have a run going, for example a mention run on an earlier step. Only cancel stops everything.
16. **A run's end depends on the ticket handling it** (read, not run). An error there marks a run that did its work as failed, and its follow-ups don't start.
17. **Runs are not child actors with their own charts.**
    - Prod already composes programs recursively without charts: an agent with the "Run automations" capability starts automation runs, waits for them and gets results checked against their schema. Stopping a run stops its children.
    - What's missing is charts inside the children and typed events between parent and child.
18. **Pending work lives only in memory.**
    - Doc 332: execution state and pending events are persisted.
    - Run queue places, scheduled calculations and forked run ends are lost on restart. Reviewed calculations are rescheduled when someone opens the step; plain script calculations stay pending until the next save.
19. **Runs cannot suspend** (doc 333). A run's life is bound to the server process, and a question waiting for an answer is lost on restart.
20. **Recovery depends on the host.** Cloudflare (prod) ends interrupted runs as interrupted; Node runs them again.
21. **Interrupted runs count as finished.**
    - So the follow-up automations start with no reconciliation (doc 351), and on a restart with several runs of one step they are likely to start twice (pre-existing race).
22. **Effects have no recovery class** (doc 345-351). Consistency comes from conventions at each call site.
    - One small step toward the doc: on the Cloudflare restart path, a run end's consequences are now one transaction instead of separate commits.
23. **No common execution infrastructure** (doc 337). The chart covers only ticket progression.

## C. Architecture and the T45 section (prod as it was, out of scope for parity)

24. **Participants are not uniform** (doc 52-69).
    - The ticket actor itself checks person versus agent: an agent can't finish a review calculator's step.
    - Agents have operations only people can do, narrower terms for others, and separate API surfaces (execution tokens).
    - Inconsistency: a conversation agent can finish a step by confirming its last record entry, although "Mark done" refuses it.
25. **An automation has no identity of its own.** It acts as whichever agent each phase names, so permissions cannot be given to one automation.
26. **No unified Program** (doc 71-115, 391-399).
    - Agents, automations and calculators stay separate.
    - Calculators come closest to the doc's interface (declared inputs and outputs, no events). Automations declare an output schema.
    - No typed incoming or outgoing events.
    - A program's inner workings are visible: transcripts and final answers reach people and later phases.
27. **Security model** (doc 304-314).
    - No permission intersection: a project conversation gives a person the agent's reach.
    - No authorization while a run executes.
    - Schedule and webhook runs have no initiator. Step, manual and agent-started runs can be traced.
    - What a program reaches depends on how its run started, not only on memberships: a scheduled or webhook automation cannot open or move a ticket.
28. **A run started by a mention on a closed ticket cannot be stopped.** On a finished step of an open ticket, only cancelling the ticket stops it.
29. **Steps are still the stored record, with no views** (doc 369-379).
30. **Projects decide which automations a workflow starts** (doc 381-389).
    - Triggers are per project and not compiled into the chart, so two projects on one workflow version can start different agents.
    - The earlier design draft planned to compile them in; parity did not force leaving them out.
    - Projects can also run different versions of one workflow.

## D. Where the branch changes prod behaviour (needs approval)

- A mention run on a cancelled ticket now stops after its first phase. This is the one place where the ticket's position now decides about a run.
- A run's end is one transaction on the Cloudflare restart path.
- One save per run end, after its notification.

## E. Where it does match the doc

- The ticket is the persistent instance of its workflow's chart (doc 359, 363).
- Hierarchy is used: cancel sits on the open parent and run-end handling on the root (doc 182, 231).
- Sub-steps are parallel regions (doc 232).
- Transitions that stay in place exist for a run's end, which continues the automation or only reports (doc 204-213).
- The chart replaced some status checks: unblock's "is it blocked" test, and cancel's "is it open" test (a done or cancelled ticket has no cancel transition).
- Humans and agents send the same events through the same RPCs for complete, block, unblock and cancel.
