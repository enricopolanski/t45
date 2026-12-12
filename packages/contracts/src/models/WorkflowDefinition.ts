import * as Schema from "effect/Schema";
import { AutomationId } from "./Automation.ts";
import { ProgramEvent } from "./Program.ts";
import { ValueSchema } from "./Protocol.ts";
import { StringId, TrimmedNonEmptyString } from "./primitives.ts";

export const WorkflowMessage = Schema.Struct({ type: TrimmedNonEmptyString, data: Schema.Json });
export type WorkflowMessage = typeof WorkflowMessage.Type;

const Condition = Schema.Union([
  Schema.Struct({ field: TrimmedNonEmptyString, equals: Schema.Json }),
  Schema.Struct({ property: TrimmedNonEmptyString, equals: Schema.Json }),
]);

/** Participant messages have a separate namespace from trusted run outcomes and edits. */
const Trigger = Schema.Union([
  Schema.Literals(["complete", "changed", "calculated", "confirmed", "joined"]),
  Schema.Struct({ message: TrimmedNonEmptyString, schema: Schema.optionalKey(ValueSchema) }),
  Schema.Struct({
    slot: TrimmedNonEmptyString,
    outcome: Schema.Literals(["completed", "failed", "stopped"]),
  }),
  Schema.Struct({ slot: TrimmedNonEmptyString, emitted: TrimmedNonEmptyString }),
]);

/** An invocation can read exactly the data exposed in the view where it starts. */
const Binding = Schema.Union([
  Schema.Struct({ value: Schema.Json }),
  Schema.Struct({ field: TrimmedNonEmptyString }),
  Schema.Struct({ fields: Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString) }),
  Schema.Struct({ from: Schema.Literal("message") }),
]);
export type Binding = typeof Binding.Type;

export const WorkflowTransition = Schema.Struct({
  on: Trigger,
  guard: Schema.optionalKey(Condition),
  /** Absent stays in place. Null finishes the region, or the ticket at the top level. */
  target: Schema.optionalKey(Schema.NullOr(StringId)),
  history: Schema.optionalKey(Schema.Boolean),
  stop: Schema.optionalKey(TrimmedNonEmptyString),
  send: Schema.optionalKey(
    Schema.Struct({
      slot: TrimmedNonEmptyString,
      event: ProgramEvent.fields.type,
      data: Binding,
    }),
  ),
});
export type WorkflowTransition = typeof WorkflowTransition.Type;

const WorkflowProgram = Schema.Struct({
  slot: TrimmedNonEmptyString,
  programId: TrimmedNonEmptyString,
  input: Schema.optionalKey(Binding),
  /** A spawned program belongs to the ticket. An invocation belongs to this visit. */
  isSpawned: Schema.optionalKey(Schema.Boolean),
});

/**
 * What starts an automation attached to a step: a member on demand, or also each ticket entering
 * the step, the step's entry automations all finishing well, or a person's comment on the step
 * that mentions it as `@` and its title.
 */
export const AutomationTrigger = Schema.Literals([
  "on_demand",
  "step_entry",
  "entry_automations_finished",
  "mention",
]);
export type AutomationTrigger = typeof AutomationTrigger.Type;

export const WorkflowState = Schema.Struct({
  viewId: StringId,
  /** Each region starts in its first state. Regions work in parallel. */
  regions: Schema.optionalKey(Schema.Array(Schema.NonEmptyArray(StringId))),
  transitions: Schema.Array(WorkflowTransition),
  programs: Schema.optionalKey(Schema.Array(WorkflowProgram)),
  automations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        automationId: AutomationId,
        trigger: AutomationTrigger,
      }),
    ),
  ),
});
export type WorkflowState = typeof WorkflowState.Type;

export const WorkflowChart = Schema.Struct({
  initial: StringId,
  states: Schema.NonEmptyArray(WorkflowState),
});
export type WorkflowChart = typeof WorkflowChart.Type;

export const automationTriggerOf = (
  chart: WorkflowChart | undefined,
  viewId: string,
  automationId: string,
): AutomationTrigger =>
  chart?.states
    .find((state) => state.viewId === viewId)
    ?.automations?.find((entry) => entry.automationId === automationId)?.trigger ?? "on_demand";
