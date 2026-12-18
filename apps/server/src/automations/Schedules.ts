import {
  type Automation,
  isMissed,
  nextRunAt,
  Schedule as AutomationSchedule,
} from "@t45/contracts/models/Automation";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { AutomationRepository } from "./AutomationRepository.ts";

/** How the instance wakes for a scheduled run while nothing else wakes it. */
export class Wakeups extends Context.Service<
  Wakeups,
  {
    /** Wakes the instance by `at`, or earlier. */
    readonly wakeBy: (at: DateTime.Utc) => Effect.Effect<void>;
  }
>()("t45/automations/Schedules/Wakeups") {}

const isSameSchedule = Schema.toEquivalence(Schema.UndefinedOr(AutomationSchedule));

/** A Node server never sleeps: it looks for due runs itself (`layerNodeChecks`). */
export const layerWakeupsNode = Layer.succeed(Wakeups, { wakeBy: () => Effect.void });

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const automations = yield* AutomationRepository;
  const chats = yield* ChatService;
  const origins = (yield* ChatRepository).origins;
  const wakeups = yield* Wakeups;

  /** Starts the automation's due run, unless it's long missed or the last one still runs. */
  const runDueOne = Effect.fnUntraced(function* (id: Automation["id"], now: DateTime.Utc) {
    const claimed: Array<{ readonly automation: Automation; readonly at: DateTime.Utc }> = [];
    // Moving its next run on first means an instance woken twice runs it once.
    yield* automations.modify(id, (current) =>
      Effect.sync(() => {
        if (current.schedule === undefined || current.nextRunAt === undefined) return current;
        if (DateTime.isGreaterThan(current.nextRunAt, now)) return current;
        claimed.push({ automation: current, at: current.nextRunAt });
        const { nextRunAt: _, ...rest } = current;
        const next = nextRunAt(current.schedule, now);
        return next === null ? rest : { ...rest, nextRunAt: next };
      }),
    );
    const [due] = claimed;
    if (due === undefined) return;
    const { automation, at } = due;
    if (automation.schedule !== undefined && isMissed(automation.schedule, at, now))
      return yield* Effect.logInfo("Skipped a missed scheduled run", { automationId: id });
    if (yield* origins.isRunningOffSteps(id))
      return yield* Effect.logInfo("Skipped a scheduled run: the last one still runs", {
        automationId: id,
      });
    yield* chats.startAutomation({ type: "schedule", automationId: id }, automation.agentId, {
      title: automation.title,
      input: { text: automation.prompt, attachments: [] },
    });
  });

  // An instance that starts with a schedule pending wakes for it.
  const first = yield* automations.nextDue;
  if (first !== null) yield* wakeups.wakeBy(first);

  return {
    /** Starts every due run, and says when the next is due. */
    runDue: Effect.gen(function* () {
      const now = yield* DateTime.now;
      for (const { id } of yield* automations.listDue(now))
        yield* runDueOne(id, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("A scheduled run failed to start", { automationId: id, cause }),
          ),
        );
      return yield* automations.nextDue;
    }),
    /**
     * The automation with its next run and webhook secret, after its settings were saved over
     * `before`: an unchanged schedule keeps its next run, and a webhook its secret.
     */
    withSchedule: Effect.fnUntraced(function* (automation: Automation, before?: Automation) {
      const { nextRunAt: _, webhookToken: __, ...rest } = automation;
      const { schedule } = automation;
      const isSame = before !== undefined && isSameSchedule(before.schedule, schedule);
      const next = isSame
        ? before.nextRunAt
        : schedule === undefined
          ? undefined
          : (nextRunAt(schedule, yield* DateTime.now) ?? undefined);
      const token =
        schedule?.type !== "webhook"
          ? undefined
          : (before?.webhookToken ?? (yield* random.uuidV4()));
      if (next !== undefined) yield* wakeups.wakeBy(next);
      return {
        ...rest,
        ...(next === undefined ? {} : { nextRunAt: next }),
        ...(token === undefined ? {} : { webhookToken: token }),
      };
    }),
  };
});

export class Schedules extends Context.Service<Schedules, Effect.Success<typeof make>>()(
  "t45/automations/Schedules",
) {}

export const layer = Layer.effect(Schedules, make);

/** On Node, the instance looks for due runs every 30 seconds while it serves. */
export const layerNodeChecks = Layer.effectDiscard(
  Effect.gen(function* () {
    const { runDue } = yield* Schedules;
    yield* Effect.forkScoped(runDue.pipe(Effect.repeat(Schedule.spaced("30 seconds"))));
  }),
);
