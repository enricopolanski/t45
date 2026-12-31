import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { ChartAutomation } from "../models/ChartAutomation.ts";
import { ChatId, Refused as ChatRefused, Report } from "../models/Chat.ts";
import { PhaseNumber, RunStatus } from "../models/ChatOrigin.ts";
import { StringId } from "../models/primitives.ts";
import {
  Refused as AutomationRefused,
  Automation,
  AutomationId,
  Phase,
} from "../models/Automation.ts";
import { AccessDenied, AdminOnly } from "../auth/Authorization.ts";
import { NotFound } from "./errors.ts";

const Settings = Struct.pick(Automation.fields, [
  "title",
  "prompt",
  "agentId",
  "stepContext",
  "firstPhaseTitle",
  "nextPhases",
  "schedule",
  "isStartableByAgents",
  "resultSchema",
  "runQueue",
]);
const Errors = Schema.Union([AutomationRefused, NotFound, AccessDenied]);

export const AutomationRun = Schema.Struct({
  /** The chat it runs in. */
  chatId: ChatId,
  /** The step it ran on; null for a run started from settings. */
  stepId: Schema.NullOr(StringId),
  /** Null when its schedule or webhook started it. */
  ranBy: Schema.NullOr(StringId),
  /** Whether entering its step started it, rather than a member. */
  isAutomatic: Schema.Boolean,
  /** Which of its automation's phases it ran, from 1. */
  phase: PhaseNumber,
  /** The run whose agent started it; null when nothing but a person, step or schedule did. */
  parentChatId: Schema.NullOr(ChatId),
  startedAt: Schema.DateTimeUtcFromString,
  /** Null while it runs. */
  endedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  status: RunStatus,
  latestReport: Schema.NullOr(Report),
  /** The step's ticket title and actions when the viewer sees it; omitted otherwise. */
  step: Schema.optionalKey(
    Schema.Struct({
      ticketTitle: Schema.String,
      canRun: Schema.Boolean,
      canStop: Schema.Boolean,
    }),
  ),
});
export type AutomationRun = typeof AutomationRun.Type;

export const AutomationSummary = Schema.Struct({
  ...Automation.fields,
  /** Newest first. */
  runs: Schema.Array(AutomationRun),
});
export type AutomationSummary = typeof AutomationSummary.Type;

/** An agent-started run as it stands; report and answer stay null while it runs. */
const RunForAgentResult = Schema.Struct({
  chatId: ChatId,
  status: RunStatus,
  /** What the run's report says, if it wrote one. */
  report: Schema.NullOr(Schema.String),
  /** The run's final answer, if it gave one. */
  answer: Schema.NullOr(Schema.String),
  /** What the run returned with run_return_result, when its automation asks for a result. */
  result: Schema.NullOr(Schema.Json),
});

export const Automations = RpcGroup.make(
  Rpc.make("list", { success: Schema.Array(AutomationSummary) }),
  Rpc.make("watch", { success: Schema.Array(AutomationSummary), stream: true }),
  Rpc.make("create", {
    payload: Settings,
    success: Automation,
    error: Schema.Union([AutomationRefused, AccessDenied]),
  }),
  Rpc.make("runNow", {
    payload: { id: AutomationId },
    error: Schema.Union([AutomationRefused, ChatRefused, NotFound, AccessDenied]),
  }),
  Rpc.make("update", {
    payload: { id: AutomationId, ...Settings },
    success: Automation,
    error: Errors,
  }),
  /** For good: it starts no new run; a run under way finishes. */
  Rpc.make("archive", { payload: { id: AutomationId }, error: NotFound }),
)
  // Middleware applies only to existing RPCs; adding listForSteps afterward keeps it member-accessible.
  .middleware(AdminOnly)
  .add(
    /** The caller's automations for the steps of a workflow, and every statechart. */
    Rpc.make("listForSteps", {
      success: Schema.Array(
        Schema.Union([
          Schema.Struct({
            kind: Schema.Literal("agent"),
            ...Struct.pick(Automation.fields, [
              "id",
              "title",
              "prompt",
              "agentId",
              "firstPhaseTitle",
            ]),
            /** The phases after the first, by name only. */
            nextPhases: Schema.Array(Schema.Struct(Struct.pick(Phase.fields, ["title"]))),
          }),
          Schema.Struct({
            kind: Schema.Literal("statechart"),
            ...Struct.pick(ChartAutomation.fields, ["id", "title"]),
          }),
        ]),
      ),
      error: AccessDenied,
    }),
    /** For a running chat's agent with the "Run automations" capability, in a run no agent started. */
    Rpc.make("listStartable", {
      success: Schema.Array(
        Schema.Struct(Struct.pick(Automation.fields, ["id", "title", "prompt", "resultSchema"])),
      ),
      error: AccessDenied,
    }),
    /**
     * Starts the automation's run with the input after its prompt, and answers once it ends, or
     * still running after a while: then `waitForRun` waits on.
     */
    Rpc.make("runForAgent", {
      payload: { automationId: AutomationId, input: Schema.String },
      success: RunForAgentResult,
      error: Schema.Union([AutomationRefused, ChatRefused, NotFound, AccessDenied]),
    }),
    /** Waits on a run the caller's chat started, as `runForAgent` does. */
    Rpc.make("waitForRun", {
      payload: { chatId: ChatId },
      success: RunForAgentResult,
      error: NotFound,
    }),
    /**
     * Waits on the newest run a webhook request started with this reference, of an automation the
     * caller may start, as `runForAgent` does. While no such run exists it waits for one as long,
     * then answers null.
     */
    Rpc.make("waitForReference", {
      payload: { reference: Schema.String },
      success: Schema.NullOr(RunForAgentResult),
      error: AccessDenied,
    }),
  )
  .prefix("automations.");
