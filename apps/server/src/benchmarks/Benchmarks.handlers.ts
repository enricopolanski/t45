import { canUse } from "@t45/contracts/models/Agent";
import { Authorization, CurrentActor } from "@t45/contracts/auth/Authorization";
import {
  type Attempt,
  type BenchmarkCase,
  type BenchmarkRun,
  type BenchmarkTask,
  type Check,
  isReady,
  Refused,
} from "@t45/contracts/models/Benchmark";
import type { AutomationId } from "@t45/contracts/models/Automation";
import { runModel } from "@t45/contracts/models/Provider";
import {
  RUN_REPORTING_CAPABILITY_ID,
  REPORTING_CAPABILITY_ID,
} from "@t45/contracts/resources/AgentTools";
import { Benchmarks } from "@t45/contracts/resources/Benchmarks";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
import {
  attachmentInputs,
  captureFiles,
  captureStepState,
  expectedStepField,
  historyInput,
  loadStepContext,
} from "./BenchmarkCases.ts";
import { gradingPrompt, parseVerdicts } from "./BenchmarkGrading.ts";
import { BenchmarkRepository } from "./BenchmarkRepository.ts";
import {
  BenchmarkSandbox,
  type Configuration,
  SandboxJob,
  SandboxResult,
} from "./BenchmarkSandbox.ts";

const refuse = (message: string) => new Refused({ message });
const encodeJob = Schema.encodeSync(SandboxJob);
const decodeResult = Schema.decodeUnknownSync(SandboxResult);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const rubricOf = (task: BenchmarkTask) => encodeJson(task.rubric ?? null);
const titleOf = (task: BenchmarkTask, automationTitle: string | undefined) =>
  automationTitle ?? task.title ?? "Benchmark";
const distinct = (ids: ReadonlyArray<string>) => ids.length === new Set(ids).size;
const failed = (failure: string): SandboxResult => ({
  measurement: { model: null, cost: 0, elapsedMs: 0, failure },
  answer: "",
  transcript: "[]",
  checks: [],
});

