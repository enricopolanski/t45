/**
 * Runs of automations. A run starts here as an execution of the automation's program, or as a
 * ticket's child on its step; the automation host writes each phase's first message when the chart
 * starts the phase: a run off any step reads its prompt and input; a run on a step reads the step
 * as it is then, written by the workflows that registered for steps.
 */
import { automationRunning } from "@t45/capabilities/automation-running";
import { AgentRunInput } from "@t45/contracts/models/AgentProgram";
import {
  type Automation,
  AutomationId,
  checkSponsor,
  findRunRefusal,
  Paused,
  type RunRefusal,
  runText,
} from "@t45/contracts/models/Automation";
import {
  AutomationCallerInput,
  AutomationRunInput,
  endsRun,
  PhaseRequest,
} from "@t45/contracts/models/AutomationProgram";
import { ChatId, type InputPayload, inputRefusal } from "@t45/contracts/models/Chat";
import type { Trigger } from "@t45/contracts/models/ChatOrigin";
import type { Principal, Scope } from "@t45/contracts/models/Grant";
import type { Failure } from "@t45/contracts/models/Program";
import type { ValueSchema } from "@t45/contracts/models/ValueSchema";
import type { AutomationSkipReason } from "@t45/contracts/models/Workflow";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AgentRepository } from "../agents/AgentRepository.ts";
import * as PromptService from "../chats/PromptService.ts";
import { UserRepository } from "../org/UserRepository.ts";
import { Runtime, type Starter } from "../runtime/Runtime.ts";
import { AutomationRepository } from "./AutomationRepository.ts";

export type StepTrigger = Extract<Trigger, { readonly type: "step" }>;

/** What workflows do for runs on their steps. */
export interface StepRuns {
  /**
   * The first message of a phase on its step, written from the step as it is now, or why the phase
   * can't start there: the run is skipped with it, and its ticket keeps the reason on the step;
   * null when there is no reason to keep, as for a later phase on a step no longer worked.
   */
  readonly phaseMessage: (phase: {
    readonly trigger: StepTrigger;
    readonly phase: number;
    readonly agentId: string;
    readonly prompt: string;
    readonly stepContext: PhaseRequest["stepContext"];
    readonly request: PhaseRequest["request"];
    readonly handoff: PhaseRequest["handoff"];
    readonly resultSchema: ValueSchema | null;
  }) => Effect.Effect<Result.Result<InputPayload, AutomationSkipReason | null>>;
}

const decodeRequest = Schema.decodeUnknownSync(PhaseRequest);
const decodeCallerInput = Schema.decodeUnknownSync(AutomationCallerInput);
const encodeRunInput = Schema.encodeSync(Schema.toCodecJson(AutomationRunInput));
const encodeAgentInput = Schema.encodeSync(Schema.toCodecJson(AgentRunInput));

const refused = (message: string): Result.Result<never, Failure> =>
  Result.fail({ reason: "not_permitted", message });

