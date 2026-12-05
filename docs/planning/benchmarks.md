# In-app benchmarks

For a fixed task, compare complete agent configurations across model and reasoning-effort choices. An agent configuration includes its instructions, skills, capabilities, context, and execution settings. The comparison should tell a developer how many checks passed or failed, how much the run cost, and how long it took. Benchmarking is a built-in T45 feature. Keep the current foundation and defer further work until there is a concrete need to revisit it.

## What we have today

- A benchmark targets an individual agent. A developer can add ad-hoc cases or select previous runs by that agent, then review the input and edit the expected output using the same field controls as the workflow.
- A case saves its inputs and grading reference. For a historical workflow run, recorded input comes from the run. Expected step fields and linked records can come from the snapshot taken at step completion. For active steps and older steps without a snapshot, the defaults come from the available step state when the case is prepared.
- An attempt uses the existing runner and T45 tools with disposable storage. A workflow replay starts the target step fresh with its inputs and any prerequisite step state. Earlier steps can supply inputs to a later step, and any step advanced to during the attempt belongs to the replay ticket.
- The results grid shows each case against each variant and model: the cases passed, failing cases first and those passing everywhere folded, with each attempt's verdict, cost and time. An attempt opens its step outcome, failed checks, automation phases, inputs and transcripts, and a comparison can be retried. The rubric path can compare graders on human-labelled samples and pin a grader before using it to score candidates.

## Where the current approach falls short

### One run can contain several jobs

In a tape-offer run, the agent received two PDFs with enough information to extract the articles. It still opened Google via the browser capability before attempting to save the records. The browser capability exposes a command-line helper, so the transcript shows a shell call. A shell call can also read a local PDF. A check based on the outer tool name alone would miss this distinction.

The case editor currently checks structured answers and saved fields. It cannot express a policy such as “use only the supplied documents”, “do not delegate”, or “leave one comment and stop if there is no usable offer document”. The tape-offer run is a case for successful extraction from supplied documents. A missing-document case needs its own input and should verify the actual saved comment and that the step remained open.

### The source run and the reference can have different boundaries

The step-completion snapshot can include human edits and work from other agents between the selected run and step completion. That snapshot can be a good reference for the accepted result of the whole step. To evaluate one agent's contribution, we need its output at the handoff or a reviewed reference scoped to the work it was responsible for. The case editor should identify where the input and expected output came from so the developer can spot the difference before saving.

A replay starts from the workflow state captured at case creation. Changes between the original run and case creation can affect that starting point. The replay also needs the actual file bytes. A restored database can have attachment references whose files are still in object storage.

### Exact comparisons are hard to interpret for free-form facts

The tape examples mix real omissions, different property names, different units, and paraphrases. Exact comparison can count a renamed property as one missing entry and one extra entry. A measurement of `0.18 mm` is equivalent to `180 µm` for the same thickness. Equal numbers in different properties, such as width and length, still describe different facts. A useful result view should retain the original values and explain each verdict alongside the normalized value or supporting evidence.

## When we pick this back up

1. **Define the handoff between agents first.** Explore a reader that only receives the source documents and returns structured facts with source evidence, a writer that receives that output and saves it to a workflow step, and a navigation agent that receives an explicit lookup request when external information is needed. A versioned handoff should identify the item, the property, and the value, and distinguish missing or ambiguous evidence from a confirmed value. Freeze representative handoffs so downstream tests can replay them independently.
2. **Test each agent at its own boundary.** Give the reader frozen documents and compare the payload it passes to the writer. Give the writer a fixed payload and, where needed, a real workflow step backed by a disposable database. Use the normal RPCs to check the records, comments, and step state the writer leaves behind. Test navigation separately if it becomes a priority, using captured pages or controlled responses when the case needs repeatable external data.
3. **Use a category schema for stable facts and a calibrated grader for meaning.** The existing Tapes collection is a starting point. It already defines typed properties for width in millimetres, roll length in metres, and thickness in micrometres. Reuse those field IDs and normalize units deterministically. For properties expressed in prose, give the grader the reference, the candidate output, and relevant source evidence. Benchmark it first on human-labelled examples of equivalent wording, genuine omissions, and similar values attached to the wrong property.
4. **Make execution checks explicit where they matter.** Restrict the reader's capabilities to document work. If we also need to test whether a browser-enabled agent chooses to stay within the documents, assert observed navigation, delegation, and unrelated capability use independently of output quality. Identify the capability behind the call so that a local PDF read and a browser helper invocation get different verdicts. A whole automation is benchmarked on the step of a recorded run of its first phase; benchmarks spanning several steps stay deferred.
