# Execution engine architecture

## Charts and programs

Charts hold the business logic and decide what happens next. Programs execute the work and report back. A chart and its programs share one version, and changing any of them makes a new one.

### Requirements

1. A chart's state changes only when the chart receives a message. People, programs, timers and other charts can send messages, but none of them can write the state.
2. An actor declares which messages it accepts, and from whom. It ignores everything else, and any message its current state has no transition for. A refused message changes nothing.
3. Every message carries the version its sender worked with. A message from another version is refused, even if its name and data still fit.
4. Every state carries the version that produced it. An actor only starts from a state of its own version.
5. Deploying T45's code stops all running actors and their programs. Their last saved state is kept.
6. Changing an agent or an automation in T45 stops nothing. Running actors finish on the version they started with, and new ones start on the new version.
7. A program is an actor that can stop in four ways: it ended, failed, was cancelled or got lost. The engine reports which, because it outlives the program.
8. Others see only a program's input, its messages and how it stopped. Its capabilities, and any states of its own, belong to its implementation.
9. Everything reaches an actor through its mailbox, and every message gets a reply. People, programs, timers and other charts have no other way to read or change it.
10. A message is a command or a query. A command can change the state. A command's reply says whether it was accepted: if so, with the state after it, and if not, why. A query changes nothing and answers with the state. Every actor answers the same two queries: its current state, and its states as they change.

### Choices

- **Charts run on the server,** including a chart that another chart starts. They have to survive restarts, and people need to see where each one is.
- **All other programs run on the runner.** They can be slow, need a browser or a shell, or contain code written by users, so they stay off the server.
- **Reducers are plain functions.** They take a state and a message and return the next state. They do no work, so we can test a chart without running any program.
- **Everything goes through the mailbox.** A direct handle only works in the process that holds the actor, while a message works the same after a restart. Queries are the same for every actor because the state's type is already declared. A program still never reads the chart's state: it gets what it needs as input when it starts.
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
3. A run dies with the server. When the server is back, the chart is told the run was lost.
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
2. Every command carries an id chosen by its sender. A command whose id was already handled isn't handled again, and gets the same reply.
3. A chart has to say what happens when a program it started stops: ended, failed, cancelled or lost. Without that, the chart isn't valid.
4. A lost program is never started again automatically. Only the chart can do that.
5. After every command, the command, the new state and the programs to start or stop are saved together, or none of them are.
6. The history shows every command the chart received, in order, and the state after each one. Commands that weren't accepted are in it too.

### Choices

- **We save the state instead of replaying the messages.** A replay uses today's chart, so after someone changes the chart, the same messages could put an open ticket in another state.
- **The chart decides about lost programs, not the runner.** An agent may already have saved records or sent something before it died, so starting it again could do that twice.

## Charts drawn in the UI

People draw charts in T45's UI and explain the rules in comments. T45 turns the drawing into the chart's definition, and programmers provide its reducers and programs as TypeScript, written in T45 or uploaded. All of it is kept in T45 as data and never enters T45's codebase.

### Requirements

1. A drawing can be turned into code, and any chart in code can be shown as a drawing.
2. Comments sit on a state or an arrow, and stay there both ways.
3. The code doesn't compile until every reducer and program in the drawing is written.
4. Only a version whose code typechecks and compiles against its drawing can run. Changing the drawing or the code changes nothing that is already running.
5. The server never runs code that people provide. It is checked and run away from the server, with only the capabilities T45 gives it.

### Choices

- **Programmers write the rules, stakeholders describe them.** We don't have to invent a language for conditions, and an automation can change without a release of T45.
- **The definition is generated, not written.** Programmers import it, so the compiler tells them what a changed drawing still needs.
- **Reducers that people provide run on the runner.** They are pure, so the server asks a worker there for the next state, saves nothing until it has the answer, and asks again if the runner can't be reached. That takes milliseconds per message. A drawing that leaves nothing to write needs no code, and the server works out its states itself.
- **A drawing can be the program of another.** What sets it off is what the program gets, and each of its ends is one of the program's answers, so a program needs no second description and can be drawn later than the chart that uses it.
- **Comments are part of the chart, not notes in the code.** That's why they're still there when someone opens the drawing again.

## Not part of this design

- **Permissions.** T45 checks who may send a message before it reaches the chart, as it does today.

## Open points

- **Runs could survive the server.** On the server, a run is only a relay, so a restarted server could reconnect to a run that kept going. It costs little, but a program waiting for an answer would wait until the server is back.

## Actor definitions and hosting

An actor definition combines a state tree, a message contract, and handlers. The contract types both sends and handlers. Each handler receives the current state and a decoded payload, then returns an Effect that yields the next state. An actor instance owns its current state. [Execution engine core](../../packages/execution-engine/src/core.ts)

