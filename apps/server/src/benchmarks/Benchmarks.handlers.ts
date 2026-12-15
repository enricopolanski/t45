import { canUse } from "@t45/contracts/models/Agent";
import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import { type AutomationId, getPhases, type Handoff } from "@t45/contracts/models/Automation";
import {
  type Attempt,
  type BenchmarkAutomation,
  type BenchmarkCase,
  type BenchmarkRun,
  type BenchmarkTask,
  getBenchmarkStep,
  getComparedKind,
  getFirstPhaseAutomationId,
  getOwedAttempts,
  getStepPaths,
  isAwaitingInputs,
  isRecordedCase,
  isReady,
  isResumable,
  Refused,
  type Rubric,
} from "@t45/contracts/models/Benchmark";
import { runModel } from "@t45/contracts/models/Provider";
import { findStep, stepsOf } from "@t45/contracts/models/Workflow";
import {
  RUN_REPORTING_CAPABILITY_ID,
  REPORTING_CAPABILITY_ID,
} from "@t45/contracts/resources/AgentTools";
import type { ChatId } from "@t45/contracts/models/Chat";
import {
  Benchmarks,
  type ExpectedOutcome,
  type ExpectedOutput,
} from "@t45/contracts/resources/Benchmarks";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { AgentRepository } from "../agents/AgentRepository.ts";
import { apiKeys } from "../agents/ApiKeys.ts";
import { SkillRepository } from "../agents/SkillRepository.ts";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { type CommandLogEntry, CommandLogRepository } from "../persistence/CommandLogRepository.ts";
import { WorkflowRepository } from "../workflows/WorkflowRepository.ts";
import {
  attachmentInputs,
  captureFiles,
  captureOutputChecks,
  captureStepState,
  getCaseDraft,
  getRunStart,
  getStepOutputs,
  historyInput,
  listReachedStepIds,
  loadStepContext,
  readCapturedPages,
  updateCaseOutputs,
  withOutcomeChecks,
  withStepEnding,
  withPinnedRecords,
  withWholeCollections,
} from "./BenchmarkCases.ts";
import {
  getCaseGrading,
  getSampleGrading,
  gradingPrompt,
  parseVerdicts,
} from "./BenchmarkGrading.ts";
import { BenchmarkRepository } from "./BenchmarkRepository.ts";
import {
  BenchmarkSandbox,
  type Candidate,
  type Configuration,
  holdOnFailure,
  makeFailedResult,
  SandboxJob,
  SandboxResult,
} from "./BenchmarkSandbox.ts";

/** An attempt may run each of an automation's phases for as long as one agent's attempt. */
const ATTEMPT_MINUTES_PER_PHASE = 30;

const refuse = (message: string) => new Refused({ message });
/** An automation's phases get their real prompts, so its attempts have no handoff or answer fields. */
const refuseAgentOnly = (
  outputs: ReadonlyArray<ExpectedOutput>,
  handoff: Handoff | undefined,
  outcomes: ReadonlyArray<ExpectedOutcome> = [],
) =>
  handoff !== undefined ||
  outputs.some(({ source }) => source === "answer") ||
  outcomes.some(({ _tag }) => _tag === "answerValue")
    ? Effect.fail(
        refuse(
          "An automation's case checks its workflow step, without a previous phase answer or response fields.",
        ),
      )
    : Effect.void;
const encodeJob = Schema.encodeSync(SandboxJob);
const decodeResult = Schema.decodeUnknownSync(SandboxResult);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const rubricOf = (task: BenchmarkTask) => encodeJson(task.rubric ?? null);
const titleOf = (task: BenchmarkTask, targetName: string | undefined) =>
  targetName ?? task.title ?? "Benchmark";
const distinct = (ids: ReadonlyArray<string>) => ids.length === new Set(ids).size;
const dedupeById = <Item extends { readonly id: string }>(items: ReadonlyArray<Item>) => [
  ...new Map(items.map((item) => [item.id, item])).values(),
];

