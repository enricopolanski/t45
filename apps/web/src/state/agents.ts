import { translate } from "~/i18n/locale";
import { useAtomValue } from "@effect/atom-react";
import type { Role } from "@t45/contracts/models/User";
import { NotFound } from "@t45/contracts/resources/errors";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { describeFailure } from "../lib/failures";
import { type ApiInput, api, atomRuntime, call } from "../rpc/api";
import { appAtomRegistry } from "./atomRegistry";
import { LoadFailed, mutate, useLoaded } from "./query";
import { apiQuery, apiWatch } from "./rpc";

export const agentsList = apiQuery("agents.list")(undefined);
export const stepAutomationList = apiQuery("automations.listForSteps")(undefined);
export const agentSetup = apiQuery("agents.get");
export const chartAutomationList = apiQuery("chartAutomations.list")(undefined);
export const watchChartAutomation = apiWatch("chartAutomations.watch", { idleTtlMs: 15_000 });
/** The steps whose program is a statechart or an agent. */
export const programUses = apiQuery("chartAutomations.listUses");
const skillsList = apiQuery("skills.list")(undefined);

const agentForm = Atom.family((agentId: string | null) =>
  atomRuntime.atom((get) =>
    Effect.all(
      {
        agent: agentId === null ? Effect.succeed(null) : call("agents.get", { agentId }),
        skills: get.resultOnce(skillsList),
        capabilities: call("capabilities.list", undefined),
        models: call("agents.listModels", undefined),
      },
      { concurrency: "unbounded" },
    ),
  ),
);

export const useAgents = () => useLoaded(agentsList);
export const useSkills = () => useLoaded(skillsList);
export const useSkill = (skillId: string) => {
  const skill = useSkills().find((entry) => entry.id === skillId);
  const refreshing = useAtomValue(skillsList).waiting;
  if (skill === undefined && !refreshing) {
    throw new LoadFailed(describeFailure(new NotFound()), () =>
      appAtomRegistry.refresh(skillsList),
    );
  }
  return skill;
};
export const useAgentForm = (agentId: string | null) =>
  useLoaded(agentForm(agentId), { suspendOnWaiting: true });

export const chatTargets = apiQuery("chats.listTargets")(undefined);

export const agentActions = {
  archive: (agentId: string) =>
    mutate(api("agents.archive", { agentId }), agentsList, translate("Couldn't archive the agent")),
  publish: (agentId: string) =>
    mutate(api("agents.publish", { agentId }), agentsList, translate("Couldn't publish the agent")),
  changeRole: (agentId: string, role: Role) =>
    mutate(
      api("agents.changeRole", { agentId, role }),
      agentsList,
      translate("Couldn't update the role"),
    ),
};

export const saveAgent = (agentId: string | null, draft: ApiInput<"agents.create">) =>
  (agentId === null
    ? api("agents.create", draft)
    : api("agents.update", { agentId, ...draft })
  ).then((agent) => {
    appAtomRegistry.refresh(agentsList);
    if (agentId !== null) appAtomRegistry.refresh(agentForm(agentId));
    return agent;
  });

export const saveSkill = (skillId: string | null, draft: ApiInput<"skills.create">) =>
  (skillId === null
    ? api("skills.create", draft)
    : api("skills.update", { skillId, ...draft })
  ).then(() => appAtomRegistry.refresh(skillsList));

export const deleteSkill = (skillId: string) =>
  api("skills.delete", { skillId }).then(() => appAtomRegistry.refresh(skillsList));
