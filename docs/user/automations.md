# Automations

An automation is a prompt for an agent, run in a new chat each time. Admins manage automations under **Settings › Automations**; a workflow step can also run one.

## Statechart automations

**New automation** also offers a **Statechart automation**: a process you draw as steps and what leads from one to the next, instead of a prompt.

A drawing whose work is all done by agents, users or other statecharts runs as it is. Questions, and work that is done by code, need a programmer, who adds the code in TypeScript on the **Code** tab, or uploads it. `implementation.ts` holds the reducers, which choose the next step, and `programs/` holds the work that steps do by themselves. **Create starter files** writes what the drawing already settles and leaves the rest as errors, so **Check code** passes only once every decision and program is written. Files can import only each other, `chart.ts`, which T45 makes from the drawing, `effect`, `@t45/execution-engine/core` and `@t45/charts/capabilities`. With the `Collections` capability, a program finds and saves records by the ids of the collection and its fields, with the rights of whoever started the run. After you change the drawing, the starter for `implementation.ts` shows what to add. T45 on Cloudflare can't check code yet.

What happens can come with data, and so can the answer of the work in a step: that says what the work has to produce, before anyone decides how. **+ data** asks what it is: something simple, such as a text, a number, a date or a file; a record of a collection or something of a data type; or something new, which you describe there. Choose a collection to see one of its real records, or what each of its fields is, before you add it; choosing it means one of its records, not the one you see. Something new only needs a name to go on with; it shows as not described yet until someone says what it is made of. New things are saved as a data type, so you can use them again, and you can create a collection for them at the same time. When a collection's records are of a data type, such as Suppliers, the work can answer with a record that is already there or with a new one.

Start with the end: at the last step, say **what has to be there** for the process to be done, such as a supplier, a price and the articles. Then work backwards. Each line into the step shows what it still needs, and you say whether that comes with what happens, is given back by the work, or was already needed one step earlier. **+ a step before** adds what has to happen first. Do this until nothing is missing, and you have the way it goes when all is well; add what happens when something goes wrong after that.

A step only has the data that is passed to it. On each line, tick what it passes on, from what just came and from what the step before has; whatever isn't ticked ends there. Every line into a step has to pass the same data, so when one can't, such as when the work went wrong, let it lead to a step of its own. Then tick what the work in a step gets. A question's code decides by the data at hand, so without any, give the program a different answer for each case instead.

Click the work in a step to look into it beside the drawing, and to decide who or what does it: another statechart, an agent, code or a user. **Draw it** makes a statechart that begins with what the work gets and has an end for each of its answers. **Open** goes to the page of that statechart or agent, with a way back to the step you came from. Several statecharts can use the same one, so a change to it counts for all of them: **Used in** lists them. Code belongs to its own statechart.

**Run now** saves the statechart, checks its code if it has any, and asks for the data that sets it off. You then follow the run on the drawing: the step where it is, the way it came, and beside it what happens now and what happened before. Click a step to see its data and what its work answered. When a run waits for a person, answer there; when the work of a step went wrong, **Try again** does it once more. A run keeps the drawing, agents and code it started with, so later changes only count for new runs. **Runs** lists them all.

A workflow step can run a statechart like any automation: add it to the step, and choose on the project when it starts. What sets it off is filled from the step's data with the same name, and files from the only place that has any. The step's page shows the run on its drawing, and the assignee is notified when it waits for them or has ended. The step stays open until someone marks it done, and its data isn't filled from the run yet.

You define data types under **Settings › Data types** too. A drawing takes a changed data type the next time you open and save it. A collection can hold records of a data type as well: see [Collections](collections.md).

**Chat** opens an assistant beside the drawing. Tell it how the process goes, or what to change, and the drawing changes as it works; **Undo** takes its last change back. It also reads your agents, automations, workflows and other statecharts, so you can refer to them, but changes only the statechart it is open on, and never its code. When you name something with details of its own, such as articles, it defines a data type for it and asks later what you need to know about each one; it can suggest fields from a collection that holds something similar. **Undo** doesn't take back changes to data types, which other statecharts and collections may use too. While the chat is open, your own changes to the drawing save by themselves.

## Running by itself

Besides by hand and on steps, an automation can run by itself: every few minutes, at a time of day on the days you pick, or on each request to its webhook URL. A time of day follows the clock of the browser you saved it from, daylight saving included. A schedule doesn't start a run while its previous one still runs, and a time of day that passes while T45 is down waits for its next day.

A webhook automation gets a secret URL once saved: copy it from the automation's menu. Each `POST` to it starts a run, with the request's body added after the prompt, and answers with the run's chat id. Add `?reference=<name>`, such as the file the run is about, and agents can wait on that run by its reference; a request repeating a reference the automation already ran with answers that run instead of starting another. Anyone holding the URL can start runs, so treat it like a password; switching the automation to another kind of run ends it, and switching back gives a new one.

Give automations the same **Run queue** and at most its number of their runs work at once, whoever started them; the others show that they wait and start as runs end. Each run counts against its own automation's number. A waiting run can be stopped like any other. Don't let a run wait on runs of its own queue: once the queue is full, nothing in it can start.

A run keeps the prompts, phases, agents and skills it started with: edits apply from the next run. If T45 is updated or restarted while a run works, the run ends as failed and its report says so. It isn't repeated by itself, because that could do its work twice: run it again when you're ready.

## Started by other agents

Tick **Other agents' runs can start it** and an agent with the **Run automations** capability can start the automation's run with an input of its own, added after the prompt, then wait for its status, report and final answer. That run shows among the automation's runs with a link to the run that started it, and stops when that run is stopped. Runs started this way can start runs of their own, but never of an automation already running above them in the same chain. When a chat with you started the chain, its agents start only the automations you could run yourself.

Give the automation a **Result schema**, a JSON Schema, and each of its runs returns a result of that shape: the agent that started it, or that waits on it by its webhook reference, gets that result back with the report and answer.
