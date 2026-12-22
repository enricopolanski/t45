# Automations

An automation is a prompt for an agent, run in a new chat each time. Admins manage them under **Settings › Automations**; a workflow step can also run one.

## Running by itself

Besides by hand and on steps, an automation can run by itself: every few minutes, at a time of day on the days you pick, or on each request to its webhook URL. A time of day follows the clock of the browser you saved it from, daylight saving included. A schedule doesn't start a run while its previous one still runs, and a time of day that passes while T45 is down waits for its next day.

A webhook automation gets a secret URL once saved: copy it from the automation's menu. Each `POST` to it starts a run, with the request's body added after the prompt, and answers with the run's chat id. Add `?reference=<name>`, such as the file the run is about, and agents can wait on that run by its reference; a request repeating a reference the automation already ran with answers that run instead of starting another. Anyone holding the URL can start runs, so treat it like a password; switching the automation to another kind of run ends it, and switching back gives a new one.

Give automations the same **Run queue** and at most its number of their runs work at once, whoever started them; the others show that they wait and start as runs end. Each run counts against its own automation's number. A waiting run can be stopped like any other. Don't let a run wait on runs of its own queue: once the queue is full, nothing in it can start.

A run keeps the prompts, phases, agents and skills it started with: edits apply from the next run. If T45 is updated or restarted while a run works, the run ends as failed and its report says so. It isn't repeated by itself, because that could do its work twice: run it again when you're ready.

## Started by other agents

Tick **Other agents' runs can start it** and an agent with the **Run automations** capability can start the automation's run with an input of its own, added after the prompt, then wait for its status, report and final answer. That run shows among the automation's runs with a link to the run that started it, and stops when that run is stopped. Runs started this way can start runs of their own, but never of an automation already running above them in the same chain. When a chat with you started the chain, its agents start only the automations you could run yourself.

Give the automation a **Result schema**, a JSON Schema, and each of its runs returns a result of that shape: the agent that started it, or that waits on it by its webhook reference, gets that result back with the report and answer.
