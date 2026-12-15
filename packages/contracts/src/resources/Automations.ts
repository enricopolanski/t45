import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { ChatId, Report } from "../models/Chat.ts";
import { PhaseNumber, RunStatus } from "../models/ChatOrigin.ts";
import { StringId } from "../models/primitives.ts";
import {
  Refused as AutomationRefused,
  Automation,
  AutomationId,
  PauseReason,
  Phase,
} from "../models/Automation.ts";
import { AccessDenied, AdminOnly } from "../auth/Authorization.ts";
import { NotFound } from "./errors.ts";
import { ExecutionOutcome } from "./Programs.ts";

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
  /** Why its schedule or webhook waits for an admin to take it over; null while it runs. */
  pauseReason: Schema.NullOr(PauseReason),
  /** Newest first. */
  runs: Schema.Array(AutomationRun),
});
export type AutomationSummary = typeof AutomationSummary.Type;

export const Automations = RpcGroup.make(
  Rpc.make("list", { success: Schema.Array(AutomationSummary) }),
  Rpc.make("watch", { success: Schema.Array(AutomationSummary), stream: true }),
  Rpc.make("create", {
    payload: Settings,
    success: Automation,
    error: Schema.Union([AutomationRefused, AccessDenied]),
  }),
  Rpc.make("update", {
    payload: { id: AutomationId, ...Settings },
    success: Automation,
    error: Errors,
  }),
  /**
   * Its schedule or webhook runs for the caller from now on, as if they had set it up: a webhook
   * gets a new URL, and the old one stops working.
   */
  Rpc.make("takeOver", { payload: { id: AutomationId }, success: Automation, error: Errors }),
  /** For good: it starts no new run; a run under way finishes. */
  Rpc.make("archive", { payload: { id: AutomationId }, error: NotFound }),
)
  // Middleware applies only to existing RPCs; adding listForSteps afterward keeps it member-accessible.
  .middleware(AdminOnly)
  .add(
    Rpc.make("listForSteps", {
      success: Schema.Array(
        Schema.Struct({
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
      ),
      error: AccessDenied,
    }),
    /** For a running chat's agent with the "Run automations" capability: what `programs.start` takes. */
    Rpc.make("listStartable", {
      success: Schema.Array(
        Schema.Struct(Struct.pick(Automation.fields, ["id", "title", "prompt", "resultSchema"])),
      ),
      error: AccessDenied,
    }),
    /**
     * The newest run a webhook request started with this reference, of an automation the caller
     * may start, once it ends or as it stands after a while. While none exists it waits a while
     * for one, then answers null.
     */
    Rpc.make("waitForReference", {
      payload: { reference: Schema.String },
      success: Schema.NullOr(ExecutionOutcome),
      error: AccessDenied,
    }),
  )
  .prefix("automations.");
