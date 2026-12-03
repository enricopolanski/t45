# In-app benchmarks

For a given task, which combination of agent, model, and reasoning effort gets the work right, how much does it cost, and how long does it take? Benchmarking ships with every T45 installation. An admin opens the existing **Settings › Automations › Benchmarks** page, including on a fresh instance with no workflow history.

## Tasks and cases

A task describes one job, such as extracting fields from a document, calculating a parameter, calling a particular tool, or reviewing code. A case is one concrete instance of that job. A workflow step can contain several tasks. Repeated attempts at the same task on the same input belong to one case.

Developers define the task, its checks, and any grading rubric. Cases can come from historical runs or prepared examples. Each case keeps the task input, the files and starting state available to the agent, and a separate grading reference. For a historical case, use the accepted values that the task was responsible for. When the original starting state cannot be recovered, a developer can prepare and review a starting state for replay. Keep historical cases with missing references visible in the inventory until someone supplies the reference.

## Running a comparison

The admin selects a task, one or all of its ready cases, one or more agent configurations, and a list of model-and-effort pairs. Rows are agent configurations, columns are model-and-effort pairs, and each cell runs the **complete combination**. The configuration includes instructions, skills, tools, agent-supplied context, and execution settings. The task input and grading criteria are common to every cell.

Show the number of candidate runs and expected grading runs before launch. Start with one attempt per case per cell. Freeze the cases, candidate configurations, and grading rules at launch. Record the model and effort actually used. If a candidate cannot run as selected, show that outcome in its cell so a fallback cannot silently earn credit for the requested model.

Each attempt starts from a fresh isolated copy of the case. Its tools call the ordinary T45 RPC and application code. Supply disposable storage through the existing Effect layers so writes are visible to later calls in that attempt and stay isolated from live collections, tickets, and other attempts. A throwaway SQLite database or an in-memory repository can serve this purpose. The choice depends on which one preserves the behavior the task exercises.

## Grading

- **State or tool checks.** A developer writes assertions against the resulting repository state or, when the task requires a particular call, the tool and its arguments. For an extractor, read the records linked to the step, check for missing or extra records, and compare the expected name, price, and currency. Show which checks passed and the expected and actual values for mismatches.
- **Rubric grading.** For a nuanced output, a developer supplies criteria describing what the answer should contain and what it should avoid, with a golden answer when useful. A grader sees the task input, candidate answer, and rubric. It marks each criterion correct or incorrect and gives a short reason. The grading reference stays outside the candidate's context. A task may use both rubric grading and state checks.
- **Benchmark the grader first.** A developer or domain expert labels a frozen set of sample answers against the task's rubric. Run candidate graders on those answers and compare each verdict with the human label. Show correct and incorrect counts, including where the grader gave undeserved credit or missed a valid answer. The owner inspects disagreements, selects a grader, and pins its configuration, model, effort, and rubric for the task.

## Reading the result

Each cell reports **N correct / N incorrect** across the selected cases, the number of entirely correct cases, candidate cost, and candidate elapsed time. Open a cell to inspect the individual cases, checks, judge explanations, and run transcripts. Show execution or grading failures explicitly so incomplete runs remain visible. Use T45's existing chat usage for reported model cost and measure elapsed time from candidate execution start to finish. Report grader cost and time separately.

Use the existing agent runner, model choices, transcripts, collections, forms, and views wherever they fit. Keep the benchmark workflow usable in a blank installation. Its first end-to-end check should run a developer-supplied case from that installation, compare two complete candidates, and open a result to see exactly what each got right and wrong.