Use Effect layers to supply the services an actor needs, such as a runner client or snapshot storage. A Node host can keep instances in process. A Cloudflare host can use a Durable Object to persist a snapshot and restore the actor when the object wakes. A complete snapshot is enough to resume from the last saved state. Keep a history when the product needs to show how the workflow reached that state.

## Human interaction

An actor can represent the workflow's point of contact with a person. On `REQUEST_APPROVAL`, its handler can post a T45 notification or comment. When the person responds, T45 forwards the action with the authenticated user ID and the request ID. The actor matches the response to the open request and reports the decision to the workflow.

# Tests

## Charts and programs

> 1. A chart's state changes only when the chart receives a message. People, programs, timers and other charts can send messages, but none of them can write the state.

WHEN

- A person send one message
- A timer send one message
- A program send one messaage
- A webhook send one messaage
- A chart send one message

THEN

- states are different before and after sending the messages

SCENARIO:
Different actors increasing/resetting a shared counter.

> 2. An actor declares which messages it accepts, and from whom. It ignores everything else, and any message its current state has no transition for. A refused message changes nothing.

WHEN

- An actor receives a message it supports

THEN

- the state changes

WHEN

- An actor receives an unsupported message

THEN

- the state does not change

SCENARIO

A counter actor receives increment: changes. It receives pass: nothing changes.

> 3. Every message carries the version its sender worked with. A message from another version is refused, even if its name and data still fit.

WHEN

- An `v1` actor receives a `v1` message

THEN

- The it works

WHEN

- A `v1` actor receives a `v0` message

THEN

- It doesn't work

> 4. Every state carries the version that produced it. An actor only starts from a state of its own version.

WHEN

- I re-start an actor by setting its state

AND

- The state carries a version supported by the actor

THEN

- Restarting the actor is possible

ELSE

- It fails at runtime

> 5. Deploying T45's code stops all running actors and their programs. Their last saved state is kept.

WHEN

- An actor is in a state whose program is running on the runner
- T45's code is deployed

THEN

- The actor is stopped and handles no more messages
- The runner stops the program's run, and its message never arrives
- The saved state is the one the actor had just before the deploy

SCENARIO

The document check is in `Checking` while CheckLinks runs, and T45's code is deployed: the run is stopped, `DEAD_LINK` never arrives, and the saved state is still `Checking`.

> 6. Changing an agent or an automation in T45 stops nothing. Running actors finish on the version they started with, and new ones start on the new version.

WHEN

- An actor started on `v1` is running a program
- The automation is changed in T45, which makes `v2`

THEN

- The `v1` actor and its program keep running, and the actor finishes on `v1`
- A new actor starts on `v2`

SCENARIO

A counter whose `v1` adds 1 on `INCREMENT` and whose `v2` adds 10. After the change, an `INCREMENT` to the old actor adds 1, and one to a new actor adds 10.

> 7. A program is an actor that can stop in four ways: it ended, failed, was cancelled or got lost. The engine reports which, because it outlives the program.

WHEN

- A program ends, fails, is cancelled, or the place it runs in dies

THEN

- The chart is told which: ended, failed, cancelled or lost
- The engine reports it, even when the program can no longer report anything

SCENARIO

The document check's CheckLinks finishes, throws, is stopped by the chart, or has its worker killed, and the chart moves to a different state for each.

> 8. Others see only a program's input, its messages and how it stopped. Its capabilities, and any states of its own, belong to its implementation.

WHEN

- A chart starts a program that has two implementations: one with its own states and a browser, and one with neither

THEN

- The chart works the same with either, without changing
- All the chart sees is the input it gave, the messages it got and how the program stopped

SCENARIO

The search from the Choices section reads T45's collections or browses the web: the parent chart sends the same input, gets the same `FOUND` message and ends in the same state either way.

> **All other programs run on the runner.** They can be slow, need a browser or a shell, or contain code written by users, so they stay off the server.

WHEN

- A chart starts a program, written either as code or as a chart

THEN

- Every piece of code runs on the runner: the program itself if it's code, or the programs the child chart starts if it's a chart
- Only charts stay on the server

SCENARIO

The search from the Choices section: the implementation that reads T45's collections is code and runs on the runner, while the one that browses the web is a chart that stays on the server, and the agent it coordinates runs on the runner.

> **Reducers are plain functions.** They take a state and a message and return the next state. They do no work, so we can test a chart without running any program.

WHEN

- A chart's reducer is called with a state and a message, with no actor, runner or program running

THEN

- It returns the next state
- The same state and message always give the same next state, and nothing else happens

SCENARIO

The counter's `INCREMENT` reducer, called with a count of 1, returns 2 every time, and no actor exists.
