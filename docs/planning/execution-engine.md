# Execution engine architecture

## Charts and programs

Charts hold the business logic and decide what happens next. Programs execute the work and report back.

### Requirements

1. A chart's state changes only when the chart receives a message. People, programs, timers and other charts can send messages, but none of them can write the state.
2. A program declares the messages it can send and the outcomes it can end with. The server checks everything a program reports and refuses anything it hasn't declared.
3. A message that doesn't fit the current state changes nothing, and is recorded as not accepted.

### Choices

- **Charts run on the server,** including a chart that another chart starts. They have to survive restarts, and people need to see where each one is.
- **All other programs run on the runner.** They can be slow, need a browser or a shell, or contain code written by users, so they stay off the server.
- **Reducers are plain functions.** They take a state and a message and return the next state. They do no work, so we can test a chart without running any program.
- **Messages are commands, not requests.** The sender gets no answer from the chart. A program never reads the chart's state: it gets what it needs as input when it starts.

## Capabilities

A capability is a set of tools a program can use, such as the tools for browsing the web. It also declares what those tools need to run, such as a shell or a browser.

### Requirements

1. A program lists its capabilities, and the runner gives it only the tools of those.
2. What a program needs is the sum of what its capabilities need, and can be read without running the program.

### Choices

- **Capabilities are part of T45's code.** Users can write programs in the UI, but those can only use the capabilities T45 provides. This keeps the code that reaches browsers, secrets and other systems in our hands.
- **A program lists capabilities, not a place to run.** The runner picks the place from what they need, so a capability can move to another place without any program changing.

## The runner

The runner receives a program with its input, picks a place that has what the program needs, and runs it there. It passes the program's messages and its outcome on to the server.

On the server, every run has a relay. The chart talks to the relay as if the program were local, and the relay passes everything on to the runner and back.

### Requirements

1. A program only runs in a place that has everything it needs. If there is no such place, it ends with an error.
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

1. To the chart that starts it, it's a program like any other, with an input, messages and an outcome.
2. The remote program starts and stops with its actor. It stays open in between, so an agent keeps its browser and remembers the earlier steps.
3. Entering a state starts its program, as in any chart. Here that program gives the agent an instruction, and ends with the agent's answer as its outcome.
4. People can see which step it's on while it runs.

### Choices

- **The actor decides, the remote program does the work.** The agent only gets the instruction for the current state, so it can't skip ahead, and people always see the step it's really on. It costs one trip to the server between steps, which is little next to a step that takes an agent seconds.

## Saving and failures

The server saves a chart after every message, so after a restart it goes on from where it was. The message, the new state and the programs to start or stop are saved together or not at all. The messages are kept as history, and the state is never rebuilt from them.

When a program fails or gets lost, the chart is told and decides what to do. Lost means that the place it ran in died, so nobody knows how far it got.

### Requirements

1. After a restart, every chart goes on from its last saved state. A timer that ran out in the meantime goes off then.
2. A message that arrives twice is handled once.
3. A chart has to say what happens when a program on the runner fails or gets lost. Without that, the chart isn't valid.
4. A lost program is never started again automatically. Only the chart can do that.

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

## Delegated execution

The workflow actor owns workflow state and delegates work through a typed message contract. A delegated actor can run work locally, start a VM, or submit a run to a remote runner and listen for updates. It reports progress and outcomes to the workflow as messages correlated by run ID. The workflow can continue handling messages while the run is in progress.

When the relay and runner need a shared contract, define a message group in each direction. The relay sends commands such as `START_RUN` and `CANCEL_RUN`. The runner reports events such as `RUN_PROGRESS`, `RUN_COMPLETED`, and `RUN_FAILED`. Each side implements the handlers for the messages it receives. The workflow continues to use the delegated actor's contract.

## Human interaction

An actor can represent the workflow's point of contact with a person. On `REQUEST_APPROVAL`, its handler can post a T45 notification or comment. When the person responds, T45 forwards the action with the authenticated user ID and the request ID. The actor matches the response to the open request and reports the decision to the workflow. Read queries such as `GET_PENDING_APPROVALS` can return typed results while preserving the actor's state.
