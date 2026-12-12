import { type Automation, canStartAutomation, runText } from "@t45/contracts/models/Automation";
import type { CurrentActor } from "@t45/contracts/auth/Authorization";
import type { Trigger } from "@t45/contracts/models/ChatOrigin";
import { Refused } from "@t45/contracts/models/Program";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { ChatRepository } from "../chats/ChatRepository.ts";
import { ChatService } from "../chats/ChatService.ts";
import { openAutomation } from "./AutomationActor.ts";
import type { Actor } from "./ProgramRepository.ts";

export type Launch = Exclude<Trigger, { type: "step" }>;

const unavailable = () => new Refused({ reason: "unavailable" });

/** The same phase actor coordinates a standalone run and one attached to a visit. */
export const makeProgramAutomation = Effect.gen(function* () {
  const chats = yield* ChatService;
  const history = yield* ChatRepository;
  const automations = yield* AutomationRepository;
  const agents = yield* AgentRepository;

  const start = Effect.fnUntraced(function* (
    actor: Actor,
    automation: Automation,
    trigger: Launch,
    input: string,
  ) {
    const { id } = actor.execution;
    const phase = trigger.phase ?? 1;
    const hasNextPhase = !!automation.nextPhases?.[phase - 1];
    let pending;
    if (hasNextPhase || actor.phase) {
      const host = openAutomation(id, actor.phase?.snapshot);
      const call = actor.phase
        ? host.end(actor.phase.handle, {
            automationId: automation.id,
            phase: phase - 1,
            status: "completed",
            hasNext: true,
          })?.phase
        : host.run(automation.id, []);
      if (call?.phase !== phase) return yield* unavailable();
      if (hasNextPhase)
        pending = {
          handle: call.handle,
          snapshot: host.snapshot(),
          revision: DateTime.formatIso(automation.updatedAt),
        };
    }
    const expectsResult = !hasNextPhase && automation.resultSchema !== undefined;
    const source =
      hasNextPhase || expectsResult || trigger.type !== "manual"
        ? { ...trigger, executionId: id }
        : trigger;
    const chatId = yield* chats
      .startAutomation(
        hasNextPhase ? { ...source, hasNextPhase: true } : source,
        automation.agentId,
        {
          title: automation.title,
          input: {
            text: runText(expectsResult ? automation : { prompt: automation.prompt }, input),
            attachments: [],
          },
        },
      )
      .pipe(Effect.mapError(unavailable));
    return {
      ...Struct.omit(actor, ["phase"]),
      chatId,
      expectsResult,
      ...(pending ? { phase: pending } : {}),
    };
  });

  const advance = Effect.fnUntraced(function* (actor: Actor, caller: CurrentActor["Service"]) {
    if (!actor.chatId || !actor.phase) return yield* unavailable();
    const origin = yield* history.origins.get(actor.chatId);
    if (origin?.kind !== "automation" || origin.trigger.type === "step")
      return yield* unavailable();
    const { trigger } = origin;
    const automation = yield* automations.get(trigger.automationId);
    const previous = trigger.phase ?? 1;
    const next = automation?.nextPhases?.[previous - 1];
    if (
      !next ||
      !automation ||
      actor.phase.revision !== DateTime.formatIso(automation.updatedAt) ||
      !canStartAutomation(caller, automation, yield* agents.get(next.agentId))
    )
      return yield* unavailable();
    // A reference identifies the initial webhook request even after another phase has started.
    const launch = trigger.type === "webhook" ? Struct.omit(trigger, ["reference"]) : trigger;
    const answer = yield* chats.finalAnswer(actor.chatId);
    return yield* start(
      actor,
      { ...automation, agentId: next.agentId, prompt: next.prompt },
      { ...launch, hasNextPhase: false, phase: previous + 1 },
      answer === null ? "" : `Phase ${previous} of "${automation.title}" answered:\n\n${answer}`,
    );
  });
  return { start, advance };
});
