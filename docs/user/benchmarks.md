# Benchmarks

Open **Settings › Benchmarks** and choose **New benchmark**. Select the agent you want to test, then choose **Create benchmark**. The benchmark takes its name from the agent and selects it by default when you start a comparison.

A benchmark compares like with like, so its numbers answer one question. An agent's benchmark compares agents at the boundary its cases stand at, such as phase 2 with phase 1's answer frozen; an automation's compares automations on its cases' step, each run there from its first phase. A run of other candidates is refused. **All benchmarks** groups them by the step their cases run on and shows each one's best setup: cases and checks passed, and what a case cost and took, from its finished run over the most cases. Chained automations (those a step starts once its entry automations finish) and parallel ones (several entry automations writing into one step) can't be benchmarked yet, because an attempt starts one automation.

Choose **Add case**. Enter input and attach files for an ad-hoc case, or pick a recorded run by the target agent. A recorded case uses the original input. For a workflow run, saving the case also freezes a copy of the current ticket and its linked records and starts checked step fields empty.

Describe a good result and enter the expected values. Check fields in the agent's structured response or in the saved workflow step. The description stays with the case and its results. Each structured check compares the actual value with the expected value.

To make online research repeatable, add the web pages the agent should find to a case as a HAR file under **Captured pages**. Record it while you open every page and search the agent needs, with each page's content included. In that case's attempts the agent browses with its usual browser, but only those pages load: any other address fails.

Choose **Run benchmark** and select the cases, agents, models, and effort levels to compare. Each attempt gets its own copy of the saved data. Open a result to see the checks, elapsed time and model cost; a failed one also says where it went wrong, marking the automation phase that failed or where the step ended, and **Show chat** opens that phase's full chat. Attempts run one at a time; a run that is going when the server restarts continues with the attempts it hasn't finished. An interrupted run shows **Resume**, which runs its failed attempts again and those it never ran. An attempt the runner drops, say because it restarts, runs again once the runner is back instead of counting as a failure.

A step's flow can give a benchmark its cases: under the flow, **Create benchmark cases from paths** adds one case per path, waiting for its inputs. Edit a case to attach its documents, or pick a recorded run on that step; with a recorded run the case also checks that the step stops with a comment or completes as its path does. On the flow, choose **Paths with cases** to see which paths have cases, or a run to see on each box and arrow how many attempts through it passed; cost and time show on the boxes an automation's phase owns and, for the whole attempt, on the ending. Select a box to see the attempts through it that failed and open their results.

For a task with a rubric, compare graders on the human-labeled examples first. Open a grader's result to see where it agrees with the labels, then pin it for the task. T45 reports the grader's cost and time alongside the candidate's results.

## Benchmarking from a chat

An agent with the **Benchmarking** capability builds and runs benchmarks with you in a chat. Tell it which step to measure and what a good result is there. It reads the step's flow, proposes one case per path with the outcome and checks it expects, and builds them once you agree. It runs the cheapest model first, explains the results in one table, and proposes changes to the agent or automation, which it applies only when you say so. It runs one benchmark at a time, says what a run will cost before starting it, and never deletes anything.

To set one up, an admin creates a conversational agent with the **Benchmarking** capability, keeps it unpublished, and gives it the admin role: benchmarks, and the agents and automations it changes, are for admins only. Anyone who can chat with it acts with its role, so don't publish it.
