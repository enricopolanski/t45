import type { AutomationSummary } from "@t45/contracts/resources/Automations";
import { type BenchmarkInventory, BenchmarkTranscript } from "@t45/contracts/resources/Benchmarks";
import { AutomationId, getPhases } from "@t45/contracts/models/Automation";
import {
  type Attempt,
  type BenchmarkRun,
  getBestColumn,
  getCandidateId,
  getColumnAttempts,
  getColumns,
  getOwedAttempts,
  getStepPaths,
  getVerdict,
  isPassed,
  summarize,
} from "@t45/contracts/models/Benchmark";
import { StringId } from "@t45/contracts/models/primitives";
import { getFlowProblems, StepFlow } from "@t45/contracts/models/StepFlow";
import {
  findStep,
  stepNodes,
  stepsOf,
  type Workflow,
  type WorkflowVersion,
} from "@t45/contracts/models/Workflow";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { makeOperations, refuse, type ToolEnvironment, type ToolProgram } from "../tool-host.ts";
import { makeUploadFile } from "./working-files.ts";

const makeInputSchema = <S extends Schema.Top>(schema: S) => {
  const document = Schema.toJsonSchemaDocument(schema);
  return { ...document.schema, $defs: document.definitions };
};

const encodeFlow = Schema.encodeSync(StepFlow);

const UploadInput = Schema.Struct({ path: Schema.String });
const decodeUploadInput = Schema.decodeUnknownSync(UploadInput);

