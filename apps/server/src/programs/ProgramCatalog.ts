import { automationRunning } from "@t45/capabilities/automation-running";
import type { CurrentActor } from "@t45/contracts/auth/Authorization";
import { canChatWith, chatScope, type Agent } from "@t45/contracts/models/Agent";
import {
  type Automation,
  AutomationId,
  canStartAutomation,
} from "@t45/contracts/models/Automation";
import { authorityIds, hasCapability, hasPermission } from "@t45/contracts/models/Participant";
import { generateId } from "@t45/contracts/models/primitives";
import {
  isValidChart,
  type Program,
  type ProgramChart,
  Refused,
} from "@t45/contracts/models/Program";
import { readScriptCalculator } from "@t45/contracts/models/StepCalculator";
import * as Effect from "effect/Effect";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import type { makeProgramRepository } from "./ProgramRepository.ts";

const text = { type: "string" };
const objectOf = (names: ReadonlyArray<string>) => ({
  type: "object",
  properties: Object.fromEntries(names.map((name) => [name, {}])),
  required: [...names],
});

const asAssistant = (agent: Agent) => ({
  type: "agent" as const,
  agent,
  program: {
    id: "agent:" + agent.id,
    name: agent.name,
    protocol: { input: text, incoming: { message: text }, outgoing: {}, output: text },
  } satisfies Program,
});
const asAutomation = (automation: Automation) => ({
  type: "automation" as const,
  automation,
  program: {
    id: "automation:" + automation.id,
    name: automation.title,
    protocol: {
      input: { type: ["string", "null"] },
      incoming: {},
      outgoing: {},
      output: automation.resultSchema ?? text,
    },
  } satisfies Program,
});
const asCalculator = (automation: Automation, agent: Agent) => {
  const script = readScriptCalculator(agent.files);
  if (!script) return null;
  return {
    type: "calculator" as const,
    agent,
    script,
    program: {
      id: "calculator:" + automation.id,
      name: automation.title,
      protocol: {
        input: objectOf(script.inputs),
        incoming: {},
        outgoing: {},
        output: objectOf(script.outputs),
      },
    } satisfies Program,
  };
};
const publicProgram = ({ id, name, protocol }: Program): Program => ({ id, name, protocol });

type Caller = CurrentActor["Service"];
const canUseChart = (actor: Caller, creatorId: string) =>
  actor.chatId === undefined || authorityIds(actor).includes(creatorId);
const canDelegate = (actor: Caller) => hasCapability(actor, automationRunning.id);

/** Existing agents, scripts and automations retain their identity and live permissions. */
export const makeCatalog = Effect.fnUntraced(function* (
  repository: Effect.Success<typeof makeProgramRepository>,
) {
  const agents = yield* AgentRepository;
  const automations = yield* AutomationRepository;
  const capabilities = yield* CapabilityRepository;
  const listStandalone = Effect.fnUntraced(function* (
    actor: Caller,
    candidates: ReadonlyArray<Agent>,
  ) {
    if (
      actor.authority?.at(-1)?.kind === "agent" ||
      !authorityIds(actor)
        .slice(0, -1)
        .every((id) => id.startsWith("chart:"))
    )
      return [];
    const available = candidates.filter((agent) =>
      hasPermission(actor, ({ id }) => canChatWith(agent, id)),
    );
    const contexts = yield* capabilities.listRequiredContextsForAgents(
      available.map((agent) => agent.id),
    );
    return available.filter((agent) => chatScope(contexts.get(agent.id)) === "standalone");
  });
  return {
    create: Effect.fnUntraced(function* (
      actor: Caller,
      definition: Omit<Program, "id"> & { chart: ProgramChart },
    ) {
      if (!isValidChart(definition.protocol, definition.chart))
        return yield* new Refused({ reason: "invalid_chart" });
      const saved = { ...definition, id: generateId(), creatorId: actor.id };
      yield* repository.insert(saved);
      return publicProgram(saved);
    }),
    list: Effect.fnUntraced(function* (actor: Caller) {
      if (!canDelegate(actor)) return [];
      const available = (yield* repository.list)
        .filter((definition) => canUseChart(actor, definition.creatorId))
        .map(publicProgram);
      const all = yield* agents.list;
      for (const agent of yield* listStandalone(actor, all))
        available.push(asAssistant(agent).program);
      const agentsById = new Map(all.map((agent) => [agent.id, agent]));
      for (const automation of yield* automations.list) {
        const agent = agentsById.get(automation.agentId);
        if (!agent || !canStartAutomation(actor, automation, agent)) continue;
        available.push(asAutomation(automation).program);
        const calculator = asCalculator(automation, agent);
        if (calculator) available.push(calculator.program);
      }
      return available;
    }),
    find: Effect.fnUntraced(function* (actor: Caller, id: string) {
      if (!canDelegate(actor)) return null;
      if (id.startsWith("agent:")) {
        const agent = yield* agents.get(id.slice("agent:".length));
        if (!agent || !(yield* listStandalone(actor, [agent])).length) return null;
        return asAssistant(agent);
      }
      if (id.startsWith("automation:") || id.startsWith("calculator:")) {
        const ref = id.slice(id.indexOf(":") + 1);
        if (!ref.trim()) return null;
        const automation = yield* automations.get(AutomationId.make(ref));
        if (!automation) return null;
        const agent = yield* agents.get(automation.agentId);
        if (!agent || !canStartAutomation(actor, automation, agent)) return null;
        return id.startsWith("calculator:")
          ? asCalculator(automation, agent)
          : asAutomation(automation);
      }
      const definition = yield* repository.getDefinition(id);
      if (!definition || !canUseChart(actor, definition.creatorId)) return null;
      return {
        type: "chart" as const,
        program: publicProgram(definition),
        chart: definition.chart,
        creatorId: definition.creatorId,
      };
    }),
  };
});
