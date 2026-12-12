# Composable Automations with XState

## Introduction

Programming can largely be understood as the composition of computational primitives into more complex computations.

Throughout the history of computing, composition has progressively moved towards higher levels of abstraction.

Procedures enabled the encapsulation and reuse of sequences of instructions. Functions enabled the composition of computations through their inputs and outputs. Algebraic effects extended this abstraction to effectful computations, separating the description of effects from their interpretation.

The 2020s saw the emergence of a new general-purpose computational primitive: large language models.

What makes this primitive particularly interesting is the combination of two properties:

- **Open-ended specification:** objectives can be expressed through natural language without first formalizing them in a predefined computational language.
- **Adaptive execution:** when equipped with tools and feedback, LLMs can dynamically determine and revise the strategy through which their objectives are achieved.

An agentic orchestrator is a program, specifically a runtime, that delegates the composition of computations to an LLM and provides it with tools to interact with the system and external participants, including humans.

Adaptive execution is particularly valuable when the strategy required to achieve an objective:

- **Cannot be fully specified in advance:** extracting information from heterogeneous documents whose structure, terminology and format are not known beforehand.
- **Is not economically justified to encode:** even when the structure and format of a document are known in advance, asking an LLM to extract the required information may be considerably cheaper than developing a dedicated parser.

The choice of computational approach is thus largely dictated by economics. The frequency of execution, the cost of errors and the need for predictable behavior—in terms of accuracy, execution time and computational cost—determine whether an execution strategy is worth explicitly programming or can be delegated to an agent.

In a somewhat ironic twist, one of the primary drivers of AI adoption is the use of LLMs—and thus adaptive execution—to author programs whose execution strategies are explicitly encoded in code.

Agentic orchestrators are increasingly used not only to author software but also as components of the software itself. A common approach to building AI-powered applications is to provide an agent with a set of tools and describe the desired process through natural language instructions.

Yet, as these applications evolve, their specifications often shift from describing objectives to prescribing execution strategies.

As a developer, I have spent years trying to enforce:

- Rules and policies through READMEs, agent-specific instruction files and memories.
- Execution strategies through increasingly sophisticated instructions, skills and subagents.

More often than not, I found that the best course of action was to write—or have the agent write—scripts and hooks, moving much of that logic back into old-fashioned deterministic code.

Whether in financial research, operations, customer support, document processing or software factories, the question is increasingly not **how to better instruct agents to operate according to our business rules**, but **how to express our business logic programmatically while seamlessly leveraging the power of adaptive computation**.

T45's answer is to replace agentic orchestration with programmatic orchestration through event-driven state machines.

The origin of an event is largely irrelevant to the orchestration model: it may be produced by a human, a conventional program, an AI agent or another automation. The state machine determines how to react according to explicitly programmed rules, independently of the nature of the computation that produced the event.

## Architecture

Before introducing T45's computational model, it is important to understand how it fits (and derives from) the application's philosophy.

T45 is a collaborative work management application designed for humans and programs to work alongside one another. It provides the abstractions necessary to organize work into projects and workflows and distribute responsibilities among human and computational participants.

### Participants

Central to T45's philosophy is the notion of a participant: an entity capable of interacting with the application and performing work within it.

We distinguish between two kinds of participants:

- **Humans**, whose behavior is human-directed.
- **Programs**, whose behavior is computationally defined.

A program may be a conversational assistant, a calculator, a script, an autonomous agent or a complex automation. Its execution strategy may be explicitly programmed, delegated to an LLM, or combine both approaches.

All participants have a unique identity and interact with the application through the same API contracts, regardless of their nature. Whether humans interact through a browser or programs communicate directly with the server, they all rely on the same RPCs. There are no participant-specific APIs for performing business operations.

What a participant can see and which operations it can perform are determined solely by its memberships and permissions. The security model governing these permissions and their delegation is discussed later in this document.

This architectural principle has an important practical consequence: every business operation a human can perform can, in principle, be delegated to a program.

This enables **incremental automation**: as humans become more familiar with their operational processes, they can progressively identify and delegate tasks that no longer require their direct involvement, choosing between adaptive and explicitly programmed execution without requiring changes to the underlying application.

### Programs

A program is a participant whose behavior is computationally defined. Its implementation may rely on conventional code, adaptive execution or the composition of other programs.

