# Automations

An automation is a prompt for an agent, run in a new chat each time. Admins manage them under **Settings › Automations**; a workflow step can also run one. A step's run acts for the step's assignee together with whoever caused it, by running it, mentioning it or completing the step before: it may do only what all of them may.

## Running by itself

Besides by hand and on steps, an automation can run by itself: every few minutes, at a time of day on the days you pick, or on each request to its webhook URL. A time of day follows the clock of the browser you set it from, daylight saving included. A schedule doesn't start a run while its previous one still runs, and a time of day that passes while T45 is down waits for its next day.

A webhook automation gets a secret URL once saved: copy it from the automation's menu. Each `POST` to it starts a run, with the request's body added after the prompt, and answers with the run's id. Add `?reference=<name>`, such as the file the run is about, and agents can wait on that run by its reference; a request repeating a reference and body the automation already ran with answers that run instead of starting another, and one with another body under that reference is refused. Anyone holding the URL can start runs, so treat it like a password; switching the automation to another kind of run ends it, and switching back gives a new one.

A schedule or webhook runs for the admin who set it up: its runs act for them, and only they can copy its webhook URL. Saving other changes, such as a new title, keeps it running for them; changing when it runs makes it run for you. If that admin is deactivated, is no longer an admin or can no longer use its agent, the automation pauses: its due runs don't start, its webhook refuses requests, and its settings say why. Schedules and webhooks set up before T45 recorded who set them up are paused the same way. To resume it, choose **Run under my name** in its menu; a webhook then gets a new URL, and the old one stops working. An automation whose agent is archived pauses too, whoever it runs for, until you choose another agent in its settings.

Give automations the same **Run queue** and at most its number of their runs work at once, whoever started them; the others show that they wait and start as runs end. Each run counts against its own automation's number. A waiting run can be stopped like any other. Don't let a run wait on runs of its own queue: once the queue is full, nothing in it can start.

## Interrupted runs

A restart of T45 doesn't stop runs: they go on, and T45 picks them up when it's back. A run whose runner goes away before it finished, say because the runner restarts, may have acted already, so T45 doesn't run it again by itself: the run, and whatever waits on it, such as its step or the run that started it, says it was interrupted. Whoever started the run, or an admin, chooses **Run again** or **Mark failed**.

## Started by other agents

Tick **Other agents' runs can start it** and an agent with the **Run automations** capability can start the automation's run with an input of its own, added after the prompt, then wait for its status, report and final answer. That run shows among the automation's runs with a link to the run that started it, and stops when that run ends: finished, failed or stopped. One a chat's agent started goes on between the chat's turns, and stops when you stop the agent or delete the chat. Runs started this way can start runs of their own, but never of an automation already running above them in the same chain. An agent starts only the automations that everyone its run acts for could run themselves, such as you when a chat with you started the chain.

Give the automation a **Result schema**, a JSON Schema, and each of its runs returns a result of that shape: the agent that started it, or that waits on it by its webhook reference, gets that result back with the report and answer.

## Programs

Automations, workflows, agents, scripts, charts and people's [tasks](tasks.md) are all programs: each takes an input, can take events while it runs, and ends with an output. **Settings › Automations › Programs** lists the ones you may start, by kind. Start one with an input that fits its protocol, then follow its execution: send it an event its protocol takes, read its history and output, or stop it. Agents and scripts start only from where they're used. A workflow's executions are its tickets: one shows its protocol and history, but takes events only from its steps, and only the project's admins stop it, by cancelling the ticket on the ticket itself. Admins can publish a chart program, whose protocol says what it takes, emits and returns, and whose chart says how it responds, or a task program; a program a chart starts by its ID runs as that chart's child. A new version leaves running executions on theirs.