export const layer = Benchmarks.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const repository = yield* BenchmarkRepository;
    const sandbox = yield* Effect.serviceOption(BenchmarkSandbox);
    const agents = yield* AgentRepository;
    const automations = yield* AutomationRepository;
    const capabilities = yield* CapabilityRepository;
    const skills = yield* SkillRepository;
    const records = yield* CollectionRecordRepository;
    const workflows = yield* WorkflowRepository;
    const chats = yield* ChatRepository;
    const random = yield* SecureRandom.SecureRandom;
    const commandLog = yield* CommandLogRepository;
    /** The runs this process is running, each a fiber a stop interrupts. */
    const running = yield* FiberMap.make<string>();
    /** Logs one of the caller's commands; call it inside the transaction of what it changed. */
    const logCommand = (command: `benchmarks.${string}`, details: CommandLogEntry["details"]) =>
      Effect.flatMap(CurrentActor, ({ id }) =>
        commandLog.append({ command, actorId: id, details }),
      );

    /**
     * An agent starts a run only once none is running: the runner takes attempts one at a time, so
     * a second run only queues behind the first. People may queue runs.
     */
    const refuseAgentWhileRunning = Effect.gen(function* () {
      if ((yield* CurrentActor).chatId !== undefined && (yield* repository.hasRunning))
        return yield* refuse(
          "Another benchmark run is still running. Check its results and start the next once it has finished.",
        );
    });
    /** The person a run acts for: the admin signed in, or the person whose chat's agent asks. */
    const loadInitiator = Effect.gen(function* () {
      const actor = yield* CurrentActor;
      if (actor.grant === undefined) return actor.id;
      const person = actor.grant.chain.find(({ kind }) => kind === "user");
      if (person === undefined)
        return yield* refuse("A benchmark runs for a person, and this chat acts for none.");
      return person.id;
    });
    /** The task as `read` finds it: an edit reads it with `lockTask`, since it saves the whole task. */
    const loadTask = Effect.fnUntraced(function* (
      id: string,
      read: typeof repository.getTask = repository.getTask,
    ) {
      const stored = yield* read(id);
      if (stored === null) return yield* refuse("This benchmark is unavailable.");
      return stored.task;
    });

    const getActiveAgent = Effect.fnUntraced(function* (id: string) {
      const agent = yield* agents.get(id);
      if (agent === null || agent.status !== "active")
        return yield* refuse("An agent is archived or unavailable to you.");
      return agent;
    });

    const loadAgent = Effect.fnUntraced(function* (id: string | undefined) {
      if (id === undefined) return yield* refuse("Choose an agent for this benchmark.");
      const { id: userId } = yield* CurrentActor;
      const agent = yield* getActiveAgent(id);
      if (!canUse(agent, userId))
        return yield* refuse("An agent is archived or unavailable to you.");
      return agent;
    });

    /** The automation with the agent of each phase, every one of which the actor may use. */
    const loadAutomation = Effect.fnUntraced(function* (id: AutomationId) {
      const automation = yield* automations.get(id);
      if (automation === null) return yield* refuse("An automation is archived or unavailable.");
      const phases = yield* Effect.forEach(getPhases(automation), (phase) =>
        Effect.map(loadAgent(phase.agentId), (agent) => ({
          ...(phase.title === undefined ? {} : { title: phase.title }),
          agentId: agent.id,
          agentName: agent.name,
        })),
      );
      return {
        automation,
        summary: {
          id: automation.id,
          title: automation.title,
          phases,
        } satisfies BenchmarkAutomation,
      };
    });

    /** The agents whose recorded runs can become the task's cases. */
    const loadTargetAgentIds = Effect.fnUntraced(function* (task: BenchmarkTask) {
      if (task.automationId === undefined) return [(yield* loadAgent(task.agentId)).id];
      const { summary } = yield* loadAutomation(task.automationId);
      return summary.phases.map(({ agentId }) => agentId);
    });

    /** A run the task's case can come from: its agent's, or its automation's first phase on a step. */
    const loadHistory = Effect.fnUntraced(function* (task: BenchmarkTask, chatId: ChatId) {
      const history = yield* historyInput(yield* loadTargetAgentIds(task), chatId);
      if (
        task.automationId !== undefined &&
        getFirstPhaseAutomationId(history.trigger) !== task.automationId
      )
        return yield* refuse(
          "Record an automation's case from a run of its first phase on a workflow step.",
        );
      return history;
    });

    /** Checks the target names one available agent or automation. */
    const loadTarget = Effect.fnUntraced(function* (target: {
      readonly agentId?: string | undefined;
      readonly automationId?: AutomationId | undefined;
    }) {
      if (target.automationId === undefined) {
        const agent = yield* loadAgent(target.agentId);
        return { agentId: agent.id };
      }
      if (target.agentId !== undefined)
        return yield* refuse("Choose an agent or an automation for this benchmark.");
      yield* loadAutomation(target.automationId);
      return { automationId: target.automationId };
    });

    const loadCase = Effect.fnUntraced(function* (
      taskId: string,
      caseId: string,
      read: typeof repository.getTask = repository.getTask,
    ) {
      const task = yield* loadTask(taskId, read);
      const example = task.cases.find(({ id }) => id === caseId);
      if (example === undefined) return yield* refuse("This case is unavailable.");
      return { task, example };
    });

    /** The agent's setup as an attempt runs it; the caller checks the agent is theirs to run. */
    const loadConfiguration = Effect.fnUntraced(function* (id: string) {
      const agent = yield* getActiveAgent(id);
      const selected = [...(yield* capabilities.listForAgent(id))];
      for (const id of [REPORTING_CAPABILITY_ID, RUN_REPORTING_CAPABILITY_ID]) {
        const capability = yield* capabilities.get(id);
        if (capability !== null && !selected.some((entry) => entry.id === id))
          selected.push(capability);
      }
      return {
        agent,
        capabilities: selected,
        skills: yield* skills.listForAgent(id),
      } satisfies Configuration;
    });

    /** One attempt of a run `checkRun` cleared, for `initiatorId`. */
    const execute = (
      checked: Effect.Success<ReturnType<typeof checkRun>>,
      candidate: Candidate,
      example: BenchmarkCase,
      initiatorId: string,
      model: string,
      collectionIds?: ReadonlyArray<string>,
    ) =>
      Effect.suspend(() => {
        const key = checked.keys.get(model);
        if (key === undefined)
          return Effect.succeed(makeFailedResult("No API key is available for this model."));
        const minutes =
          ATTEMPT_MINUTES_PER_PHASE *
          ("automation" in candidate ? getPhases(candidate.automation.automation).length : 1);
        return checked.sandbox
          .execute(
            encodeJob({
              ...candidate,
              example,
              initiatorId,
              model,
              key: Redacted.value(key),
              ...(collectionIds === undefined ? {} : { collectionIds }),
            }),
          )
          .pipe(
            Effect.map(decodeResult),
            Effect.timeoutOrElse({
              duration: `${minutes} minutes`,
              orElse: () =>
                Effect.succeed(
                  makeFailedResult(`The benchmark attempt exceeded ${minutes} minutes.`),
                ),
            }),
            // T45 lost the attempt itself, as when its Durable Object was reset.
            holdOnFailure,
            // A held attempt says nothing of the candidate, and a run it waits on may have acted. It
            // never runs again by itself: the run ends interrupted, and resuming it tries the attempt
            // again.
            Effect.filterOrElse(
              (result) => result.isHeld !== true,
              () =>
                refuse(
                  "An attempt's run was interrupted before it finished. Resume the run to try it again.",
                ),
            ),
          );
      });

    /** A graders run's cases: the rubric's samples, each a prompt to grade. */
    const getGraderCases = (rubric: Rubric) =>
      rubric.samples.map((sample) => ({
        id: sample.id,
        title: sample.title,
        input: gradingPrompt(
          getSampleGrading(rubric, sample)!,
          sample.input,
          sample.answer,
          sample.records,
        ),
        checks: [],
      }));

    /**
     * The run's candidates as they run now, each one the actor may use: an automation with the
     * setup of each phase's agent, or an agent with its setup, or the one a graders run pinned.
     */
    const loadCandidates = Effect.fnUntraced(function* (
      agentIds: ReadonlyArray<string>,
      automationIds: ReadonlyArray<AutomationId>,
      pinned: ReadonlyArray<Configuration> | null,
    ) {
      const automationCandidates = yield* Effect.forEach(automationIds, (id) =>
        Effect.gen(function* () {
          const { automation, summary } = yield* loadAutomation(id);
          const configurations = yield* Effect.forEach(
            [...new Set(summary.phases.map(({ agentId }) => agentId))],
            loadConfiguration,
          );
          return {
            summary,
            candidate: {
              automation: {
                automation,
                agents: configurations.map(({ agent }) => agent),
                // Agents share most capabilities, whose files together are too large to send for each.
                capabilities: dedupeById(configurations.flatMap((each) => each.capabilities)),
                skills: dedupeById(configurations.flatMap((each) => each.skills)),
              },
            },
          };
        }),
      );
      const configurations = yield* Effect.forEach(agentIds, (id) =>
        Effect.andThen(loadAgent(id), () =>
          pinned === null
            ? loadConfiguration(id)
            : Effect.succeed(pinned.find(({ agent }) => agent.id === id)!),
        ),
      );
      return {
        automations: automationCandidates.map(({ summary }) => summary),
        configurations,
        candidates: new Map<string, Candidate>([
          ...automationCandidates.map(({ summary, candidate }) => [summary.id, candidate] as const),
          ...configurations.map(
            (configuration) => [configuration.agent.id, { configuration }] as const,
          ),
        ]),
      };
    });

    /**
     * What a run needs to go on, read and checked before anything is written, so a refused start
     * or resume changes nothing: its task's cases, its candidates as they are now, each one the
     * actor may run, and a key for each model.
     */
    const checkRun = Effect.fnUntraced(function* (
      run: Pick<BenchmarkRun, "taskId" | "mode" | "caseIds" | "models">,
      candidateIds: {
        readonly agentIds: ReadonlyArray<string>;
        readonly automationIds: ReadonlyArray<AutomationId>;
      },
      pinned: ReadonlyArray<Configuration> | null,
    ) {
      if (sandbox._tag === "None") return yield* refuse("The benchmark runner is unavailable.");
      const stored = yield* repository.getTask(run.taskId);
      if (stored === null) return yield* refuse("This benchmark task is unavailable.");
      const { task, grader } = stored;
      const rubric = task.rubric;
      if (run.mode === "graders" && rubric === undefined)
        return yield* refuse("This task has no rubric.");
      if (run.mode === "candidates" && rubric !== undefined && grader === null)
        return yield* refuse("Benchmark the graders and pin one before scoring candidates.");
      // The pinned grader runs on the cases for the actor, so it is checked as the candidates of
      // the graders run it was pinned from are: one the actor may use, and not archived. Its
      // refusal names it, since the form offers only candidates the actor may use.
      if (run.mode === "candidates" && grader !== null)
        yield* loadAgent(grader.configuration.agent.id).pipe(
          Effect.mapError(() =>
            refuse(
              "The pinned grader is archived or unavailable to you. Benchmark the graders and pin another.",
            ),
          ),
        );
      const cases = new Map<string, BenchmarkCase>(
        (run.mode === "graders" ? getGraderCases(rubric!) : task.cases).map((example) => [
          example.id,
          example,
        ]),
      );
      if (run.caseIds === undefined || run.caseIds.some((caseId) => !cases.has(caseId)))
        return yield* refuse("A case of this run is no longer in its task.");
      const loaded = yield* loadCandidates(
        candidateIds.agentIds,
        candidateIds.automationIds,
        pinned,
      );
      const available = yield* apiKeys(records);
      const keys = new Map<string, Redacted.Redacted<string>>();
      for (const model of new Set([...run.models, ...(grader === null ? [] : [grader.model])])) {
        const choice = runModel([model], available);
        if (choice !== null) keys.set(model, (yield* Random.choice(choice.keys)).secret);
      }
      return { ...loaded, sandbox: sandbox.value, rubric, grader, cases, keys };
    });

    /**
     * Runs the attempts a running run still owes, one at a time, for the admin who started or
     * resumed it, then completes it. A run that can't go on ends interrupted; a stopped one, or one
     * a successor took over, ends where it was.
     */
    const runOwed = (
      run: BenchmarkRun,
      checked: Effect.Success<ReturnType<typeof checkRun>>,
      initiatorId: string,
    ) =>
      Effect.gen(function* () {
        const { rubric, grader } = checked;
        yield* checked.sandbox.wakeWhileRunning;
        yield* FiberMap.run(
          running,
          run.id,
          Effect.gen(function* () {
            for (const { candidateId, model, caseId } of getOwedAttempts(run)) {
              const candidate = checked.candidates.get(candidateId)!;
              const example = checked.cases.get(caseId)!;
              const result = yield* execute(
                checked,
                candidate,
                example,
                initiatorId,
                model,
                run.mode === "candidates" ? rubric?.collectionIds : undefined,
              );
              const checks = [...result.checks];
              let measured = result.measurement;
              let grading = null;
              let gradingTranscript = null;
              const caseGrading =
                rubric === undefined || run.mode === "graders"
                  ? null
                  : getCaseGrading(rubric, example.id);
              if (result.measurement.failure === null && rubric !== undefined) {
                if (run.mode === "graders") {
                  const sample = rubric.samples.find(({ id }) => id === example.id)!;
                  const verdicts = parseVerdicts(getSampleGrading(rubric, sample)!, result.answer);
                  if (verdicts === null) {
                    measured = {
                      ...measured,
                      failure: "The grader returned invalid verdicts.",
                    };
                  } else {
                    checks.push(
                      ...verdicts.map((verdict) => ({
                        label: verdict.label,
                        kind: "criterion" as const,
                        isCorrect: verdict.isCorrect === sample.labels[verdict.id],
                        detail: `Human label: ${sample.labels[verdict.id] ? "correct" : "incorrect"}. Grader: ${verdict.isCorrect ? "correct" : "incorrect"}. ${verdict.reason}`,
                      })),
                    );
                  }
                } else if (grader !== null && caseGrading !== null) {
                  const graded = yield* execute(
                    checked,
                    { configuration: grader.configuration },
                    {
                      id: example.id,
                      title: example.title,
                      input: gradingPrompt(
                        caseGrading,
                        example.input,
                        result.answer,
                        result.records,
                      ),
                      checks: [],
                    },
                    initiatorId,
                    grader.model,
                  );
                  gradingTranscript = graded.transcript;
                  const verdicts =
                    graded.measurement.failure === null
                      ? parseVerdicts(caseGrading, graded.answer)
                      : null;
                  grading =
                    verdicts === null
                      ? {
                          ...graded.measurement,
                          failure:
                            graded.measurement.failure ?? "The grader returned invalid verdicts.",
                        }
                      : graded.measurement;
                  if (verdicts !== null)
                    checks.push(
                      ...verdicts.map((verdict) => ({
                        ...verdict,
                        kind: "criterion" as const,
                        detail: verdict.reason,
                      })),
                    );
                }
              }
              const attempt = {
                caseId: example.id,
                caseTitle: example.title,
                input: example.input,
                ...("resultDescription" in example && example.resultDescription !== undefined
                  ? { resultDescription: example.resultDescription }
                  : {}),
                ...("automation" in candidate
                  ? {
                      agentId: candidate.automation.automation.agentId,
                      automationId: candidate.automation.automation.id,
                    }
                  : { agentId: candidate.configuration.agent.id }),
                ...(result.phases === undefined ? {} : { phases: result.phases }),
                ...(result.outcome === undefined ? {} : { outcome: result.outcome }),
                ...("handoff" in example && example.handoff !== undefined
                  ? { handoff: example.handoff }
                  : {}),
                model,
                candidate: measured,
                grader: grading,
                checks,
              } satisfies Attempt;
              yield* repository.record(run.id, attempt, result.transcript, gradingTranscript);
            }
            yield* repository.finish(run.id, "completed");
          }).pipe(
            // A server that stops leaves the run running, and its next start ends it interrupted. A
            // finalizer would hold that stop up while `finish` waits for the database; this doesn't.
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning("A benchmark run can't go on", { runId: run.id, cause }).pipe(
                  Effect.andThen(repository.finish(run.id, "interrupted")),
                ),
            ),
          ),
        );
      });

    /**
     * The case as a recorded run starts it: the run's input, files and handoff, and a copy of its
     * step when it ran on one, holding the collections the outputs check as `addCase` does. A case
     * made for a step path takes only a run of the step the path is on, and an agent's case a run
     * of the phase it is after, which the case replays.
     */
    const bindRecordedRun = Effect.fnUntraced(function* (
      task: BenchmarkTask,
      example: BenchmarkCase,
      chatId: ChatId,
      outputs: ReadonlyArray<ExpectedOutput>,
    ) {
      if (isRecordedCase(example)) return yield* refuse("The recorded input is fixed.");
      const { input, handoff, trigger } = yield* loadHistory(task, chatId);
      const context =
        trigger.type === "step"
          ? yield* loadStepContext(trigger.automationId, trigger.stepId)
          : undefined;
      if (
        example.stepPath !== undefined &&
        (trigger.type !== "step" ||
          context === undefined ||
          context.workflow.id !== example.stepPath.workflowId ||
          context.step.stepDefinitionId !== example.stepPath.stepId ||
          (task.agentId !== undefined &&
            (trigger.automationId !== example.stepPath.automationId ||
              (trigger.phase ?? 1) !== example.stepPath.phase)))
      )
        return yield* refuse("Choose a run of the step and phase this case's path is on.");
      const files = yield* captureFiles(input.attachments, context);
      return {
        ...Struct.omit(example, ["files", "state", "phase", "handoff"]),
        input: input.text,
        sourceChats: [chatId],
        ...(files.length > 0 ? { files } : {}),
        ...(context === undefined
          ? {}
          : {
              state: yield* captureStepState(context, yield* captureOutputChecks(outputs, context)),
            }),
        ...(handoff === null ? {} : { handoff }),
        ...(trigger.type === "step" && trigger.phase !== undefined ? { phase: trigger.phase } : {}),
      } satisfies BenchmarkCase;
    });

    return Benchmarks.of({
      "benchmarks.create": (target) =>
        Effect.gen(function* () {
          const checked = yield* loadTarget(target);
          const id = yield* random.uuidV4();
          yield* repository
            .insertTask({ id, ...checked, cases: [] })
            .pipe(
              Effect.andThen(logCommand("benchmarks.create", { taskId: id })),
              repository.transaction,
            );
          return id;
        }),
      "benchmarks.update": ({ taskId, ...target }) =>
        Effect.gen(function* () {
          const task = yield* loadTask(taskId, repository.lockTask);
          const checked = yield* loadTarget(target);
          if (
            checked.automationId !== undefined &&
            task.cases.some(
              (example) => example.state?.workflow === undefined && !isAwaitingInputs(example),
            )
          )
            return yield* refuse(
              "An automation runs only on cases recorded on a workflow step. Remove the others first.",
            );
          yield* repository.updateTask({
            ...Struct.omit(task, ["title", "agentId", "automationId"]),
            ...checked,
          });
          yield* logCommand("benchmarks.update", { taskId });
        }).pipe(repository.transaction),
      "benchmarks.delete": ({ taskId }) => repository.remove(taskId),
      "benchmarks.caseSource": ({ taskId, chatId }) =>
        Effect.gen(function* () {
          const task = yield* loadTask(taskId);
          const { input, handoff, trigger } = yield* loadHistory(task, chatId);
          const context =
            trigger.type === "step"
              ? yield* loadStepContext(trigger.automationId, trigger.stepId)
              : null;
          return {
            input: input.text,
            files: input.attachments.map(({ name }) => name),
            handoff,
            ...(context === null
              ? { hasStep: false, stepFields: [], stepValues: {}, collections: [] }
              : { hasStep: true, ...(yield* getStepOutputs(context)) }),
          };
        }),
      "benchmarks.addCase": ({
        taskId,
        title,
        resultDescription,
        source,
        outputs,
        outcomes = [],
        wholeCollectionIds = [],
        handoff,
        capturedPages,
        pinnedRecords = [],
      }) =>
        Effect.gen(function* () {
          if (outputs.length === 0 && outcomes.length === 0)
            return yield* refuse("Add an expected output or outcome.");
          const task = yield* loadTask(taskId, repository.lockTask);
          if (task.automationId !== undefined) yield* refuseAgentOnly(outputs, handoff, outcomes);
          const actor = yield* CurrentActor;
          const history =
            source._tag === "history" ? yield* loadHistory(task, source.chatId) : null;
          const trigger = history?.trigger;
          const context =
            trigger?.type === "step"
              ? yield* loadStepContext(trigger.automationId, trigger.stepId)
              : undefined;
          if (task.automationId !== undefined && context === undefined)
            return yield* refuse("An automation runs only on a case recorded on a workflow step.");
          const checks = yield* withOutcomeChecks(
            yield* captureOutputChecks(outputs, context),
            outcomes,
            context,
          );
          const payload =
            source._tag === "adHoc"
              ? {
                  text: source.input.trim(),
                  attachments: yield* attachmentInputs(source.attachments, actor.id),
                }
              : history?.input;
          if (payload === undefined) return yield* refuse("This run has no saved input.");
          if (payload.text.trim() === "" && payload.attachments.length === 0)
            return yield* refuse("Enter input or attach a file.");
          const files = yield* captureFiles(payload.attachments, context);
          const pages =
            capturedPages === undefined
              ? undefined
              : yield* readCapturedPages(capturedPages, actor.id);
          const state = yield* withPinnedRecords(
            yield* withWholeCollections(
              context === undefined ? undefined : yield* captureStepState(context, checks),
              wholeCollectionIds,
              checks,
              yield* getRunStart(source._tag === "history" ? source.chatId : undefined),
            ),
            pinnedRecords,
            checks,
          );
          const id = yield* random.uuidV4();
          const example = {
            id,
            title,
            input: payload.text,
            resultDescription,
            checks,
            hasCapturedRecordImages: true,
            ...(source._tag === "history" ? { sourceChats: [source.chatId] } : {}),
            ...(files.length > 0 ? { files } : {}),
            ...(state === undefined ? {} : { state }),
            ...(handoff === undefined ? {} : { handoff }),
            ...(pages === undefined ? {} : { capturedPages: pages }),
            ...(trigger?.type === "step" && trigger.phase !== undefined
              ? { phase: trigger.phase }
              : {}),
          } satisfies BenchmarkCase;
          yield* repository.updateTask({ ...task, cases: [...task.cases, example] });
          yield* logCommand("benchmarks.addCase", { taskId, caseId: id });
          return id;
        }).pipe(repository.transaction),
      "benchmarks.addStepCases": ({ taskId, workflowId, stepId }) =>
        Effect.gen(function* () {
          const task = yield* loadTask(taskId, repository.lockTask);
          const latest = (yield* workflows.versions.listForWorkflow(workflowId)).at(-1);
          const step = latest === undefined ? undefined : findStep(stepsOf(latest), stepId)?.step;
          if (step === undefined) return yield* refuse("This step is unavailable.");
          // The automations the step's chart runs, each with its phases as its program runs them.
          const stepAutomations = yield* Effect.forEach(step.automationIds, (id) =>
            Effect.map(automations.get(id), (automation) =>
              automation === null
                ? []
                : [{ id, title: automation.title, phases: getPhases(automation) }],
            ),
          );
          const paths = getStepPaths(stepAutomations.flat(), task);
          if (paths.length === 0)
            return yield* refuse(
              "None of this step's automations runs the benchmark's agent or automation.",
            );
          const pathKey = (
            path: Pick<NonNullable<BenchmarkCase["stepPath"]>, "automationId" | "phase" | "ending">,
          ) => `${path.automationId} ${path.phase} ${path.ending}`;
          const taken = new Set(
            task.cases.flatMap(({ stepPath }) =>
              stepPath?.workflowId === workflowId && stepPath.stepId === stepId
                ? [pathKey(stepPath)]
                : [],
            ),
          );
          const added = yield* Effect.forEach(
            paths.filter((path) => !taken.has(pathKey(path))),
            ({ title, description, ...path }) =>
              Effect.gen(function* () {
                return {
                  id: yield* random.uuidV4(),
                  title,
                  input: "",
                  resultDescription: description,
                  checks: [],
                  stepPath: { workflowId, stepId, ...path },
                } satisfies BenchmarkCase;
              }),
          );
          yield* repository.updateTask({ ...task, cases: [...task.cases, ...added] });
          yield* logCommand("benchmarks.addStepCases", {
            taskId,
            caseIds: added.map(({ id }) => id),
          });
          return added.length;
        }).pipe(repository.transaction),
      "benchmarks.getCase": ({ taskId, caseId }) =>
        Effect.gen(function* () {
          const { example } = yield* loadCase(taskId, caseId);
          return yield* getCaseDraft(example);
        }),
      "benchmarks.updateCase": ({
        taskId,
        caseId,
        revision,
        title,
        resultDescription,
        outputs,
        outcomes,
        wholeCollectionIds,
        handoff,
        capturedPages,
        pinnedRecords,
        recordedRun,
        input,
      }) =>
        Effect.gen(function* () {
          const { task, example } = yield* loadCase(taskId, caseId, repository.lockTask);
          if (task.automationId !== undefined)
            yield* refuseAgentOnly(outputs, handoff ?? undefined, outcomes);
          if (task.automationId !== undefined && input !== undefined)
            return yield* refuse("An automation's case starts from a run recorded on its step.");
          const bound =
            recordedRun === undefined
              ? example
              : yield* bindRecordedRun(task, example, recordedRun, outputs);
          // Binding copies the step afresh; the whole collections and pinned records the case
          // held stay unless the caller replaces them.
          const held = recordedRun === undefined ? undefined : example.state;
          const wholeIds = wholeCollectionIds ?? held?.wholeCollectionIds;
          const pinned = pinnedRecords ?? held?.pinnedRecords;
          const updated = yield* updateCaseOutputs(
            bound,
            outputs,
            recordedRun === undefined ? outcomes : withStepEnding(bound, outcomes),
          );
          const wholeState =
            wholeIds === undefined
              ? updated.state
              : yield* withWholeCollections(
                  updated.state,
                  wholeIds,
                  updated.checks,
                  yield* getRunStart(updated.sourceChats?.[0]),
                );
          const state =
            pinned === undefined
              ? wholeState
              : yield* withPinnedRecords(wholeState, pinned, updated.checks);
          let text = updated.input;
          let files = updated.files ?? [];
          if (input !== undefined) {
            if (isRecordedCase(updated)) return yield* refuse("The recorded input is fixed.");
            const kept = input.keptFiles.flatMap((index) => files.slice(index, index + 1));
            if (kept.length !== input.keptFiles.length)
              return yield* refuse("Some saved case attachments are unavailable.");
            text = input.text.trim();
            if (text === "" && kept.length === 0 && input.attachments.length === 0)
              return yield* refuse("Enter input or attach a file.");
            const actor = yield* CurrentActor;
            const attachments = yield* attachmentInputs(input.attachments, actor.id);
            files = [
              ...kept,
              ...(yield* captureFiles(
                attachments,
                undefined,
                kept.map(({ upload }) => upload),
              )),
            ];
          }
          const savedHandoff = handoff === undefined ? updated.handoff : (handoff ?? undefined);
          const pages =
            capturedPages === undefined
              ? updated.capturedPages
              : capturedPages === null
                ? undefined
                : yield* readCapturedPages(capturedPages, (yield* CurrentActor).id);
          const replacement = {
            ...Struct.omit(updated, [
              "resultDescription",
              "files",
              "state",
              "handoff",
              "capturedPages",
            ]),
            revision: revision + 1,
            title,
            input: text,
            ...(resultDescription === null ? {} : { resultDescription }),
            ...(files.length === 0 ? {} : { files }),
            ...(state === undefined ? {} : { state }),
            ...(savedHandoff === undefined ? {} : { handoff: savedHandoff }),
            ...(pages === undefined ? {} : { capturedPages: pages }),
          } satisfies BenchmarkCase;
          const isSaved = yield* repository.updateCase(
            { ...task, cases: task.cases.map((row) => (row.id === caseId ? replacement : row)) },
            caseId,
            revision,
          );
          if (!isSaved) return yield* refuse("This case was edited. Reload it before saving.");
          yield* logCommand("benchmarks.updateCase", { taskId, caseId });
        }).pipe(repository.transaction),
      "benchmarks.inventory": () =>
        Effect.gen(function* () {
          const tasks = yield* repository.listTasks;
          const actor = yield* CurrentActor;
          const visible = (yield* agents.list).filter((agent) => canUse(agent, actor.id));
          const names = new Map(visible.map(({ id, name }) => [id, name]));
          const targets = visible.filter(({ status }) => status === "active");
          const targetIds = new Set(targets.map(({ id }) => id));
          const automationTargets = (yield* automations.list).flatMap((automation) => {
            const phases = getPhases(automation);
            if (!phases.every(({ agentId }) => targetIds.has(agentId))) return [];
            return [
              {
                id: automation.id,
                title: automation.title,
                phases: phases.map(({ title, agentId }) => ({
                  ...(title === undefined ? {} : { title }),
                  agentId,
                  agentName: names.get(agentId) ?? agentId,
                })),
              } satisfies BenchmarkAutomation,
            ];
          });
          const automationTitles = new Map(automationTargets.map(({ id, title }) => [id, title]));
          // Named as the workflow's latest version names them.
          const stepNames = new Map<string, { workflowName: string; stepName: string } | null>();
          const nameStep = Effect.fnUntraced(function* (step: {
            readonly workflowId: string;
            readonly stepId: string;
          }) {
            const key = `${step.workflowId}\n${step.stepId}`;
            if (!stepNames.has(key)) {
              const workflow = yield* workflows.get(step.workflowId);
              const latest = (yield* workflows.versions.listForWorkflow(step.workflowId)).at(-1);
              const found = latest === undefined ? null : findStep(stepsOf(latest), step.stepId);
              stepNames.set(
                key,
                workflow === null || found === null
                  ? null
                  : { workflowName: workflow.name, stepName: found.step.name },
              );
            }
            const names = stepNames.get(key);
            return names == null ? {} : { step: { ...step, ...names } };
          });
          const runs = (yield* chats.origins.listAutomated).filter(({ agentId }) =>
            targetIds.has(agentId),
          );
          // A run on a step names its ticket and started from the step's work: it shows only to a
          // caller who reaches that step.
          const reachedStepIds = yield* listReachedStepIds(
            runs.flatMap(({ trigger }) => (trigger.type === "step" ? [trigger.stepId] : [])),
          );
          return {
            agents: targets.map(({ id, name }) => ({ id, name })),
            automations: automationTargets,
            tasks: yield* Effect.forEach(tasks, ({ task, grader }) =>
              Effect.gen(function* () {
                const step = getBenchmarkStep(task.cases);
                return {
                  id: task.id,
                  ...(step === null ? {} : yield* nameStep(step)),
                  title: titleOf(
                    task,
                    task.automationId !== undefined
                      ? automationTitles.get(task.automationId)
                      : task.agentId === undefined
                        ? undefined
                        : names.get(task.agentId),
                  ),
                  agentId: task.agentId ?? null,
                  automationId: task.automationId ?? null,
                  cases: task.cases.map((example) => ({
                    id: example.id,
                    title: example.title,
                    isReady: isReady(task, example),
                    isAwaitingInputs: isAwaitingInputs(example),
                    resultDescription: example.resultDescription ?? null,
                    handoffPhase: example.handoff?.phase ?? null,
                    checks: example.checks.map((check) => ({
                      id: encodeJson(check),
                      kind: check._tag,
                      label: check.label,
                      // Outcome checks' labels say what they expect.
                      expected:
                        check._tag === "tool"
                          ? check.input
                          : check._tag === "recordImage"
                            ? "At least one image"
                            : "expected" in check
                              ? (check.expected ?? null)
                              : null,
                    })),
                  })),
                  samples: task.rubric?.samples.map(({ id, title }) => ({ id, title })) ?? [],
                  pinnedGrader:
                    grader === null
                      ? null
                      : { name: grader.configuration.agent.name, model: grader.model },
                };
              }),
            ),
            historicalRuns: runs
              .filter(
                ({ trigger }) => trigger.type !== "step" || reachedStepIds.has(trigger.stepId),
              )
              .map((run) => ({
                chatId: run.chatId,
                agentId: run.agentId,
                firstPhaseAutomationId: getFirstPhaseAutomationId(run.trigger),
                title: run.title ?? names.get(run.agentId) ?? run.agentId,
                startedAt: run.startedAt,
                status: run.status,
                canUseAsCase: run.status !== "running",
              })),
          };
        }),
      "benchmarks.listRuns": () => repository.runs,
      "benchmarks.watchRuns": () => repository.watch,
      "benchmarks.transcript": repository.transcript,
      "benchmarks.pinGrader": ({ runId, agentId, model }) =>
        Effect.gen(function* () {
          const graders = yield* repository.loadGraders(runId);
          const configuration = graders?.configurations.find(({ agent }) => agent.id === agentId);
          if (
            graders?.status !== "completed" ||
            configuration === undefined ||
            !(yield* repository.hasSuccessfulGraders(runId, agentId, model))
          )
            return yield* refuse(
              "Choose a grader that finished scoring every sample in its comparison.",
            );
          // Locked so a rubric replaced at the same time either comes first and refuses the pin,
          // or comes after and unpins it.
          const task = yield* repository.lockTask(graders.run.taskId);
          if (task === null || rubricOf(task.task) !== graders.rubric)
            return yield* refuse("The rubric has changed. Benchmark its graders again.");
          yield* repository.setGrader(task.task.id, { configuration, model });
        }).pipe(repository.transaction),
      "benchmarks.setRubric": ({ taskId, rubric }) =>
        Effect.gen(function* () {
          const task = yield* loadTask(taskId, repository.lockTask);
          if (rubric !== null) {
            const caseIds = new Set(task.cases.map(({ id }) => id));
            const graded = rubric.cases ?? [];
            if (
              !distinct(graded.map(({ caseId }) => caseId)) ||
              graded.some(
                (entry) =>
                  !caseIds.has(entry.caseId) ||
                  !distinct([...rubric.criteria, ...entry.criteria].map(({ id }) => id)),
              )
            )
              return yield* refuse("Grade each case of this task once, with distinct criteria.");
            const unlabeled = rubric.samples.find((sample) => {
              const grading = getSampleGrading(rubric, sample);
              return (
                grading === null ||
                grading.criteria.length === 0 ||
                grading.criteria.length !== Object.keys(sample.labels).length
              );
            });
            if (unlabeled !== undefined)
              return yield* refuse(
                `Label the sample "${unlabeled.title}" only on criteria its case is graded on.`,
              );
          }
          yield* repository.updateTask(
            rubric === null ? Struct.omit(task, ["rubric"]) : { ...task, rubric },
          );
          yield* repository.setGrader(taskId, null);
          yield* logCommand("benchmarks.setRubric", { taskId });
        }).pipe(repository.transaction),
      "benchmarks.resume": ({ runId }) =>
        Effect.gen(function* () {
          yield* refuseAgentWhileRunning;
          const initiatorId = yield* loadInitiator;
          const cannotResume = refuse(
            "Only an interrupted run, or one with failed attempts, can resume.",
          );
          const run = yield* repository.readRun(runId);
          if (run === null || !isResumable(run)) return yield* cannotResume;
          // Its candidates as they are now, each one the admin resuming it may run.
          const graders = run.mode === "graders" ? yield* repository.loadGraders(run.id) : null;
          const checked = yield* checkRun(
            run,
            {
              agentIds: run.agents.map(({ id }) => id),
              automationIds: run.automations?.map(({ id }) => id) ?? [],
            },
            graders?.configurations ?? null,
          );
          const reopened = yield* repository.reopen(runId, initiatorId).pipe(
            Effect.tap((opened) =>
              opened === null
                ? Effect.void
                : logCommand("benchmarks.resume", { taskId: run.taskId, runId }),
            ),
            repository.transaction,
          );
          if (reopened === null) return yield* cannotResume;
          yield* runOwed(reopened, checked, initiatorId);
        }),
      "benchmarks.stop": ({ runId }) =>
        Effect.gen(function* () {
          yield* FiberMap.remove(running, runId);
          if (!(yield* repository.stop(runId)))
            return yield* refuse("Only a running benchmark run can stop.");
        }),
      "benchmarks.start": ({ taskId, mode, caseIds, agentIds, automationIds = [], models }) =>
        Effect.gen(function* () {
          yield* refuseAgentWhileRunning;
          const initiatorId = yield* loadInitiator;
          const stored = yield* repository.getTask(taskId);
          if (stored === null) return yield* refuse("This benchmark task is unavailable.");
          const { task } = stored;
          const rubric = task.rubric;
          if (mode === "graders" && rubric === undefined)
            return yield* refuse("This task has no rubric.");
          if (
            !distinct(agentIds) ||
            !distinct(automationIds) ||
            !distinct(models) ||
            (caseIds !== null && !distinct(caseIds))
          )
            return yield* refuse("Select each agent, model, and case once.");
          const compared = getComparedKind(task, mode);
          const [kept, other] =
            compared === "agents" ? [agentIds, automationIds] : [automationIds, agentIds];
          if (kept.length === 0 || other.length > 0)
            return yield* refuse(
              compared === "agents"
                ? "This benchmark compares agents."
                : "An automation's benchmark compares automations.",
            );
          const cases =
            mode === "graders"
              ? getGraderCases(rubric!)
              : task.cases.filter((example) => isReady(task, example));
          const selected =
            caseIds === null ? cases : cases.filter(({ id }) => caseIds.includes(id));
          if (selected.length === 0 || (caseIds !== null && selected.length !== caseIds.length))
            return yield* refuse("Choose at least one ready case.");
          if (mode === "graders" && selected.length !== cases.length)
            return yield* refuse("Benchmark a grader against every labeled sample.");
          if (
            automationIds.length > 0 &&
            selected.some(
              (example) => !("state" in example) || example.state?.workflow === undefined,
            )
          )
            return yield* refuse("An automation runs only on a case recorded on a workflow step.");
          const checked = yield* checkRun(
            { taskId, mode, caseIds: selected.map(({ id }) => id), models },
            { agentIds, automationIds },
            null,
          );
          const id = yield* random.uuidV4();
          const target = task.agentId === undefined ? null : yield* agents.get(task.agentId);
          const targetAutomation =
            task.automationId === undefined ? null : yield* automations.get(task.automationId);
          const actor = yield* CurrentActor;
          const comparison = {
            id,
            taskId,
            taskTitle: titleOf(
              task,
              targetAutomation?.title ??
                (target !== null && canUse(target, actor.id) ? target.name : undefined),
            )
              .slice(0, 200)
              .trim(),
            mode,
            startedAt: yield* DateTime.now,
            status: "running",
            caseCount: selected.length,
            caseIds: selected.map(({ id }) => id),
            agents: checked.configurations.map(({ agent }) => ({ id: agent.id, name: agent.name })),
            ...(checked.automations.length === 0 ? {} : { automations: checked.automations }),
            models,
            attempts: [],
          } satisfies BenchmarkRun;
          yield* repository
            .begin(
              comparison,
              mode === "graders"
                ? { rubric: rubricOf(task), configurations: checked.configurations }
                : null,
              initiatorId,
            )
            .pipe(
              Effect.andThen(logCommand("benchmarks.start", { taskId, runId: id })),
              repository.transaction,
            );
          yield* runOwed(comparison, checked, initiatorId);
          return id;
        }),
    });
  }),
);
