# Execution engine architecture

## Charts and programs

Charts hold the business logic and decide what happens next. Programs execute the work and report back. A chart and its programs share one version, and changing any of them makes a new one.

### Requirements

1. A chart's state changes only when the chart receives a message. People, programs, timers and other charts can send messages, but none of them can write the state.
2. An actor declares which messages it accepts, and from whom. It refuses everything else, and any message its current state has no transition for. A refused message changes nothing.
3. Every message carries the version its sender worked with. A message from another version is refused, even if its name and data still fit.
4. Every state carries the version that produced it. An actor only starts from a state of its own version.
5. Deploying T45's code stops all running actors and their programs. Their last saved state is kept.
6. Changing an agent or an automation in T45 stops nothing. Running actors finish on the version they started with, and new ones start on the new version.
7. A program is an actor that can stop in four ways: it ended, failed, was cancelled or got lost. The engine reports which, because it outlives the program.
8. Others see only a program's input, its messages and how it stopped. Its capabilities, and any states of its own, belong to its implementation.

### Choices

- **Charts run on the server,** including a chart that another chart starts. They have to survive restarts, and people need to see where each one is.
- **All other programs run on the runner.** They can be slow, need a browser or a shell, or contain code written by users, so they stay off the server.
- **Reducers are plain functions.** They take a state and a message and return the next state. They do no work, so we can test a chart without running any program.
- **Messages are commands, not requests.** The sender gets no answer from the chart. A program never reads the chart's state: it gets what it needs as input when it starts.
- **A program can have several implementations.** Each is written as code or as a chart, and the parent can use any of them without changing. A search, for example, could read T45's collections or browse the web.
- **A chart and its programs share one version.** Checking a message's name and data isn't enough, because its meaning can change. Say a program sends `INCREMENT` and the chart adds 1. If a new version of the chart adds 10, an old program's `INCREMENT` still fits, but the count comes out wrong.
- **A new version never runs an old state.** If the two are compatible, the state could be migrated to the new version, depending on the specific business case.
- **A deploy stops everything, a change made in T45 stops nothing.** A deploy replaces the code, while T45 can keep every version of what's defined in it. Stopping everything on a deploy is the simplest rule for now, and we'll look at it again when we have more real use cases.

## Capabilities

A capability is a set of tools a program can use, such as the tools for browsing the web. It also declares what those tools need to run, such as a shell or a browser.

### Requirements

1. Each implementation of a program lists its capabilities, and the runner gives it only the tools of those.
2. What an implementation needs is the sum of what its capabilities need, and can be read without running it.

### Choices

- **Capabilities are part of T45's code.** Users can write programs in the UI, but those can only use the capabilities T45 provides. This keeps the code that reaches browsers, secrets and other systems in our hands.
- **An implementation lists capabilities, not a place to run.** The runner picks the place from what they need, so a capability can move to another place without any program changing.

## The runner

The runner receives a program with its input, picks a place that has what the program needs, and runs it there. It passes the program's messages on to the server, and reports how it stopped.

On the server, every run has a relay. The chart talks to the relay as if the program were local, and the relay passes everything on to the runner and back.

### Requirements

1. A program only runs in a place that has everything it needs. If there is no such place, it fails.
2. Every start of a program is a run with its own id, chosen by the server. If the server repeats the request for a run, the runner doesn't start it again.
3. A run goes on while the server is down. When the server is back, it receives everything the run reported in the meantime.
4. The server can stop a run at any time, which also frees the place it ran in.
5. The server can send messages to a running program.

### Choices

- **The server sends the program's code.** The runner contains the capabilities but no programs, so it can run programs written in the UI, and changing a program doesn't need a new version of the runner.
- **The runner picks the lightest place that fits.** A worker starts in milliseconds and a container takes seconds, so a program only gets a container if it needs one.
- **The runner knows nothing about charts.** It only sees "run this with this input", so any chart can use any program, and we can test the runner without a chart.

## Actors that coordinate a remote program

A program can itself be a chart. Its actor, the running chart, stays on the server and coordinates a program on the runner, such as an agent with a browser. It gives the agent one instruction at a time and decides from each answer what comes next. To check a link, for example, it has the agent open the page and, if the page is gone, search the site for it.

### Requirements

1. To the chart that starts it, it's a program like any other, with an input, messages and the same four ways of stopping.
2. The remote program starts and stops with its actor. It stays open in between, so an agent keeps its browser and remembers the earlier steps.
3. Entering a state starts its program, as in any chart. Here that program gives the agent an instruction, and sends the agent's answer as a message.
4. People can see which step it's on while it runs.

### Choices

- **The actor decides, the remote program does the work.** The agent only gets the instruction for the current state, so it can't skip ahead, and people always see the step it's really on. It costs one trip to the server between steps, which is little next to a step that takes an agent seconds.