/** Why a run doesn't start, by why someone it would act for may not run the automation. */
const RUN_REFUSALS = {
  agent_archived: "The automation's agent is archived.",
  not_admin: "An automation starts only when everyone it would act for is an organization admin.",
  agent_unavailable: "An automation starts only when everyone it would act for can use its agent.",
} satisfies Record<RunRefusal, string>;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runtime = yield* Runtime;
  const agents = yield* AgentRepository;
  const automations = yield* AutomationRepository;
  const users = yield* UserRepository;
  let stepRuns: StepRuns | null = null;
  const requireStepRuns = Effect.suspend(() =>
    stepRuns === null
      ? Effect.die(new Error("No workflows serve runs on steps here."))
      : Effect.succeed(stepRuns),
  );

  /** The phase's first message, or why it can't start. */
  const messageOf = (request: PhaseRequest, agentId: string, resultSchema: ValueSchema | null) =>
    Effect.gen(function* (): Effect.fn.Return<Result.Result<InputPayload, Failure>> {
      const { trigger } = request;
      if (trigger.type === "step") {
        const message = yield* (yield* requireStepRuns).phaseMessage({
          trigger,
          phase: request.phase,
          agentId,
          prompt: request.prompt,
          stepContext: request.stepContext,
          request: request.request,
          handoff: request.handoff,
          resultSchema,
        });
        if (Result.isSuccess(message)) return Result.succeed(message.success);
        return Result.fail({
          reason: "not_permitted",
          message: "The phase's agent can't work on this step now.",
          ...(message.failure === null ? {} : { code: message.failure }),
        });
      }
      if ((yield* agents.get(agentId))?.status !== "active")
        return refused(RUN_REFUSALS.agent_archived);
      const message = {
        text: runText(request.prompt, request.text, resultSchema),
        attachments: [],
      };
      const refusal = inputRefusal(message, PromptService.format(message).length);
      return refusal === null
        ? Result.succeed(message)
        : refused(`The run's input can't be sent to its agent (${refusal}).`);
    });

  yield* runtime.registerHost("automation", {
    host: {},
    inputOf: ({ programId, input }) =>
      Effect.gen(function* (): Effect.fn.Return<Result.Result<Schema.Json, Failure>> {
        const request = decodeRequest(input);
        const resultSchema = endsRun(request) ? request.resultSchema : null;
        const message = yield* messageOf(request, programId, resultSchema);
        if (Result.isFailure(message)) return Result.fail(message.failure);
        const { trigger } = request;
        return Result.succeed(
          encodeAgentInput({
            title: request.title,
            // A later phase on a step is listed as that phase of its run.
            origin: {
              kind: "automation",
              trigger:
                trigger.type === "step" && request.phase > 1
                  ? { ...trigger, phase: request.phase }
                  : trigger,
            },
            message: message.success,
            uploader: null,
            resultSchema,
            queue: request.queue,
          }),
        );
      }),
  });

  /**
   * Why `starter` may not start an automation through its protocol; null when it may. Everyone the
   * starting chain acts for must be an organization admin who can use its agent; a running agent
   * besides needs Run automations, for an automation people let agents start. No run starts an
   * automation it runs under.
   */
  const findStartRefusal = (automationId: string, { chain, parent }: Starter) =>
    Effect.gen(function* () {
      const automation = yield* automations.get(AutomationId.make(automationId));
      if (automation === null) return "This automation doesn't exist or is archived.";
      if (chain.some((principal) => principal.kind === "program" && principal.id === automation.id))
        return "A run can't start the automation it runs under.";
      if (parent?.kind === "agent") {
        const caller = yield* agents.get(parent.programId);
        if (caller === null || !caller.capabilities.includes(automationRunning.id))
          return "The agent whose run starts it lacks the Run automations capability.";
        if (!automation.isStartableByAgents)
          return "This automation's settings don't let other agents' runs start it.";
      }
      const agent = yield* agents.get(automation.agentId);
      const people = yield* Effect.forEach(
        chain.filter((principal) => principal.kind === "user"),
        (person) => users.get(person.id),
      );
      // A chain that acts for no one has no admin to run it for.
      const refusal = (people.length === 0 ? [null] : people)
        .map((user) => findRunRefusal(user, agent))
        .find((each) => each !== null);
      return refusal === undefined ? null : RUN_REFUSALS[refusal];
    });

  yield* runtime.registerAccess("automation", {
    ...runtime.defaultAccess,
    findStartRefusal,
    // The run's title and where it comes from are its starter's, never the caller's to say.
    admit: (input, automationId, { chain, parent }) =>
      Effect.gen(function* () {
        const automation = yield* automations.get(AutomationId.make(automationId));
        if (automation === null) return Result.fail("This automation doesn't exist.");
        const person = chain.find((principal) => principal.kind === "user");
        const trigger: Trigger =
          parent === null
            ? {
                type: "manual",
                automationId: automation.id,
                startedByActorId: person?.id ?? "",
              }
            : parent.kind === "agent"
              ? { type: "agent", automationId: automation.id, parentChatId: ChatId.make(parent.id) }
              : { type: "program", automationId: automation.id, executionId: parent.id };
        return Result.succeed<Schema.Json>(
          encodeRunInput({
            title: automation.title,
            trigger,
            text: decodeCallerInput(input).text,
            request: null,
          }),
        );
      }),
  });

  /** Starts a run as a root: for the starter's chain, within its scope. */
  const start = (request: {
    readonly automationId: AutomationId;
    readonly input: AutomationRunInput;
    readonly starter: { readonly chain: ReadonlyArray<Principal>; readonly scope: Scope };
    readonly commandId?: string;
  }) =>
    runtime
      .start({
        programId: request.automationId,
        input: encodeRunInput(request.input),
        starter: request.starter,
        ...(request.commandId === undefined ? {} : { commandId: request.commandId }),
      })
      .pipe(
        Effect.map(({ executionId }) => executionId),
        // An automation's chart has no host effects to refuse it.
        Effect.catchTags({ EffectRefused: Effect.die }),
      );

  /** The admin the automation's schedule or webhook runs for now, or why it is paused. */
  const findSponsor = (automation: Automation) =>
    Effect.gen(function* () {
      const sponsor =
        automation.sponsorUserId === undefined ? null : yield* users.get(automation.sponsorUserId);
      return checkSponsor(sponsor, yield* agents.get(automation.agentId));
    });

  return {
    findStartRefusal,
    registerStepRuns: (registered: StepRuns) =>
      Effect.sync(() => {
        stepRuns = registered;
      }),
    start,
    /** Why the automation's schedule or webhook is paused; null while it runs for its sponsor, or has neither. */
    findPauseReason: (automation: Automation) =>
      automation.schedule === undefined
        ? Effect.succeed(null)
        : Effect.map(findSponsor(automation), (sponsor) =>
            Result.isFailure(sponsor) ? sponsor.failure : null,
          ),
    /**
     * Starts a run of the automation's schedule or webhook as a root, for its sponsor; refused,
     * saying why, while they can't run it.
     */
    startForSponsor: (automation: Automation, input: AutomationRunInput, commandId?: string) =>
      Effect.gen(function* () {
        const sponsor = yield* findSponsor(automation);
        if (Result.isFailure(sponsor)) return yield* new Paused({ reason: sponsor.failure });
        return yield* start({
          automationId: automation.id,
          input,
          starter: { chain: [{ kind: "user", id: sponsor.success.id }], scope: {} },
          ...(commandId === undefined ? {} : { commandId }),
        });
      }),
    /** Whether a run of the automation that started off any step, and under no agent or chart, still goes. */
    isRunningOffSteps: (automationId: AutomationId) =>
      sql<{ readonly found: number }>`SELECT 1 AS found FROM executions
        WHERE program_id = ${automationId} AND status IN ('running', 'closing')
          AND input::jsonb #>> '{trigger,type}' NOT IN ('step', 'agent', 'program')
        LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orDie,
      ),
    /** The newest run a webhook request started with this reference. */
    latestByReference: (reference: string) =>
      sql<{ readonly executionId: string; readonly automationId: AutomationId }>`SELECT
          e.id AS "executionId", e.program_id AS "automationId"
        FROM executions e JOIN programs p ON p.id = e.program_id
        WHERE (e.input::jsonb #>> '{trigger,reference}') = ${reference} AND p.kind = 'automation'
        ORDER BY e.created_at DESC, e.id DESC LIMIT 1`.pipe(
        Effect.map((rows) => rows[0] ?? null),
        Effect.orDie,
      ),
  };
});

export class AutomationRuns extends Context.Service<AutomationRuns, Effect.Success<typeof make>>()(
  "t45/automations/AutomationRuns",
) {}
export const layer = Layer.effect(AutomationRuns, make);
