# Automations

An automation is a prompt for an agent, run in a new chat each time. Admins manage them under **Settings › Automations**; a workflow step can also run one.

## Running by itself

Besides by hand and on steps, an automation can run by itself: every few minutes, at a time of day on the days you pick, or on each request to its webhook URL. A time of day follows the clock of the browser you saved it from, daylight saving included. A schedule doesn't start a run while its previous one still runs, and a time of day that passes while T45 is down waits for its next day.

A webhook automation gets a secret URL once saved: copy it from the automation's menu. Each `POST` to it starts a run, with the request's body added after the prompt, and answers with the run's chat id. Anyone holding the URL can start runs, so treat it like a password; switching the automation to another kind of run ends it, and switching back gives a new one.