const clipText = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1).trimEnd()}…`;

/** How many of an answer's or a check's characters a result shows. */
const DETAIL_LENGTH = 600;
/** How many recorded runs the overview lists, newest first. */
const RECORDED_RUNS = 25;
/** How many transcript entries an attempt's details show, the last ones. */
const TRANSCRIPT_ENTRIES = 40;

export const benchmarkingTools = (environment: ToolEnvironment): ToolProgram => {
  const { callOperation, readOperation, rpcTool } = makeOperations(environment);

  const readDecoded = async <A>(
    tag: Parameters<typeof callOperation>[0],
    payload: unknown = {},
  ) => {
    const result = await callOperation(tag, payload);
    if (Result.isFailure(result)) refuse(result.failure);
    // The operation answers its success already decoded.
    return result.success as A;
  };
  const listAutomations = async () =>
    (await readOperation("automations.list", {})) as ReadonlyArray<
      typeof AutomationSummary.Encoded
    >;
  const listRuns = () => readDecoded<ReadonlyArray<BenchmarkRun>>("benchmarks.listRuns");
  const findRun = async (runId: unknown) => {
    const all = await listRuns();
    const run =
      runId === undefined
        ? (all.find(({ status }) => status === "running") ?? all[0])
        : all.find(({ id }) => id === runId);
    return run ?? refuse("There is no such benchmark run.");
  };
  const start = rpcTool(
    "start_run",
    "benchmarks.start",
    "Start a benchmark run of a task's ready cases (caseIds null for all of them) in mode candidates, comparing like with like on each of models: agents (agentIds) on an agent's benchmark, automations (automationIds, with agentIds empty) on an automation's. Chained or parallel automations can't be benchmarked yet. It answers the run's id at once; the run goes on for minutes to hours, so check it with run_results. Refused while another run is running.",
  );
  const resume = rpcTool(
    "resume_run",
    "benchmarks.resume",
    "Continue an interrupted run, or run again a finished run's failed attempts and those it never ran. Refused while another run is running.",
  );

  const updateAutomation = rpcTool(
    "update_automation",
    "automations.update",
    "",
    {},
    {
      keys: ["id"],
      fixed: [
        "title",
        "agentId",
        "stepContext",
        "firstPhaseTitle",
        "schedule",
        "role",
        "isStartableByAgents",
        "resultSchema",
        "runQueue",
      ],
      current: async ({ id }) => {
        const automation = (await listAutomations()).find((candidate) => candidate.id === id);
        return automation ?? refuse("There is no such automation.");
      },
    },
  );
  const AutomationPrompts = Schema.Struct({
    id: Schema.String,
    prompt: Schema.optionalKey(Schema.String),
    laterPhasePrompts: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.String))),
  });
  const decodeAutomationPrompts = Schema.decodeUnknownSync(AutomationPrompts);

  const StepTarget = Schema.Struct({
    workflowId: Schema.String,
    stepId: Schema.String,
    agentId: Schema.optionalKey(StringId).annotate({
      description: "The agent to benchmark; give this or automationId.",
    }),
    automationId: Schema.optionalKey(AutomationId).annotate({
      description: "The automation to benchmark; give this or agentId.",
    }),
  });
  const decodeStepTarget = Schema.decodeUnknownSync(StepTarget);
  const RunInput = Schema.Struct({
    runId: Schema.optionalKey(Schema.String).annotate({
      description: "The run; the one running, or else the newest, when left out.",
    }),
  });
  const decodeRun = Schema.decodeUnknownSync(RunInput);
  const AttemptInput = Schema.Struct({
    runId: Schema.String,
    caseId: Schema.String,
    candidateId: Schema.String.annotate({
      description: "The agent's or automation's id, as run_results names its column.",
    }),
    model: Schema.String,
  });
  const decodeAttempt = Schema.decodeUnknownSync(AttemptInput);
  const decodeTranscript = Schema.decodeUnknownSync(BenchmarkTranscript);

  /** What an attempt's transcript said last: texts in full up to a length, tool calls by name. */
  const readTranscriptEnd = async (runId: string, attempt: Attempt) => {
    const transcript = await readDecoded<string | null>("benchmarks.transcript", {
      runId,
      caseId: attempt.caseId,
      agentId: attempt.agentId,
      ...(attempt.automationId === undefined ? {} : { automationId: attempt.automationId }),
      model: attempt.model,
      kind: "candidate",
    });
    if (transcript === null) return [];
    return decodeTranscript(transcript)
      .slice(-TRANSCRIPT_ENTRIES)
      .flatMap(({ message, phase }) => {
        const prefix = phase === undefined ? "" : `phase ${phase} `;
        if (message.type === "user") return [`${prefix}input: ${clipText(message.text, 300)}`];
        if (message.type !== "assistant") return [];
        return message.content.flatMap((part) =>
          part.type === "tool"
            ? [`${prefix}tool: ${part.name}`]
            : part.type === "text"
              ? [`${prefix}said: ${clipText(part.text, DETAIL_LENGTH)}`]
              : [],
        );
      });
  };

  return {
    name: "benchmark-tools",
    tools: [
      {
        name: "list_workflows",
        description:
          "List the workflows with their steps and sub-steps: each step's id, name, the automations people run on it, and whether a flow is drawn for it.",
        inputSchema: { type: "object", properties: {} },
        call: async () => {
          const list =
            await readDecoded<ReadonlyArray<{ workflow: Workflow; version: WorkflowVersion }>>(
              "workflows.listWorkflows",
            );
          return JSON.stringify(
            list
              .filter(({ workflow }) => !workflow.isArchived)
              .map(({ workflow, version }) => ({
                workflowId: workflow.id,
                name: workflow.name,
                steps: stepNodes(stepsOf(version)).map(({ step, parentId }) => ({
                  stepId: step.id,
                  name: step.name,
                  ...(parentId === null ? {} : { parentStepId: parentId }),
                  automationIds: step.automationIds,
                  hasFlow: step.flow !== undefined,
                })),
              })),
          );
        },
      },
      {
        name: "get_step_paths",
        description:
          "Read the ways a phase of an agent (agentId) or automation (automationId) can leave a workflow step, as the workflow's latest version runs the step's automations. Each path is a benchmark case to be, as add_step_cases drafts it: its title, the automation and phase it is after, how the step ends (completed, blocked, or working for whoever acts next) and a description. An automation's run ends after the phase that completes or blocks the step, or else after its last; an agent's phase can leave the step any of the three ways. Also the step's automations with each phase's agent, and the flow people drew for the step when there is one: its boxes (with the automation and phase that own them and the outputs they must produce), decisions, stops and end, its arrows, and what keeps it from describing every way through the step.",
        inputSchema: makeInputSchema(StepTarget),
        call: async (input) => {
          const target = decodeStepTarget(input);
          if ((target.agentId === undefined) === (target.automationId === undefined))
            refuse("Give the agent or the automation to benchmark.");
          const { version } = await readDecoded<{ version: WorkflowVersion }>(
            "workflows.getWorkflow",
            { workflowId: target.workflowId },
          );
          const step =
            findStep(stepsOf(version), target.stepId)?.step ?? refuse("There is no such step.");
          // The automations the step runs, each with its phases as add_step_cases reads them.
          const all = await readDecoded<ReadonlyArray<AutomationSummary>>("automations.list");
          const automations = step.automationIds.flatMap((id) =>
            all
              .filter((automation) => automation.id === id)
              .map((automation) => ({
                id,
                title: automation.title,
                phases: getPhases(automation).map(({ title, agentId }) => ({ title, agentId })),
              })),
          );
          return JSON.stringify({
            step: step.name,
            automations,
            paths: getStepPaths(automations, target),
            ...(step.flow === undefined
              ? {}
              : { flow: encodeFlow(step.flow), problems: getFlowProblems(step.flow) }),
          });
        },
      },
      {
        name: "overview",
        description:
          "Read what benchmarks can use: the agents and automations, each benchmark task with its cases (whether each is ready or still awaits its inputs, and its checks by label; read one whole with get_case), and the newest runs recorded on workflow steps, which an automation's cases must start from.",
        inputSchema: { type: "object", properties: {} },
        call: async () => {
          // The settings' inventory, less what would flood a chat: each check's expected value
          // (get_case reads it) and all but the newest runs that can start a case.
          const { tasks, historicalRuns, ...inventory } = (await readOperation(
            "benchmarks.inventory",
            {},
          )) as typeof BenchmarkInventory.Encoded;
          return JSON.stringify({
            ...inventory,
            tasks: tasks.map(({ cases, samples, ...task }) => ({
              ...task,
              sampleCount: samples.length,
              cases: cases.map(({ checks, ...example }) => ({
                ...example,
                checks: checks.map(({ label }) => label),
              })),
            })),
            recordedRuns: historicalRuns
              .filter(({ canUseAsCase }) => canUseAsCase)
              .slice(0, RECORDED_RUNS)
              .map((run) => Struct.omit(run, ["canUseAsCase"])),
          });
        },
      },
      rpcTool(
        "create_benchmark",
        "benchmarks.create",
        "Create a benchmark task for one agent (agentId) or one automation (automationId), which its runs compare against. Answers the task's id.",
      ),
      rpcTool(
        "set_benchmark_target",
        "benchmarks.update",
        "Change the agent or automation a benchmark task is for.",
      ),
      rpcTool(
        "recorded_run",
        "benchmarks.caseSource",
        "Read a recorded run a case could start from: its input, files, the handoff a later phase received, and the step's fields, values and linked records, from which to choose expected outputs.",
      ),
      rpcTool(
        "add_case",
        "benchmarks.addCase",
        "Add a case to a task: its title, what a good result is (resultDescription), what it starts from (source: adHoc text with attachments ids, or a recorded run by chatId), and what it expects: outputs (a field of the agent's JSON answer or of the step, and its value) and outcomes (how the step ends: stepStatus, stepComments containing a text, a recordCount, an answerValue, a toolNotUsed). handoff starts a later phase from an earlier one's answer; capturedPages is an uploaded HAR of the pages the agent may browse; pinnedRecords copies records into the case. An automation's case must start from a run recorded on its step. Answers the case's id.",
      ),
      rpcTool(
        "add_step_cases",
        "benchmarks.addStepCases",
        "Add a case for each of a step's paths for the task's agent or automation, as get_step_paths reads them, skipping paths the task has a case for. Each case awaits its inputs: give them with update_case, as documents (an agent's benchmark only) or a recordedRun on the step, which also adds a check that the step's status ends as its path does. An agent's case takes a run of the automation and phase its path is after; an automation's, a run of its first phase. Answers how many were added.",
      ),
      rpcTool(
        "get_case",
        "benchmarks.getCase",
        "Read a case as its editor shows it: input, files, expected outputs and outcomes, handoff, captured pages, pinned records, and the step's fields and records it can check.",
      ),
      rpcTool(
        "update_case",
        "benchmarks.updateCase",
        "Change a case: give only what changes, the rest stays. outputs, outcomes, wholeCollectionIds, handoff, capturedPages (an uploaded HAR, null to remove) and pinnedRecords each replace what the case holds; input (its text, the indexes of its files to keep, and new attachment ids) can't change on a recorded case. recordedRun (a chat id) gives a case made for a step path a recorded run's input and step instead.",
        {},
        {
          keys: ["taskId", "caseId"],
          fixed: ["revision"],
          current: async ({ taskId, caseId }) => {
            const { revision, title, resultDescription, outputs } = (await readOperation(
              "benchmarks.getCase",
              { taskId, caseId },
            )) as Record<string, unknown>;
            return { revision, title, resultDescription, outputs };
          },
        },
      ),
      rpcTool(
        "set_rubric",
        "benchmarks.setRubric",
        "Replace a task's rubric for a grader to score the cases, or remove it with null. A task with a rubric needs a grader benchmarked and pinned in settings before its candidates run.",
      ),
      ...(!environment.hasWorkingFolder
        ? []
        : [
            {
              name: "upload_file",
              description:
                "Upload a file from your working folder, such as a document or a HAR of captured pages the person gave you. Answers its id for a case's attachments or capturedPages.",
              inputSchema: makeInputSchema(UploadInput),
              call: async (input: Record<string, unknown>) =>
                makeUploadFile(environment)(decodeUploadInput(input).path),
            },
          ]),
      start,
      resume,
      {
        name: "run_results",
        description:
          "Read a run as its results grid shows it: each column (a variant on a model) with its summary as the grid computes it (cases and checks passed, total and median cost in dollars and time in milliseconds), and the best column; how many attempts it still owes; and each failed attempt with its verdict and failing checks.",
        inputSchema: makeInputSchema(RunInput),
        call: async (input) => {
          const run = await findRun(decodeRun(input).runId);
          const summaries = getColumns(run).map((column) => ({
            column,
            summary: summarize(getColumnAttempts(run, column)),
          }));
          return JSON.stringify({
            runId: run.id,
            taskId: run.taskId,
            task: run.taskTitle,
            status: run.status,
            caseCount: run.caseCount,
            attemptsOwed: getOwedAttempts(run).length,
            columns: summaries,
            bestColumn: getBestColumn(summaries),
            failed: run.attempts
              .filter((attempt) => !isPassed(attempt))
              .map((attempt) => ({
                caseId: attempt.caseId,
                case: attempt.caseTitle,
                candidateId: getCandidateId(attempt),
                model: attempt.model,
                verdict: getVerdict(attempt),
                failure: attempt.candidate.failure ?? attempt.grader?.failure ?? null,
                outcome: attempt.outcome ?? null,
                failingChecks: attempt.checks
                  .filter(({ isCorrect }) => !isCorrect)
                  .map(({ label, detail }) => ({ label, detail: clipText(detail, DETAIL_LENGTH) })),
              })),
          });
        },
      },
      {
        name: "attempt_details",
        description:
          "Read why an attempt ended as it did: every check with its detail, how the step ended, its cost in dollars and time in milliseconds, each automation phase's status, cost, time and answer, and the end of its transcript (what the agent said and the tools it called).",
        inputSchema: makeInputSchema(AttemptInput),
        call: async (input) => {
          const { runId, caseId, candidateId, model } = decodeAttempt(input);
          const run = await findRun(runId);
          const attempt =
            getColumnAttempts(run, { candidateId, model }).find((row) => row.caseId === caseId) ??
            refuse("This run has no such attempt yet.");
          return JSON.stringify({
            case: attempt.caseTitle,
            resultDescription: attempt.resultDescription ?? null,
            cost: attempt.candidate.cost,
            elapsedMs: attempt.candidate.elapsedMs,
            failure: attempt.candidate.failure,
            outcome: attempt.outcome ?? null,
            checks: attempt.checks.map(({ label, isCorrect, detail }) => ({
              label,
              isCorrect,
              detail: clipText(detail, DETAIL_LENGTH),
            })),
            phases: (attempt.phases ?? []).map(({ phase, status, cost, elapsedMs, answer }) => ({
              phase,
              status: status ?? null,
              cost: cost ?? null,
              elapsedMs: elapsedMs ?? null,
              answer: answer === undefined ? null : clipText(answer, DETAIL_LENGTH),
            })),
            transcriptEnd: await readTranscriptEnd(runId, attempt),
          });
        },
      },
      {
        name: "list_agents",
        description: "List the agents you can use or manage, with their ids, names and roles.",
        inputSchema: { type: "object", properties: {} },
        call: async () => JSON.stringify(await readOperation("agents.list", {})),
      },
      rpcTool(
        "get_agent",
        "agents.get",
        "Read an agent's setup: its instructions, model, fallback models, capabilities, skills and files.",
      ),
      rpcTool(
        "update_agent",
        "agents.update",
        "Change another agent's instructions or models: give only what changes, the rest stays. Its name, files, skills, capabilities and permissions stay as people set them; built-in agents and your own setup can't be changed.",
        {},
        {
          keys: ["agentId"],
          fixed: [
            "name",
            "files",
            "skills",
            "capabilities",
            "permissions",
            "isConversational",
            "hasSummarizer",
            "isContainerless",
          ],
          current: async ({ agentId }) =>
            (await readOperation("agents.get", { agentId })) as Record<string, unknown>,
        },
      ),
      {
        name: "list_automations",
        description:
          "List the automations: each one's id, title, prompt, agent, the step context it reads, and its later phases, each with its own title, prompt and agent.",
        inputSchema: { type: "object", properties: {} },
        call: async () =>
          JSON.stringify(
            (await listAutomations()).map((automation) => Struct.omit(automation, ["runs"])),
          ),
      },
      {
        name: "update_automation",
        description:
          "Change an automation's prompts: its first phase's prompt, and laterPhasePrompts with the prompt of each later phase in order (null keeps one). Its agents, phases, titles, step context and schedule stay as people set them, and an automation you run can't be changed.",
        inputSchema: makeInputSchema(AutomationPrompts),
        call: async (input) => {
          const { id, prompt, laterPhasePrompts = [] } = decodeAutomationPrompts(input);
          const automation =
            (await listAutomations()).find((candidate) => candidate.id === id) ??
            refuse("There is no such automation.");
          const phases = automation.nextPhases ?? [];
          if (laterPhasePrompts.length > phases.length)
            refuse(`This automation has ${phases.length} later phases.`);
          return updateAutomation.call({
            id,
            ...(prompt === undefined ? {} : { prompt }),
            ...(automation.nextPhases === undefined
              ? {}
              : {
                  nextPhases: phases.map((phase, index) => ({
                    ...phase,
                    prompt: laterPhasePrompts[index] ?? phase.prompt,
                  })),
                }),
          });
        },
      },
    ],
    failure: "The benchmark tool failed.",
  };
};
