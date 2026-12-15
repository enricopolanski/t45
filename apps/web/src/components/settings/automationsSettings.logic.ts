import type { Agent } from "@t45/contracts/models/Agent";
import {
  type Phase,
  type RunQueue,
  Schedule,
  type StepContext,
} from "@t45/contracts/models/Automation";
import type { Role } from "@t45/contracts/models/User";
import { ValueSchema } from "@t45/contracts/models/ValueSchema";
import * as Schema from "effect/Schema";

import type { ApiInput } from "../../rpc/api";

export interface DraftState {
  readonly title: string;
  readonly prompt: string;
  readonly stepContext?: StepContext;
  /** The agent each run talks to; null until one is picked. */
  readonly agentId: Agent["id"] | null;
  readonly firstPhaseTitle?: string;
  /** The phases after the first, each with its agent, null until one is picked. */
  readonly nextPhases?: ReadonlyArray<DraftPhase>;
  readonly when: WhenDraft;
  /** What it reaches when it runs by itself. */
  readonly role: Role;
  readonly isStartableByAgents?: boolean;
  /** The JSON Schema of each run's result, as the form's JSON text; empty for none. */
  readonly resultSchemaText?: string;
  /** The run queue's name, empty for none, and how many of its runs run at once, as typed. */
  readonly runQueueName?: string;
  readonly runQueueMaxRuns?: string;
}

/** How the automation runs by itself, as the form edits it. */
export interface WhenDraft {
  readonly type: "never" | Schedule["type"];
  readonly intervalMinutes: string;
  readonly timeOfDay: string;
  /** From 0 (Sunday) to 6 (Saturday). */
  readonly weekdays: ReadonlyArray<number>;
  /** The clock a saved time of day runs on, until its time or days change; null for this browser's. */
  readonly timeZone: string | null;
}

const NEVER: WhenDraft = {
  type: "never",
  intervalMinutes: "30",
  timeOfDay: "09:00",
  weekdays: [1, 2, 3, 4, 5],
  timeZone: null,
};

const whenOf = (schedule: Schedule | undefined): WhenDraft =>
  schedule === undefined
    ? NEVER
    : schedule.type === "interval"
      ? { ...NEVER, type: "interval", intervalMinutes: String(schedule.everyMs / 60_000) }
      : schedule.type === "daily"
        ? {
            ...NEVER,
            type: "daily",
            timeOfDay: schedule.timeOfDay,
            weekdays: schedule.weekdays,
            timeZone: schedule.timeZone,
          }
        : { ...NEVER, type: "webhook" };

/** A daily schedule runs on the clock of the browser its time and days were set from. */
const scheduleOf = (when: WhenDraft): unknown =>
  when.type === "never"
    ? undefined
    : when.type === "interval"
      ? { type: "interval", everyMs: Math.round(Number(when.intervalMinutes) * 60_000) }
      : when.type === "daily"
        ? {
            type: "daily",
            timeOfDay: when.timeOfDay,
            timeZone: when.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
            weekdays: when.weekdays.toSorted((left, right) => left - right),
          }
        : { type: "webhook" };

const isSchedule = Schema.is(Schedule);
const decodeResultSchema = Schema.decodeUnknownOption(Schema.fromJsonString(ValueSchema));

export interface DraftPhase {
  readonly title?: string;
  readonly agentId: Agent["id"] | null;
  readonly prompt: string;
  readonly stepContext?: StepContext;
}

/** The form's state of a saved automation. */
export const draftOf = ({
  schedule,
  resultSchema,
  runQueue,
  ...automation
}: Omit<
  DraftState,
  "nextPhases" | "when" | "resultSchemaText" | "runQueueName" | "runQueueMaxRuns"
> & {
  readonly nextPhases?: ReadonlyArray<Phase>;
  readonly schedule?: Schedule;
  readonly resultSchema?: ValueSchema;
  readonly runQueue?: RunQueue;
}): DraftState => ({
  ...automation,
  ...(runQueue === undefined
    ? {}
    : { runQueueName: runQueue.name, runQueueMaxRuns: String(runQueue.maxRuns) }),
  when: whenOf(schedule),
  ...(resultSchema === undefined
    ? {}
    : { resultSchemaText: JSON.stringify(resultSchema, null, 2) }),
});

export const EMPTY_DRAFT: DraftState = {
  title: "",
  prompt: "",
  agentId: null,
  when: NEVER,
  role: "member",
};

type Problem = {
  readonly problem: {
    readonly title: "Automation is incomplete";
    readonly description:
      | "Add a title, prompt, and agent."
      | "Give every next phase an agent and a prompt, or remove it."
      | "Run it every minute or more, or at a time on at least one day."
      | "Make the result schema a JSON Schema object, or leave it empty."
      | "Give the run queue how many runs run at once, 1 or more.";
  };
};

export function settingsFromDraft(
  draft: DraftState,
): { readonly settings: ApiInput<"automations.create"> } | Problem {
  const title = draft.title.trim();
  const prompt = draft.prompt.trim();
  if (!title || !prompt || draft.agentId === null) {
    return {
      problem: {
        title: "Automation is incomplete",
        description: "Add a title, prompt, and agent.",
      },
    };
  }
  const nextPhases = (draft.nextPhases ?? []).map(({ title: name = "", ...phase }) => ({
    ...phase,
    ...(name.trim() === "" ? {} : { title: name.trim() }),
    prompt: phase.prompt.trim(),
  }));
  // Only an automation with next phases names its first.
  const firstPhaseTitle = nextPhases.length === 0 ? "" : (draft.firstPhaseTitle?.trim() ?? "");
  if (nextPhases.some(({ agentId, prompt }) => agentId === null || !prompt)) {
    return {
      problem: {
        title: "Automation is incomplete",
        description: "Give every next phase an agent and a prompt, or remove it.",
      },
    };
  }
  const schedule = scheduleOf(draft.when);
  if (schedule !== undefined && !isSchedule(schedule)) {
    return {
      problem: {
        title: "Automation is incomplete",
        description: "Run it every minute or more, or at a time on at least one day.",
      },
    };
  }
  const resultSchemaText = draft.resultSchemaText?.trim() ?? "";
  const resultSchema = resultSchemaText === "" ? undefined : decodeResultSchema(resultSchemaText);
  if (resultSchema !== undefined && resultSchema._tag === "None") {
    return {
      problem: {
        title: "Automation is incomplete",
        description: "Make the result schema a JSON Schema object, or leave it empty.",
      },
    };
  }
  const runQueueName = draft.runQueueName?.trim() ?? "";
  const maxRuns = Number(draft.runQueueMaxRuns ?? "");
  if (runQueueName !== "" && !(Number.isInteger(maxRuns) && maxRuns >= 1)) {
    return {
      problem: {
        title: "Automation is incomplete",
        description: "Give the run queue how many runs run at once, 1 or more.",
      },
    };
  }
  return {
    settings: {
      ...(schedule === undefined ? {} : { schedule }),
      ...(runQueueName === "" ? {} : { runQueue: { name: runQueueName, maxRuns } }),
      ...(resultSchema === undefined ? {} : { resultSchema: resultSchema.value }),
      title,
      prompt,
      agentId: draft.agentId,
      role: draft.role,
      isStartableByAgents: draft.isStartableByAgents ?? false,
      ...(draft.stepContext === undefined ? {} : { stepContext: draft.stepContext }),
      ...(firstPhaseTitle === "" ? {} : { firstPhaseTitle }),
      nextPhases: nextPhases.flatMap(({ agentId, ...phase }) =>
        agentId === null ? [] : [{ ...phase, agentId }],
      ),
    },
  };
}
