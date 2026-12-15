# Tasks

A task is a program a person carries out: whatever starts it hands its assignee an input, and it ends when the assignee completes it with an output. It has a protocol like any other program, so a chart that asks for a review goes on the same way whether a person, a chart or an automation reviewed.

Admins create one under **Settings › Automations › Programs** with **New task program**: a name, the person it's for, instructions, and a protocol saying, as JSON Schema, what it takes and what its assignee returns. Publishing a change makes a new version; tasks already waiting keep theirs.

Your open tasks are under **Tasks**, each with its instructions and input. Write the output it asks for and choose **Complete**: whatever started the task goes on with that output. Only the assignee completes a task, once, and only with an output its protocol takes.

A task waits as long as whatever started it does. If its assignee is deactivated or leaves the project it runs in, it fails with "Its assignee can no longer do this here." and its caller goes on through its error handling; a task for someone who can't act where it would run fails as it starts.