export const layer = Benchmarks.middleware(Authorization).toLayer(
  Effect.gen(function* () {
    const repository = yield* BenchmarkRepository;
    const sandbox = yield* Effect.serviceOption(BenchmarkSandbox);
    const agents = yield* AgentRepository;
    const capabilities = yield* CapabilityRepository;
    const skills = yield* SkillRepository;
    const records = yield* CollectionRecordRepository;
    const automations = yield* AutomationRepository;
    const chats = yield* ChatRepository;
    const crypto = yield* Crypto.Crypto;
    const scope = yield* Effect.scope;

    const loadTask = Effect.fnUntraced(function* (id: string) {
      const stored = yield* repository.getTask(id);
      if (stored === null) return yield* refuse("This benchmark is unavailable.");
      return stored.task;
    });

    const loadAutomation = Effect.fnUntraced(function* (id: AutomationId | undefined) {
      if (id === undefined) return yield* refuse("Choose an automation for this benchmark.");
      const automation = yield* automations.get(id);
      if (automation === null) return yield* refuse("Choose an available automation.");
      return automation;
    });

    const loadConfiguration = Effect.fnUntraced(function* (id: string, userId: string) {
      const agent = yield* agents.get(id);
      if (agent === null || agent.status !== "active" || !canUse(agent, userId))
        return yield* refuse("An agent is archived or unavailable to you.");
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

    const execute = (
      configuration: Configuration,
      example: BenchmarkCase,
      model: string,
      key: Redacted.Redacted<string> | undefined,
    ) =>
      Effect.suspend(() => {
        if (sandbox._tag === "None")
          return Effect.succeed(failed("The benchmark runner is unavailable."));
        if (key === undefined)
          return Effect.succeed(failed("No API key is available for this model."));
        return sandbox.value
          .execute(encodeJob({ configuration, example, model, key: Redacted.value(key) }))
          .pipe(
            Effect.map(decodeResult),
            Effect.timeoutOrElse({
              duration: "30 minutes",
              orElse: () => Effect.succeed(failed("The benchmark attempt exceeded 30 minutes.")),
            }),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              () =>
                Effect.succeed(
                  failed(
                    "The isolated instance could not run this case. Check the starting state and runner configuration.",
                  ),
                ),
            ),
          );
      });

    return Benchmarks.of({
      "benchmarks.create": ({ automationId }) =>
        Effect.gen(function* () {
          yield* loadAutomation(automationId);
          const id = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
          yield* repository.insertTask({ id, automationId, cases: [] });
          return id;
        }),
      "benchmarks.update": ({ taskId, automationId }) =>
        Effect.gen(function* () {
          const task = yield* loadTask(taskId);
          if (
            task.cases.length > 0 &&
            task.automationId !== undefined &&
            task.automationId !== automationId
          )
            return yield* refuse("Cases belong to the automation they were created for.");
          yield* loadAutomation(automationId);
          yield* repository.updateTask({ ...Struct.omit(task, ["title"]), automationId });
        }).pipe(repository.transaction),
      "benchmarks.delete": ({ taskId }) => repository.remove(taskId),
      "benchmarks.caseSource": ({ taskId, chatId }) =>
        Effect.gen(function* () {
          const task = yield* loadTask(taskId);
          const automation = yield* loadAutomation(task.automationId);
          const { input, trigger } = yield* historyInput(automation.id, chatId);
          const context =
            trigger.type === "step" ? yield* loadStepContext(automation.id, trigger.stepId) : null;
          return {
            input: input.text,
            files: input.attachments.map(({ name }) => name),
            stepFields: context?.definition.fields.map(({ id, label }) => ({ id, label })) ?? [],
          };
        }),
      "benchmarks.addCase": ({ taskId, title, resultDescription, source, outputs }) =>
        Effect.gen(function* () {
          const task = yield* loadTask(taskId);
          const automation = yield* loadAutomation(task.automationId);
          const actor = yield* CurrentActor;
          if (!distinct(outputs.map(({ source, fieldId }) => `${source}:${fieldId}`)))
            return yield* refuse("Choose each output field once.");
          const history =
            source._tag === "history" ? yield* historyInput(automation.id, source.chatId) : null;
          const trigger = history?.trigger;
          const context =
            trigger?.type === "step"
              ? yield* loadStepContext(automation.id, trigger.stepId)
              : undefined;
          const checks: Array<Check> = [];
          for (const { source, fieldId, expected } of outputs) {
            if (source === "answer") {
              checks.push({
                _tag: "answerField",
                label: fieldId.slice(0, 200).trim(),
                fieldId,
                expected,
              });
              continue;
            }
            const field = context === undefined ? undefined : expectedStepField(context, fieldId);
            if (context === undefined || field === undefined)
              return yield* refuse("Choose an output field from this workflow step.");
            checks.push({
              _tag: "stepField",
              label: field.label.slice(0, 200).trim(),
              fieldId,
              expected,
              ticketId: context.ticket.id,
              stepId: context.step.id,
            });
          }
          const checkedFields = checks.flatMap((check) =>
            check._tag === "stepField" ? [check.fieldId] : [],
          );
          const payload =
            source._tag === "adHoc"
              ? {
                  text: [automation.prompt, source.input].filter(Boolean).join("\n\n"),
                  attachments: yield* attachmentInputs(source.attachments, actor.id),
                }
              : history?.input;
          if (payload === undefined) return yield* refuse("This run has no saved input.");
          const files = yield* captureFiles(payload.attachments, context);
          const state =
            context === undefined ? undefined : yield* captureStepState(context, checkedFields);
          const id = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
          const example = {
            id,
            title,
            automationId: automation.id,
            input: payload.text,
            resultDescription,
            checks,
            ...(source._tag === "history" ? { sourceChats: [source.chatId] } : {}),
            ...(files.length > 0 ? { files } : {}),
            ...(state === undefined ? {} : { state }),
            ...(trigger?.type === "step" && trigger.phase !== undefined
              ? { phase: trigger.phase }
              : {}),
          } satisfies BenchmarkCase;
          yield* repository.updateTask({ ...task, cases: [...task.cases, example] });
          return id;
        }).pipe(repository.transaction),
      "benchmarks.inventory": () =>
        Effect.gen(function* () {
          const tasks = yield* repository.listTasks;
          const targets = yield* automations.list;
          const names = new Map(targets.map((automation) => [automation.id, automation.title]));
          const archivedIds = new Set(
            tasks.flatMap(({ task }) =>
              task.automationId !== undefined && !names.has(task.automationId)
                ? [task.automationId]
                : [],
            ),
          );
          for (const { id, title } of yield* automations.listByIds([...archivedIds]))
            names.set(id, title);
          return {
            automations: targets.map(({ id, title, agentId }) => ({ id, title, agentId })),
            tasks: tasks.map(({ task, grader }) => ({
              id: task.id,
              title: titleOf(
                task,
                task.automationId === undefined ? undefined : names.get(task.automationId),
              ),
              automationId: task.automationId ?? null,
              cases: task.cases.map((example) => ({
                id: example.id,
                title: example.title,
                isReady: isReady(task, example),
                resultDescription: example.resultDescription ?? null,
                checks: example.checks.map((check) => ({
                  id: encodeJson(check),
                  label: check.label,
                  expected: check._tag === "tool" ? check.input : check.expected,
                })),
              })),
              samples: task.rubric?.samples.map(({ id, title }) => ({ id, title })) ?? [],
              pinnedGrader:
                grader === null
                  ? null
                  : { name: grader.configuration.agent.name, model: grader.model },
            })),
            historicalRuns: (yield* chats.origins.listAutomated).map((run) => ({
              chatId: run.chatId,
              automationId: run.trigger.automationId,
              title: run.title ?? names.get(run.trigger.automationId) ?? run.trigger.automationId,
              startedAt: run.startedAt,
              status: run.status,
              canUseAsCase: run.status !== "running",
            })),
          };
        }),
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
          const task = yield* repository.getTask(graders.run.taskId);
          if (task === null || rubricOf(task.task) !== graders.rubric)
            return yield* refuse("The rubric has changed. Benchmark its graders again.");
          yield* repository.setGrader(task.task.id, { configuration, model });
        }).pipe(repository.transaction),
      "benchmarks.start": ({ taskId, mode, caseIds, agentIds, models }) =>
        Effect.gen(function* () {
          if (sandbox._tag === "None") return yield* refuse("The benchmark runner is unavailable.");
          const stored = yield* repository.getTask(taskId);
          if (stored === null) return yield* refuse("This benchmark task is unavailable.");
          const { task, grader } = stored;
          const rubric = task.rubric;
          if (mode === "graders" && rubric === undefined)
            return yield* refuse("This task has no rubric.");
          if (mode === "candidates" && rubric !== undefined && grader === null)
            return yield* refuse("Benchmark the graders and pin one before scoring candidates.");
          if (!distinct(agentIds) || !distinct(models) || (caseIds !== null && !distinct(caseIds)))
            return yield* refuse("Select each agent, model, and case once.");
          const cases =
            mode === "graders"
              ? (rubric?.samples ?? []).map((sample) => ({
                  id: sample.id,
                  title: sample.title,
                  input: gradingPrompt(rubric!, sample.input, sample.answer),
                  checks: [],
                }))
              : task.cases.filter((example) => isReady(task, example));
          const selected =
            caseIds === null ? cases : cases.filter(({ id }) => caseIds.includes(id));
          if (selected.length === 0 || (caseIds !== null && selected.length !== caseIds.length))
            return yield* refuse("Choose at least one ready case.");
          if (mode === "graders" && selected.length !== cases.length)
            return yield* refuse("Benchmark a grader against every labeled sample.");
          const user = yield* CurrentActor;
          const configurations = yield* Effect.forEach(agentIds, (id) =>
            loadConfiguration(id, user.id),
          );
          const available = yield* apiKeys(records);
          const keys = new Map<string, Redacted.Redacted<string>>();
          for (const model of new Set([...models, ...(grader === null ? [] : [grader.model])])) {
            const choice = runModel([model], available);
            if (choice !== null) keys.set(model, (yield* Random.choice(choice.keys)).secret);
          }
          const id = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
          const [target] = yield* automations.listByIds(
            task.automationId === undefined ? [] : [task.automationId],
          );
          const comparison = {
            id,
            taskId,
            taskTitle: titleOf(task, target?.title),
            mode,
            startedAt: yield* DateTime.now,
            status: "running",
            caseCount: selected.length,
            agents: configurations.map(({ agent }) => ({ id: agent.id, name: agent.name })),
            models,
            attempts: [],
          } satisfies BenchmarkRun;
          yield* sandbox.value.wakeWhileRunning;
          yield* repository.begin(
            comparison,
            mode === "graders" ? { rubric: rubricOf(task), configurations } : null,
          );
          yield* Effect.gen(function* () {
            for (const configuration of configurations)
              for (const model of models)
                for (const example of selected) {
                  const result = yield* execute(configuration, example, model, keys.get(model));
                  const checks = [...result.checks];
                  let candidate = result.measurement;
                  let grading = null;
                  let gradingTranscript = null;
                  if (result.measurement.failure === null && rubric !== undefined) {
                    if (mode === "graders") {
                      const verdicts = parseVerdicts(rubric, result.answer);
                      const sample = rubric.samples.find(({ id }) => id === example.id)!;
                      if (verdicts === null) {
                        candidate = {
                          ...candidate,
                          failure: "The grader returned invalid verdicts.",
                        };
                      } else {
                        checks.push(
                          ...verdicts.map((verdict) => ({
                            label: verdict.label,
                            isCorrect: verdict.isCorrect === sample.labels[verdict.id],
                            detail: `Human label: ${sample.labels[verdict.id] ? "correct" : "incorrect"}. Grader: ${verdict.isCorrect ? "correct" : "incorrect"}. ${verdict.reason}`,
                          })),
                        );
                      }
                    } else if (grader !== null) {
                      const graded = yield* execute(
                        grader.configuration,
                        {
                          id: example.id,
                          title: example.title,
                          input: gradingPrompt(rubric, example.input, result.answer),
                          checks: [],
                        },
                        grader.model,
                        keys.get(grader.model),
                      );
                      gradingTranscript = graded.transcript;
                      const verdicts =
                        graded.measurement.failure === null
                          ? parseVerdicts(rubric, graded.answer)
                          : null;
                      grading =
                        verdicts === null
                          ? {
                              ...graded.measurement,
                              failure:
                                graded.measurement.failure ??
                                "The grader returned invalid verdicts.",
                            }
                          : graded.measurement;
                      if (verdicts !== null)
                        checks.push(
                          ...verdicts.map((verdict) => ({
                            ...verdict,
                            detail: verdict.reason,
                          })),
                        );
                    }
                  }
                  const attempt = {
                    caseId: example.id,
                    caseTitle: example.title,
                    ...("resultDescription" in example && example.resultDescription !== undefined
                      ? { resultDescription: example.resultDescription }
                      : {}),
                    agentId: configuration.agent.id,
                    model,
                    candidate,
                    grader: grading,
                    checks,
                  } satisfies Attempt;
                  yield* repository.record(id, attempt, result.transcript, gradingTranscript);
                }
            yield* repository.finish(id, "completed");
          }).pipe(
            Effect.onExit((exit) =>
              exit._tag === "Failure" ? repository.finish(id, "interrupted") : Effect.void,
            ),
            Effect.forkIn(scope),
          );
          return id;
        }),
    });
  }),
);
