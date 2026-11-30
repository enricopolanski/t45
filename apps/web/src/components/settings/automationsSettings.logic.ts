import type { Agent } from "@t45/contracts/models/Agent";
import { type Phase, Schedule, type StepContext } from "@t45/contracts/models/Automation";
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
}

/** How the automation runs by itself, as the form edits it. */
export interface WhenDraft {
  readonly type: "never" | Schedule["type"];
  readonly intervalMinutes: string;
  readonly timeOfDay: string;
  /** From 0 (Sunday) to 6 (Saturday). */
  readonly weekdays: ReadonlyArray<number>;
}

const NEVER: WhenDraft = {
  type: "never",
  intervalMinutes: "30",
  timeOfDay: "09:00",
  weekdays: [1, 2, 3, 4, 5],
};

const whenOf = (schedule: Schedule | undefined): WhenDraft =>
  schedule === undefined
    ? NEVER
    : schedule.type === "interval"
      ? { ...NEVER, type: "interval", intervalMinutes: String(schedule.everyMs / 60_000) }
      : schedule.type === "daily"
        ? { ...NEVER, type: "daily", timeOfDay: schedule.timeOfDay, weekdays: schedule.weekdays }
        : { ...NEVER, type: "webhook" };

/** A daily schedule runs on the clock of the browser it was saved from. */
const scheduleOf = (when: WhenDraft): unknown =>
  when.type === "never"
    ? undefined
    : when.type === "interval"
      ? { type: "interval", everyMs: Math.round(Number(when.intervalMinutes) * 60_000) }
      : when.type === "daily"
        ? {
            type: "daily",
            timeOfDay: when.timeOfDay,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            weekdays: when.weekdays.toSorted((left, right) => left - right),
          }
        : { type: "webhook" };

const isSchedule = Schema.is(Schedule);

export interface DraftPhase {
  readonly title?: string;
  readonly agentId: Agent["id"] | null;
  readonly prompt: string;
  readonly stepContext?: StepContext;
}

/** The form's state of a saved automation. */
export const draftOf = ({
  schedule,
  ...automation
}: Omit<DraftState, "nextPhases" | "when"> & {
  readonly nextPhases?: ReadonlyArray<Phase>;
  readonly schedule?: Schedule;
}): DraftState => ({ ...automation, when: whenOf(schedule) });

export const EMPTY_DRAFT: DraftState = { title: "", prompt: "", agentId: null, when: NEVER };

type Problem = {
  readonly problem: {
    readonly title: "Automation is incomplete";
    readonly description:
      | "Add a title, prompt, and agent."
      | "Give every next phase an agent and a prompt, or remove it."
      | "Run it every minute or more, or at a time on at least one day.";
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
  return {
    settings: {
      ...(schedule === undefined ? {} : { schedule }),
      title,
      prompt,
      agentId: draft.agentId,
      ...(draft.stepContext === undefined ? {} : { stepContext: draft.stepContext }),
      ...(firstPhaseTitle === "" ? {} : { firstPhaseTitle }),
      nextPhases: nextPhases.flatMap(({ agentId, ...phase }) =>
        agentId === null ? [] : [{ ...phase, agentId }],
      ),
    },
  };
}
