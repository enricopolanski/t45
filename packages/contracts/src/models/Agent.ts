import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { FilesByPath, StringId, TrimmedNonEmptyString } from "./primitives.ts";
import { Role } from "./User.ts";

export class AgentModel extends Schema.Opaque<AgentModel>()(
  Schema.Struct({
    slug: TrimmedNonEmptyString,
    name: TrimmedNonEmptyString,
    /** The efforts its provider offers, which OpenCode calls the model's variants. */
    efforts: Schema.Array(TrimmedNonEmptyString),
  }),
) {}

/** An agent's model is OpenCode's reference to it, with the effort as its variant: `provider/model#effort`. */
export const parseModelReference = (model: string) => {
  const [slug = model, effort = null] = model.split("#");
  return { slug, effort };
};

/** The model a run falls back to last, for every agent that doesn't choose another. */
export const LAST_RESORT_MODEL = "opencode-go/deepseek-v4.1-flash";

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
    /** The model it runs on while its provider has a key that works. */
    model: TrimmedNonEmptyString,
    /** The model it runs on when `model`'s provider has none; null for none. */
    fallbackModel: Schema.NullOr(TrimmedNonEmptyString),
    /** The model it runs on when neither has a key that works. */
    lastResortModel: TrimmedNonEmptyString,
    files: FilesByPath(AGENT_SETUP_PATHS),
    skills: Schema.Array(StringId),
    capabilities: Schema.Array(StringId),
    permissions: Schema.Struct({
      /** Provider: can only reach the LLM provider. Open: can query the rest of the internet. */
      network: Schema.Literals(["provider", "open"]),
    }),
    isConversational: Schema.Boolean,
    /**
     * A summarizer follows each run and tells people, in plain words and in every language T45
     * speaks, what the agent is doing; the agent itself never reports its progress.
     */
    hasSummarizer: Schema.Boolean,
    /**
     * Its runs skip the container: OpenCode runs inside the runner itself, which starts faster. Only
     * for agents that use T45's tools alone, without files, skills, a shell, a browser or the web.
     */
    isContainerless: Schema.Boolean,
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

/** A private agent works for its creator alone; organization admins get no exception. */
export const canUse = (agent: Pick<Agent, "creatorUserId" | "isPublished">, userId: string) =>
  agent.isPublished || agent.creatorUserId === userId;

/** Its creator and organization admins read an agent's setup, change it and archive it. */
export const canManage = (
  agent: Pick<Agent, "creatorUserId">,
  member: { readonly userId: string; readonly role: Role },
) => member.role === "admin" || agent.creatorUserId === member.userId;

/** What of an agent's setup only people change: what it can reach and run, and how it runs. */
const PEOPLE_ONLY_SETUP = [
  "name",
  "files",
  "skills",
  "capabilities",
  "permissions",
  "isConversational",
  "hasSummarizer",
  "isContainerless",
] as const;

/**
 * Whether a change to an agent's setup keeps all but its instructions and models, as an agent
 * changing another agent may; a key the change leaves out stays as saved.
 */
export const hasOnlyInstructionOrModelChanges = (
  saved: Pick<Agent, (typeof PEOPLE_ONLY_SETUP)[number]>,
  change: Partial<Pick<Agent, (typeof PEOPLE_ONLY_SETUP)[number]>>,
) =>
  PEOPLE_ONLY_SETUP.every(
    (key) => change[key] === undefined || Equal.equals(change[key], saved[key]),
  );

export const canChatWith = (
  agent: Pick<Agent, "status" | "isConversational" | "creatorUserId" | "isPublished">,
  userId: string,
) => agent.status === "active" && agent.isConversational && canUse(agent, userId);

/** Project tools require a project. An agent whose only tools work on steps needs a step. */
export const chatScope = (contexts: ReadonlyArray<ReadonlyArray<string>> = []) => {
  if (contexts.some((keys) => keys.includes("projectId"))) return "project";
  if (contexts.length && contexts.every((keys) => keys.includes("stepId"))) return "step";
  return "standalone";
};

const REFUSALS = {
  name_taken: "Another agent already has that name.",
  model_unavailable:
    "Its provider doesn't offer that model or effort now. Choose another, or try again once it answers.",
  skill_not_found: "That skill no longer exists.",
  capability_not_found: "That capability no longer exists.",
  built_in: "T45 manages this agent, so it can't be changed or archived.",
  attached_to_workflow:
    "A workflow step runs an automation of this agent, so it can't be archived. Give that automation another agent first.",
  last_admin_protected: "An organization must keep at least one active admin.",
};
export type Refusal = keyof typeof REFUSALS;

export class Refused extends Schema.TaggedError<Refused>()("AgentRefused", {
  reason: Schema.Literals(Struct.keys(REFUSALS)),
}) {
  override get message(): string {
    return REFUSALS[this.reason];
  }
}
