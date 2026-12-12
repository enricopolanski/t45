import {
  type Automation,
  canRun,
  isMissed,
  nextRunAt,
  Schedule as AutomationSchedule,
} from "@t45/contracts/models/Automation";
import { automationRunning } from "@t45/capabilities/automation-running";
import { hasCapability } from "@t45/contracts/models/Participant";
import { CurrentActor } from "@t45/contracts/auth/Authorization";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { makeAuthority } from "../auth/Authority.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { ProgramRuntime } from "../programs/ProgramRuntime.ts";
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
  const programs = yield* ProgramRuntime;
  const origins = (yield* ChatRepository).origins;
  const wakeups = yield* Wakeups;
  const authority = yield* makeAuthority;
  const agents = yield* AgentRepository;

  const authorizedBy = Effect.fnUntraced(function* ({ scheduleAuthority, agentId }: Automation) {
    if (scheduleAuthority === undefined) return null;
    const actor = yield* authority.resolve([scheduleAuthority]);
    if (actor === null || !hasCapability(actor, automationRunning.id)) return null;
    return canRun(actor, yield* agents.get(agentId)) ? actor : null;
  });

  /** The next due time and the durable chat must commit together, even across a restart. */
  const runDueOne = (id: Automation["id"], now: DateTime.Utc) =>
    automations.withLock(
      id,
      Effect.fnUntraced(function* (automation) {
        const { schedule, nextRunAt: at } = automation;
        if (!schedule || !at || DateTime.isGreaterThan(at, now)) return;
        const next = nextRunAt(schedule, now);
        yield* automations.save(
          next === null
            ? Struct.omit(automation, ["nextRunAt"])
            : { ...automation, nextRunAt: next },
        );
        if (isMissed(schedule, at, now))
          return yield* Effect.logInfo("Skipped a missed scheduled run", { automationId: id });
        if (yield* origins.isRunningOffSteps(id))
          return yield* Effect.logInfo("Skipped a scheduled run while the last one still runs", {
            automationId: id,
          });
        const actor = yield* authorizedBy(automation);
        if (actor === null)
          return yield* Effect.logInfo("Skipped a scheduled run without authorization", {
            automationId: id,
          });
        yield* programs
          .runAutomation(actor, { type: "schedule", automationId: id, startedByActorId: actor.id })
          .pipe(
            Effect.catchTags({
              ProgramRefused: (cause) =>
                Effect.logWarning("A scheduled run was refused", { automationId: id, cause }),
            }),
          );
      }),
    );

  /** The reference belongs to this webhook. Concurrent retries return the same run. */
  const webhook = (id: Automation["id"], token: string, reference: string, body: string) =>
    automations.withLock(
      id,
      Effect.fnUntraced(function* (automation) {
        if (automation.schedule?.type !== "webhook" || automation.webhookToken !== token)
          return null;
        const actor = yield* authorizedBy(automation);
        if (actor === null) return null;
        if (reference !== "") {
          const earlier = yield* origins.latestByReference(reference, id);
          if (earlier !== null) return { chatId: earlier.chatId, started: false };
        }
        const chatId = yield* programs.runAutomation(
          actor,
          {
            type: "webhook",
            automationId: id,
            startedByActorId: actor.id,
            ...(reference === "" ? {} : { reference }),
          },
          body,
        );
        return { chatId, started: true };
      }),
    );

  // An instance that starts with a schedule pending wakes for it.
  const first = yield* automations.nextDue;
  if (first !== null) yield* wakeups.wakeBy(first);

  return {
    authorizedBy,
    webhook,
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
     * `before`. Changing who authorizes a webhook rotates its secret.
     */
    withSchedule: Effect.fnUntraced(function* (automation: Automation, before?: Automation) {
      const rest = Struct.omit(automation, ["nextRunAt", "webhookToken", "scheduleAuthority"]);
      const actor = yield* CurrentActor;
      const { schedule } = automation;
      const isSame =
        before?.scheduleAuthority === actor.id && isSameSchedule(before.schedule, schedule);
      const next = isSame
        ? before.nextRunAt
        : schedule === undefined
          ? undefined
          : (nextRunAt(schedule, yield* DateTime.now) ?? undefined);
      const token =
        schedule?.type !== "webhook"
          ? undefined
          : ((isSame ? before.webhookToken : undefined) ?? (yield* random.uuidV4()));
      if (next !== undefined) yield* wakeups.wakeBy(next);
      return {
        ...rest,
        ...(schedule === undefined ? {} : { scheduleAuthority: actor.id }),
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
