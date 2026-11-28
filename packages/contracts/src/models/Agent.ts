import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { hasPermission, type Permission } from "./Permission.ts";
import { FilesByPath, StringId, TrimmedNonEmptyString } from "./primitives.ts";
import { Role } from "./User.ts";

export class AgentModel extends Schema.Opaque<AgentModel>()(
  Schema.Struct({ slug: TrimmedNonEmptyString, name: TrimmedNonEmptyString }),
) {}

/** What T45 writes in a chat's folder, and the other files OpenCode reads its configuration from. */
export const AGENT_SETUP_PATHS = [
  "AGENTS.md",
  "opencode.json",
  "opencode.jsonc",
  "attachments",
  ".opencode/skills",
  ".opencode/opencode.json",
  ".opencode/opencode.jsonc",
] as const;

/**
 * An `Agent` is a reusable recipe (instructions, skills, configuration, etc) for work carried by LLMs.
 */
export class Agent extends Schema.Opaque<Agent>()(
  Schema.Struct({
    id: StringId,
    name: TrimmedNonEmptyString,
    instructions: Schema.String,
    model: TrimmedNonEmptyString,
    files: FilesByPath(AGENT_SETUP_PATHS),
    skills: Schema.Array(StringId),
    capabilities: Schema.Array(StringId),
    permissions: Schema.Struct({
      /** Provider: can only reach the LLM provider. Open: can query the rest of the internet. */
      network: Schema.Literals(["provider", "open"]),
    }),
    isConversational: Schema.Boolean,
    /** Who made it; null for the agents T45 ships. */
    creatorUserId: Schema.NullOr(StringId),
    /** A new agent is private to its creator. Publishing shares it with everyone, for good. */
    isPublished: Schema.Boolean,
    status: Schema.Literals(["active", "archived"]),
    role: Role,
    createdAt: Schema.DateTimeUtcFromString,
    updatedAt: Schema.DateTimeUtcFromString,
  }),
) {}

/** Supplied agents have no creator; their setup comes from deployment data. */
export const isBuiltIn = (agent: Pick<Agent, "creatorUserId">) => agent.creatorUserId === null;

/** A private agent is visible and usable by its creator alone; published agents are open to all. */
export const canSee = (agent: Pick<Agent, "creatorUserId" | "isPublished">, actorId: string) =>
  agent.isPublished || agent.creatorUserId === actorId;

/** Custom agents can be edited by their creator, or by actors with `agents.manage` once published. */
export const canEdit = (
  agent: Pick<Agent, "creatorUserId" | "isPublished">,
  actor: { readonly id: string; readonly permissions: ReadonlySet<Permission> },
) =>
  !isBuiltIn(agent) &&
  (agent.creatorUserId === actor.id ||
    (agent.isPublished && hasPermission(actor, "agents.manage")));

export const canChatWithMembers = (agent: Pick<Agent, "status" | "isConversational">) =>
  agent.status === "active" && agent.isConversational;

const REFUSALS = {
  name_taken: "Another agent already has that name.",
  model_unavailable:
    "OpenCode Go doesn't offer that model now. Choose another, or try again once it answers.",
  skill_not_found: "That skill no longer exists.",
  capability_not_found: "That capability no longer exists.",
  built_in: "T45 manages this agent, so it can't be changed or archived.",
  attached_to_workflow:
    "A workflow step runs an automation of this agent, so it can't be archived. Give that automation another agent first.",
  archived: "An archived agent can't have its role changed.",
  last_admin_protected: "An organization must keep at least one active admin.",
  last_project_admin:
    "This agent is the last active admin of a project. Make someone else its admin first.",
};
export type Refusal = keyof typeof REFUSALS;

export class Refused extends Schema.TaggedError<Refused>()("AgentRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
}) {
  override get message(): string {
    return REFUSALS[this.reason];
  }
}
