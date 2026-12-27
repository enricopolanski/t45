// @effect-diagnostics nodeBuiltinImport:off - Hashing here is synchronous, which Web Crypto's isn't.
import * as NodeCrypto from "node:crypto";

import { Agent } from "@t45/contracts/models/Agent";
import { Automation, Phase } from "@t45/contracts/models/Automation";
import { Capability } from "@t45/contracts/models/Capability";
import { Skill } from "@t45/contracts/models/Skill";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

/** An agent with what it uses, as `AgentTurns` runs it. */
export const AgentSetup = Schema.Struct({
  agent: Agent,
  skills: Schema.Array(Skill),
  capabilities: Schema.Array(Capability),
});
export type AgentSetup = typeof AgentSetup.Type;

/**
 * All that a run of an automation uses, kept as it was when the run started. The automation's
 * schedule, webhook and archiving decide when runs start, so they aren't part of it.
 */
export const AutomationDefinition = Schema.Struct({
  /** Null when a benchmark runs an agent without an automation. */
  automation: Schema.NullOr(
    Schema.Struct(Struct.pick(Automation.fields, ["id", "title", "resultSchema", "runQueue"])),
  ),
  /** In the order they run; a phase of the run's state is an index into them. */
  phases: Schema.NonEmptyArray(
    Schema.Struct({
      ...Struct.pick(Phase.fields, ["stepContext"]),
      /** Of a run without an automation, the text of its input. */
      prompt: Schema.String,
      ...AgentSetup.fields,
    }),
  ),
});
export type AutomationDefinition = typeof AutomationDefinition.Type;

const encode = Schema.encodeSync(AutomationDefinition);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

const sortKeys = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, value]) => [key, sortKeys(value)]),
  );
};

/** The version of what a chart reads: the same for the same content, whatever the order of its keys. */
export const hashContent = (content: Schema.Json) =>
  NodeCrypto.createHash("sha256")
    .update(encodeJson(sortKeys(content)))
    .digest("hex");
export const hashOf = (definition: AutomationDefinition) => hashContent(encode(definition));
