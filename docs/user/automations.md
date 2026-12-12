# Automations

An automation is a prompt for an agent, run in a new chat each time. Admins manage them under **Settings › Automations**; a workflow step can also run one.

## Who can do what

Each run can use only the access shared by the person who started it and every agent and program in the call. Removing a membership or capability affects the next operation, even during a run. A step that starts a run automatically uses its assignee’s access.

Turn on **Require separate memberships for this automation** to limit one automation independently of its agents. Add the automation alongside its agents to the steps and collections it needs. A run with this restriction has member access even if the agent is an admin. It keeps the restriction until it ends.

Give an agent **Step review** to let it review proposals and approve calculations. It cannot decide proposals that it or any of its callers made. Editing a reviewed field also needs **Step operations**. Finishing the step still needs **Step completion**.

## Programs

A program can accept input, exchange events while it runs and return an output. Under **Settings › Automations › Programs**, start with the example or define your own protocol and statechart. The protocol describes what callers can send and receive. The chart decides how to respond. Copy a program’s ID to call it from another chart.

Start the example with a document title. It sends a `submitted` event with the title and waits. Send a `decision` event with your answer to finish the run. Keep the run’s link to return to its events and output. New events appear as they arrive. Stop the run to end it early.

## Running by itself

Saving a schedule or webhook authorizes its runs with your current permissions. If a schedule is paused because it has no recorded author, an admin must save it to resume runs. Saving a webhook as a different admin replaces its URL. Update services that use it.

An automation can run every few minutes, at a time of day on the days you pick, or on each request to its webhook URL. A time of day follows the clock of the browser you saved it from, daylight saving included. A schedule doesn't start a run while its previous one still runs, and a time of day that passes while T45 is down waits for its next day.

A webhook automation gets a secret URL once saved: copy it from the automation's menu. Each `POST` to it starts a run, with the request's body added after the prompt, and answers with the run's chat id. Add `?reference=<name>`, such as the file the run is about, and agents can wait on that run by its reference; a request repeating a reference the automation already ran with answers that run instead of starting another. Anyone holding the URL can start runs, so treat it like a password; switching the automation to another kind of run ends it, and switching back gives a new one.

Give automations the same **Run queue** and at most its number of their runs work at once, whoever started them; the others show that they wait and start as runs end. Each run counts against its own automation's number. A waiting run can be stopped like any other. Don't let a run wait on runs of its own queue: once the queue is full, nothing in it can start.

## Started by other agents

Tick **Other agents' runs can start it** and an agent with the **Run automations** capability can start the automation's run with an input of its own, added after the prompt, then wait for its status, report and final answer. That run shows among the automation's runs with a link to the run that started it, and stops when that run is stopped. Runs started this way can start runs of their own, but never of an automation already running above them in the same chain. Each caller needs the same admin access required to run the automation by hand.

Give the automation a **Result schema**, a JSON Schema, and each of its runs returns a result of that shape: the agent that started it, or that waits on it by its webhook reference, gets that result back with the report and answer.