We distinguish between three concepts:

- **Program:** the persistent entity defining behavior, identity and public interface.
- **Execution:** an individual running instance of a program, with its own state and lifecycle.
- **Runtime:** the infrastructure responsible for executing programs, managing their lifecycles and facilitating communication.

#### Public interface

The public interface of a program is a typed communication protocol, rather than merely a function signature. It may define:

- **Input:** the data required to initialize an execution.
- **Incoming events:** the messages an ongoing execution accepts.
- **Outgoing events:** the messages an execution may produce.
- **Output:** the result produced upon successful termination, if any.

This model accommodates different kinds of computations:

|                 | Calculator        | Conversational assistant | Document processing automation |
| --------------- | ----------------- | ------------------------ | ------------------------------ |
| Input           | Numerical data    | Initial context          | Documents                      |
| Incoming events | None              | User messages            | Updated documents              |
| Outgoing events | None              | Responses, questions     | Progress, requests             |
| Output          | Calculated result | Optional                 | Processed data                 |

A traditional input/output computation is therefore a special case of a more general, event-driven computational model.

A program may be implemented as a script, an LLM call, an agentic session, an automation or any other computation that conforms to the public interface defined above.

#### State encapsulation

Each execution maintains its own internal state. This state is an implementation detail and is not part of the program's public interface.

Participants interact with executions exclusively through their public communication protocols.

#### Composition

Programs compose recursively. A program may invoke other programs, exchange events with their executions and consume their outputs.

From the caller's perspective, there is no fundamental distinction between invoking a conventional computation, an AI agent or a complex automation composed of multiple programs.

As long as its public contract is preserved, a program's internal implementation and execution strategy can evolve independently of its consumers.

### Computational model

#### A unified formalism for computations and business operations

So far, we have identified two closely related problems:

- Coordinating collaborative work among participants, whether human or computational.
- Expressing the business logic governing the composition of programs in code, rather than delegating its interpretation and execution to an agentic orchestrator.

Both problems share a common structure: a process evolves in response to events, according to explicitly defined rules, independently of how the individual tasks within it are performed.

We can address both problems through the same formalism: **statecharts**.

Consider the business logic of a document revision process. A document is drafted, submitted for review and eventually approved. At each stage, events determine how the process evolves.

![Document revision business logic](document-revision-business-logic.png)

We can implement this process as a fully automated computation by composing three programs: an author, a reviewer and an approver.

![Fully automated document revision](document-revision-programs.png)

Now imagine replacing the reviewing program with a human participant. Instead of waiting for a program to communicate the outcome of the review, the process waits for a human to do so. The states, events and rules governing the process remain unchanged.

![Document revision with a human reviewer](document-revision-human-reviewer.png)

This is where T45's uniform participant model becomes particularly valuable: the composition of programs and the coordination of collaborative business processes involving humans alongside programs can be expressed through the same formalism.

**Who performs the work and how the work is coordinated are independent concerns.**

#### Statecharts in depth

##### State machines and statecharts

A finite state machine (FSM) is a mathematical model for describing the behavior of a system or process through a finite set of states and rules governing transitions between them in response to events.

This is the foundational abstraction that allows T45 to model business processes regardless of whether they are purely computational, human-driven or a mixture of both. It provides a unified framework for reasoning about and implementing complex procedures within the application.

The document revision process introduced earlier is an example of a finite state machine. At any given moment, the process is in one of four states: `Drafting`, `Reviewing`, `Approving` or `Approved`.

![Document revision finite state machine](document-revision-business-logic.png)

In this representation:

- **Boxes** represent the possible states of the process.
- **Arrows** represent the transitions between states.
- **Labels on arrows** represent the events triggering those transitions.

Notice how `SUBMITTED` advances the process only from `Drafting`, while `REJECTED` returns it to `Drafting` from either `Reviewing` or `Approving`. This illustrates the fundamental property of deterministic state machines: their next state is determined by the combination of their current state and the event they receive.

This behavior can be expressed through a transition function, analogous to a reducer in functional programming:

$$
\delta : State \times Event \rightarrow State
$$

Given the current state and an incoming event, the transition function determines the next state.

While finite state machines are sufficient to model simple processes, their representation of more complex behavior can become impractical as the number of states and transitions grows combinatorially.

