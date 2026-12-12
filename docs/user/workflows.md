# Workflows

Open a workflow’s **Steps** and choose **Edit transitions**. By default, steps run in order and sub-steps run in parallel. To let a reviewer return a draft, choose the review as **From state**, enter **Request revision** as the event and choose the draft as the destination. After the project adopts this version, reviewers can choose **Request revision** from the status menu and send their feedback with it.

Each return creates a fresh visit. Starting inputs carry over. The project controls which earlier visits a participant can read. A visit keeps the fields, files and program results it had when it ended. **Resume previous work** restores the active nested states, including which parallel reviews already finished. Tickets keep the workflow version they started with.

## Programs and automatic runs

Under **Programs on entry**, choose a program and give it a slot name such as `editor`. The program runs with the access shared by the assignee and the program. Leaving or blocking the view stops that invocation. Unblocking starts a fresh one. Choose **Until the ticket closes** to keep one running across visits. A later view can send messages to that slot or listen for its replies.

Use **Chart definition** to combine conditions and program replies. For example, the following transition sends a reviewer’s decision to the editor and keeps the review open.

```json
{
  "on": { "message": "Review" },
  "send": { "slot": "editor", "event": "decision", "data": { "from": "message" } }
}
```

A second transition can listen for `{"slot":"editor","outcome":"completed"}`. Set the next program’s input to `{"from":"message"}` to pass it that result. The first matching transition in a state wins. A transition with no destination stays in place. A destination of `null` finishes the current parallel region or, at the top level, the ticket.

The workflow also controls when attached automations run. Projects sharing the version use the same triggers and choose their own members and assignees.