## Saving and failures

The server saves a chart after every message, so after a restart it goes on from where it was. The message, the new state and the programs to start or stop are saved together or not at all. The messages are kept as history, and the state is never rebuilt from them.

When a program stops, for whatever reason, the chart is told and decides what to do. Lost means that the place it ran in died, so nobody knows how far it got.

### Requirements

1. After a restart, every chart goes on from its last saved state, if that state has the chart's version. A timer that ran out in the meantime goes off then.
2. A message that arrives twice is handled once.
3. A chart has to say what happens when a program it started stops: ended, failed, cancelled or lost. Without that, the chart isn't valid.
4. A lost program is never started again automatically. Only the chart can do that.
5. After every message, the message, the new state and the programs to start or stop are saved together, or none of them are.
6. The history shows every message the chart received, in order, and the state after each one. Messages that weren't accepted are in it too.

### Choices

- **We save the state instead of replaying the messages.** A replay uses today's chart, so after someone changes the chart, the same messages could put an open ticket in another state.
- **The chart decides about lost programs, not the runner.** An agent may already have saved records or sent something before it died, so starting it again could do that twice.

## Charts drawn in the UI

People draw charts in T45's UI and explain the rules in comments. Developers turn the drawing into code and write its reducers and programs. The drawing is a proposal, and the code is what runs.

### Requirements

1. A drawing can be turned into code, and any chart in code can be shown as a drawing.
2. Comments sit on a state or an arrow, and stay there both ways.
3. The code doesn't compile until every reducer and program in the drawing is written.
4. Only released code runs real tickets. Changing a drawing doesn't change any ticket.

### Choices

- **Developers write the rules, stakeholders describe them.** The server only runs code we've reviewed, and we don't have to invent a language for conditions.
- **Comments are part of the chart, not notes in the code.** That's why they're still there when someone opens the drawing again.

## Not part of this design

- **Permissions.** T45 checks who may send a message before it reaches the chart, as it does today.

## Actor definitions and hosting

An actor definition combines a state tree, a message contract, and handlers. The contract types both sends and handlers. Each handler receives the current state and a decoded payload, then returns an Effect that yields the next state. An actor instance owns its current state. [Execution engine core](../../packages/execution-engine/src/core.ts)

Use Effect layers to supply the services an actor needs, such as a runner client or snapshot storage. A Node host can keep instances in process. A Cloudflare host can use a Durable Object to persist a snapshot and restore the actor when the object wakes. A complete snapshot is enough to resume from the last saved state. Keep a history when the product needs to show how the workflow reached that state.

## Human interaction

An actor can represent the workflow's point of contact with a person. On `REQUEST_APPROVAL`, its handler can post a T45 notification or comment. When the person responds, T45 forwards the action with the authenticated user ID and the request ID. The actor matches the response to the open request and reports the decision to the workflow. Read queries such as `GET_PENDING_APPROVALS` can return typed results while preserving the actor's state.

# Tests

## Charts and programs

> 1. A chart's state changes only when the chart receives a message. People, programs, timers and other charts can send messages, but none of them can write the state.

### Prove that messages change the state.

WHEN

- A person send one message
- A timer send one message
- A program send one messaage
- A webhook send one messaage
- A chart send one message

THEN

- states are different before and after sending the messages

## Pending ideas

1. The mailbox. I think you're right that we need a mailbox, but it doesn't have to be an actor, because it decides nothing. It saves each message when it arrives and hands it over once the actor is ready. There are two reasons for it:

A deploy stops all actors, so a webhook arriving at that moment would be lost.
It could solve the version problem. The mailbox keeps the webhook as it came, and it only becomes a message when the actor's current version picks it up.
I'd give every actor its own mailbox for everything it receives, rather than one just for external events. Then people, webhooks and other actors all reach it the same way.

2. How a program stops, and waiting for several of them. A chart that starts a program must say what happens when it stops: ended, failed, cancelled or lost. Sometimes the parent has to remember it: a step that runs two automations moves on only when both have succeeded. For now, each automation is its own part of the chart and goes from running to done or failed, and one transition starts from both done states and applies only while both are active. We'll review this once we've used it in real workflows, also to see when the parent needs to keep track of its programs and when it's just copying their state.

3. Who gets a program's message. A chart can have several states active at once, and a program's message goes to every one of them that has a transition for it. That's often what we want, such as when several agents edit the same data. But if two parts of a chart each run a search and both searches send `PRODUCT_FOUND`, each part also reacts to the other's products, and nothing warns the author. For now the author has to give each search its own message. The alternative is a rule in the engine: the message goes first to the state that started the program, and to other states only if that one has no transition for it.