Consider two extensions to our document revision process:

- **Parallel reviews.** A document requires technical, editorial and legal reviews, each of which can be pending, accepted or rejected. A flat FSM may need to represent up to 3³ = 27 combinations of review states. Adding two more independent reviews increases this number to 243.

  ![All 27 combined review states in a flat FSM](parallel-reviews-27-configurations.png)

- **Complex activities.** Drafting may itself consist of gathering information, writing and formatting. Reviewing and approving may likewise be decomposed into several states. In a flat FSM, each review and approval state must explicitly define a rejection transition back to the first drafting state. A hierarchical statechart instead defines a shared `REJECTED` transition on each of the compound states `Reviewing` and `Approving`, both targeting `Drafting`.

  A compound state declares an **initial substate**, indicated by a filled circle and an arrow. Entering `Drafting` starts at `Gathering information`; entering `Reviewing` starts at `Technical review`. The flat FSM must explicitly target these individual states, whereas the hierarchical statechart can target the enclosing state.

  ![Flat FSM versus hierarchical statechart with expanded drafting, reviewing and approving activities](expanded-document-revision-statechart.png)

  Entering a compound state need not always restart its internal process. A transition can explicitly target a specific substate, or target a **history state** to restore the previously active substate. For example, if `Editorial review` was active when `Reviewing` was left, entering through history would resume it rather than restart at `Technical review`.

  ![Default entry into Reviewing versus entry through its history state](document-revision-history-entry.png)

Both examples expose a limitation of conventional FSMs: their inability to directly express hierarchical and parallel behavior. This leads to unnecessarily large and repetitive representations, making processes increasingly difficult to reason about and maintain.

Statecharts address these limitations by extending finite state machines with mechanisms for hierarchical and parallel composition.

##### State and transitions

The state of a process encompasses all the internal information necessary to determine its behavior in response to events.

State can only be modified through the transition function, in response to an event. Neither external participants nor side effects can directly mutate it.

Events may themselves carry data. For example, a `REJECTED` event may include the reasons for rejecting a document. The corresponding transition moves the process back to `Drafting` while storing the feedback in its state.

Not every transition necessarily moves the process to a different position in the statechart. Consider a participant authoring a document:

- `DOCUMENT_UPDATED` modifies the document while remaining in `Writing`.
- `DRAFT_WRITTEN` moves the process from `Writing` to `Formatting`.

![Drafting statechart with a participant sending events, including document updates that do not exit Writing](document-revision-writing-events.png)

_Solid arrows represent state transitions; dashed arrows represent communication._

Both events are processed through the same transition function.

Information originating outside the state machine, such as the current time, market prices or the results of external computations, is introduced through events rather than accessed directly by the transition function.

##### Guards and effects

Guards are predicates evaluated against the current state and the incoming event that determine whether a transition is permitted.

For example, a `SUBMITTED` event may only transition the process from `Drafting` to `Reviewing` if the document satisfies certain completeness requirements.

Effects are operations performed as a consequence of a transition or upon entering or exiting a state. For example, entering `Reviewing` may notify a human participant or initiate the execution of a reviewing program.

While guards and state transitions are pure computations, effects allow the state machine to interact with the external world. The results of these interactions can in turn be communicated back to the state machine through events.

##### Hierarchical and parallel states

Statecharts allow us to compose states in two fundamental ways:

- **Hierarchical composition:** a state can contain substates, allowing complex activities to be decomposed into simpler ones. Transitions defined on the parent state can apply to all its substates.
- **Parallel composition:** a state can contain multiple regions that are simultaneously active, each evolving according to its own states and transitions.

These two mechanisms can be combined recursively, allowing us to express sequential, parallel and conditional behavior within the same statechart.

Consider our document revision process. The reviewing activity could be structured in several ways:

- **Sequential:** technical, editorial and legal reviews are performed in order.
- **Parallel:** all three reviews proceed independently.
- **Mixed:** technical and editorial reviews proceed concurrently, followed by legal review.
- **Conditional:** the characteristics of the document determine which reviews are required, with guards allowing unnecessary reviews to be skipped.

![Variants of the Reviewing state: sequential, parallel, mixed and conditional](reviewing-state-variants.png)

The rules governing the completion of the reviewing activity remain explicitly defined, regardless of its internal structure.

