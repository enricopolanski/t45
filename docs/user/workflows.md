# Workflows

A workflow is a process your team repeats: its steps, what each one asks for, and where a ticket goes from each. Build one under **Settings › Workflows**, then start a project with it, choose who works on each step and adopt its version. Tickets keep the version they started on.

## Where a ticket goes

A step marked done goes on to the one after it. Under **Moving on**, give a step events of its own instead, such as Submit, Approve or Reject, each leading to the step you choose. One that completes the step needs its fields and sub-steps finished, as marking it done does; any other leaves the step as it is, and can ask why. Events on a step with sub-steps can be sent from each of them, so any one reviewer can send a document back.

Going back to a step opens it again as a new visit: its last assignee has it back with what they had filled in and the reason it was returned, and the earlier visit stays in the ticket. Sub-steps still open when one of them sends the ticket elsewhere close with it.

A step can be entered only when a yes/no or select field of an earlier step has a value, such as a legal review only when the document needs one. Sub-steps run side by side unless you have them follow one another. **Chart definition** shows the whole process as a statechart in JSON, for anything the steps don't offer.

## Automations on a step

Attach automations to a step and choose when each runs: on demand, as the step is entered, once the ones run on entry have all finished well, or when a comment mentions it. The choice belongs to the workflow, so it's the same in every project and changing it takes a new version.
