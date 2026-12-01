import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { Agent, AgentModel, Refused } from "../models/Agent.ts";
import { StringId } from "../models/primitives.ts";
import { Role } from "../models/User.ts";
import { AccessDenied, AdminOnly } from "../auth/Authorization.ts";
import { NotFound } from "./errors.ts";

class SaveAgentRequest extends Schema.Opaque<SaveAgentRequest>()(
  Schema.Struct({
    ...Struct.pick(Agent.fields, [
      "name",
      "instructions",
      "model",
      "files",
      "skills",
      "capabilities",
      "permissions",
      "isConversational",
    ]),
    /** Off when a new agent leaves it out; unchanged when an update does. */
    hasSummarizer: Schema.optionalKey(Agent.fields.hasSummarizer),
    /** Off when a new agent leaves it out; unchanged when an update does. */
    isContainerless: Schema.optionalKey(Agent.fields.isContainerless),
    /** None when a new agent leaves it out; unchanged when an update does. */
    fallbackModel: Schema.optionalKey(Agent.fields.fallbackModel),
    /** `LAST_RESORT_MODEL` when a new agent leaves it out; unchanged when an update does. */
    lastResortModel: Schema.optionalKey(Agent.fields.lastResortModel),
  }),
) {}

export class AgentModels extends Schema.Opaque<AgentModels>()(
  Schema.Struct({ models: Schema.Array(AgentModel), reason: Schema.NullOr(Schema.String) }),
) {}

/** What a member reads of the agents they can use or manage: never the setup. */
export const AgentSummary = Schema.Struct(
  Struct.pick(Agent.fields, [
    "id",
    "name",
    "isConversational",
    "creatorUserId",
    "isPublished",
    "status",
    "role",
  ]),
);
export type AgentSummary = typeof AgentSummary.Type;

const AgentErrors = Schema.Union([Refused, NotFound, AccessDenied]);

/**
 * Every member creates agents. An agent's creator and organization admins read its setup, change
 * it and archive it, for good; only its creator publishes it.
 */
export const Agents = RpcGroup.make(
  Rpc.make("list", { success: Schema.Array(AgentSummary), error: AccessDenied }),
  Rpc.make("listModels", { success: AgentModels }),
  Rpc.make("get", { payload: { agentId: StringId }, success: Agent, error: AgentErrors }),
  Rpc.make("archive", { payload: { agentId: StringId }, success: Agent, error: AgentErrors }),
  Rpc.make("create", { payload: SaveAgentRequest, success: Agent, error: AgentErrors }),
  Rpc.make("publish", { payload: { agentId: StringId }, success: Agent, error: AgentErrors }),
  Rpc.make("update", {
    payload: { agentId: StringId, ...SaveAgentRequest.fields },
    success: Agent,
    error: AgentErrors,
  }),
  Rpc.make("changeRole", {
    payload: { agentId: StringId, role: Role },
    success: Agent,
    error: Schema.Union([Refused, NotFound]),
  }).middleware(AdminOnly),
).prefix("agents.");