This allows us to progressively refine the behavior of a process without having to represent every possible state configuration and transition explicitly.

##### The actor model

An actor is an independent unit of execution that encapsulates its own state and behavior and communicates with other actors through events.

Actors can:

- Receive and process events sequentially.
- Update their own internal state.
- Send events to other actors.
- Create other actors.

While a statechart defines behavior, an actor executes it. However, an actor's behavior need not be defined by a statechart: it may be implemented through conventional code, adaptive computation or other computational models.

This introduces a second mechanism of composition. Whereas hierarchical states decompose the behavior of a single actor, actors allow us to compose independently executing computations, each with its own state and lifecycle.

Consider our document revision process. Entering `Reviewing` may initiate an actor executing a reviewing program. The reviewing actor performs its computation independently, while the coordinating actor remains responsive to incoming events.

A human participant may perform the same review and communicate its outcome through the same event protocol, without necessarily being a computational actor.

###### Actor lifecycle

Statecharts allow us to explicitly model not only how actors communicate, but also how their lifecycles are governed.

XState provides two mechanisms for creating child actors:

- **Invocation:** the actor is started upon entering a state and stopped upon exiting it. Its lifecycle is bound to the state that invoked it.
- **Spawning:** the actor's lifecycle is managed independently of the current state. It can survive transitions and continue executing until it completes, is explicitly stopped or its parent terminates.

Consider a program reviewing a document. If a new revision is submitted while the review is underway, the coordinating statechart may transition back to `Drafting`, stopping the now obsolete review.

Conversely, an actor responsible for monitoring changes to the document may need to remain active throughout the entire revision process, independently of its current state.

###### Actor communication

Every running statechart is executed by an actor, responsible for maintaining its state, processing incoming events and governing the lifecycle of its child actors.

Actors communicate by exchanging events. Each actor has a mailbox through which incoming events are queued and processed sequentially.

Upon receiving an event, the actor:

1. Determines which transitions are applicable to its current state.
2. Evaluates their guards.
3. Updates its state according to the enabled transitions.
4. Carries out the associated effects, which may include creating or stopping child actors and sending events.

Sending an event to another actor therefore does not directly modify its state. The receiving actor determines how to react according to its own behavior.

Events are addressed to individual executions rather than to program definitions. This allows multiple executions of the same program to coexist and communicate independently.

Consider our document revision process, where a parent actor executes the coordinating statechart and invokes three reviewing actors operating in parallel. Each reviewing actor communicates its outcome through an event. The parent actor determines whether to advance the process to `Approving`, return to `Drafting`, or continue waiting for the remaining reviews.

Human participants can interact with the coordinating actor through the same event protocol. The coordination logic does not need to distinguish between events produced by human participants and those produced by program executions.

Each child actor may itself execute a statechart and coordinate its own children. This allows the model to compose recursively, with each actor governing its own state, behavior and child actor lifecycles.

### Security model

Every participant operates under its own identity, memberships and permissions. These constraints are enforced by the application, independently of the nature of the participant or its execution strategy.

A participant can delegate only operations it is itself authorized to perform. Consequently, the effective permissions of a program execution are the intersection of the program's permissions and those of the participant initiating its execution.

This constraint applies recursively to composed programs, ensuring that no execution can acquire additional authority through composition.

- **Authorization at execution time.** Permissions must be enforced whenever an operation is performed, not merely when an execution is initiated. Revoking a permission must also affect ongoing executions.
- **Non-human triggers.** Scheduled executions and webhooks must operate under an explicitly authorized participant's authority rather than implicitly acquiring system-level privileges.
- **Accountability.** Every operation must be attributable to the participant performing it and, where applicable, the participant that initiated its execution.

## Statecharts as the foundation of T45

The computational model described so far should not coexist with T45's existing workflow orchestration mechanisms, but progressively replace them.

Introducing a general-purpose model for describing and executing processes while retaining specialized implementations of the same mechanisms would defeat the purpose of the generalization.

Ticket progression, step completion, parallel activities, automation execution and human participation should all be expressed through the same formalism and benefit from the same execution infrastructure.

## Durable execution

The logical lifetime of a program execution is independent of the lifetime of the computational resources executing it.

Consider a document revision process waiting several days for a human reviewer. The process remains active, but there is no reason for it to occupy computational resources while waiting for an event.

The runtime must therefore provide the following guarantees:

- **Persistence:** execution state, pending events and relationships between executions must be persisted.
- **Suspension and resumption:** executions can release computational resources while waiting for events and resume when those events arrive.
- **Recovery:** executions can be restored following infrastructure failures or restarts.
- **Effect consistency:** recovering an execution must not inadvertently repeat previously performed side effects.

T45 already implements variations of these mechanisms for tickets, steps and agent executions. The objective is to generalize them into a common execution infrastructure.

### Effect consistency

Persisting execution state is not sufficient to guarantee safe recovery. Effects may modify external systems whose state cannot be restored alongside that of the execution.

Consider a program that creates a record in a collection. If the server stops after the record is created but before the execution acknowledges its completion, recovering the execution may cause the record to be created again.

To address this problem, effects should be classified according to their recovery semantics:

- **Transactional effects:** operations that can be committed atomically alongside the execution state.
- **Idempotent effects:** operations that can safely be repeated without producing additional consequences.
- **Non-idempotent effects:** operations whose repetition may produce unintended consequences.

The runtime must not automatically repeat a non-idempotent effect whose outcome is unknown. Such executions must instead undergo reconciliation or require human intervention before proceeding.

Durability should not come at the expense of consistency.

## Implementation in T45

### Workflows and tickets

A workflow is a specialized statechart that, within T45, defines how collaborative work is organized and coordinated. A ticket is a persistent instance of that workflow, with its own identity and state.

Workflows and tickets constitute the primary means through which participants organize, perform and monitor work within T45. Depending on how workflows are defined, T45 can serve as an issue tracking system, a software factory, a procurement management system or an application for other collaborative business processes.

An actor executes the workflow's statechart, processes incoming events and governs the evolution of the ticket.

Workflows are not, however, the exclusive means of expressing business logic. Programs may themselves implement statecharts describing business procedures that participants invoke independently of any ticket or workflow.

Workflows and programs therefore share the same behavioral formalism and execution infrastructure, while retaining distinct roles within the application.

### From steps to views

In the current implementation of T45, steps serve two purposes: defining the progression of a ticket and providing participants with an interface through which to perform their work.

With statecharts, the former responsibility is absorbed by the computational model. Steps and substeps no longer need to exist as independent abstractions: they become states and nested states of a workflow.

What remains is the concept of a **view**. A view defines how participants interact with a ticket in relation to a particular workflow state, presenting relevant data, available operations, responsibilities, program executions and their results.

Views may also be associated with previously visited states, allowing participants to consult the history and results of completed activities.

The statechart governs the behavior of the ticket, while views determine how that behavior is exposed to participants.

### Projects

A workflow is a reusable blueprint for organizing collaborative work, while a project is an instantiation of that blueprint within a specific organizational context.

Multiple projects can share the same workflow, its business rules and associated programs, while defining their own participants, assignments and permissions.

For example, multiple software development teams may use the same issue tracking workflow and associated automations while operating independently within their respective projects.

A project therefore contextualizes a workflow, while a ticket represents an individual execution of it within that context.

### Unified program interface

T45 already provides the execution infrastructure necessary to run conventional scripts and agentic sessions through its runner.

However, these computations are currently represented through distinct application abstractions: agents, automations and calculators.

These abstractions should converge into a single `Program` abstraction, exposing the public interface defined earlier in this document, independently of the underlying computational implementation.

The existing execution infrastructure can be preserved and extended to support statechart-driven programs. The distinction between scripts, agents, calculators and composite automations becomes a matter of implementation rather than an architectural concern.

### Implementation note: Shem

[Shem](https://github.com/jdegoes/shem) should be investigated as a potential foundation for T45's execution engine. It already provides typed computational interfaces, actor composition, lifecycle management, durable communication, scheduling, persistence and recovery on top of Effect, and may also provide a viable alternative to XState.

Shem does not replace T45's application abstractions or its authorization model. The integration of the existing runner, the interpretation and visualization of user-defined statecharts, and the consistency of effects with application state remain responsibilities of T45.

Rather than specifying the execution engine further in this document, the next step should be to implement a representative T45 workflow directly using Shem, evaluating its expressiveness, durability, integration with the existing infrastructure and support for evolving program and workflow definitions before committing to an implementation strategy.
