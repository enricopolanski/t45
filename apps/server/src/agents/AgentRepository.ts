import { Agent, definitionOf, Refused } from "@t45/contracts/models/Agent";
import { AGENT_PROTOCOL } from "@t45/contracts/models/AgentProgram";
import { Capability } from "@t45/contracts/models/Capability";
import { SkillSetup } from "@t45/contracts/models/Skill";
import { AgentSummary } from "@t45/contracts/resources/Agents";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import type { Fragment } from "effect/sql/Statement";

import { makeAutomationPrograms } from "../automations/AutomationRepository.ts";
import { inJsonList } from "../persistence/JsonList.ts";
import * as ReadCache from "../persistence/ReadCache.ts";
import { ProgramRepository } from "../runtime/ProgramRepository.ts";

const decodeAgents = Schema.decodeUnknownEffect(Schema.Array(Agent));
const decodeSkills = Schema.decodeUnknownEffect(Schema.Array(SkillSetup));
const decodeCapabilities = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ capability: Schema.fromJsonString(Capability), isBuiltIn: Schema.Boolean }),
  ),
);
const decodeAgentSummaries = Schema.decodeUnknownEffect(Schema.Array(AgentSummary));
const encodeAgent = Schema.encodeEffect(
  Schema.Struct({
    ...Agent.fields,
    files: Schema.fromJsonString(Agent.fields.files),
    isConversational: Schema.BooleanFromBit,
    hasSummarizer: Schema.BooleanFromBit,
    isContainerless: Schema.BooleanFromBit,
    isPublished: Schema.BooleanFromBit,
  }),
);

const readAgents = (sql: SqlClient.SqlClient, where: Fragment) =>
  sql<{ readonly agent: unknown }>`SELECT jsonb_build_object(
      'id', id, 'name', name, 'instructions', instructions, 'model', model,
      'fallbackModel', fallback_model, 'lastResortModel', last_resort_model,
      'files', files::jsonb,
      'skills', COALESCE((SELECT jsonb_agg(skill_id) FROM agent_skills
        WHERE agent_id = agents.id), '[]'::jsonb),
      'capabilities', COALESCE((SELECT jsonb_agg(capability_id) FROM agent_capabilities
        WHERE agent_id = agents.id), '[]'::jsonb),
      'permissions', jsonb_build_object('network', network),
      'isConversational', (is_conversational = 1),
      'hasSummarizer', (has_summarizer = 1),
      'isContainerless', (is_containerless = 1),
      'creatorUserId', creator_user_id,
      'isPublished', (is_published = 1),
      'status', status, 'role', role, 'createdAt', created_at, 'updatedAt', updated_at) AS agent
    FROM agents WHERE ${where} ORDER BY LOWER(name), id`.pipe(
    Effect.flatMap((rows) => decodeAgents(rows.map((row) => row.agent))),
    Effect.orDie,
  );

/**
 * Publishes agents' programs inside the caller's transaction, which takes `lockPublishing` first,
 * each from the agent's setup and its skills and capabilities as they stand in it, then the
 * automations whose phases run them.
 */
export const makeAgentPrograms = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const programs = yield* ProgramRepository;
  const automations = yield* makeAutomationPrograms;
  const publishOne = (agent: Agent) =>
    Effect.gen(function* () {
      const skills = yield* sql<{ readonly skill: unknown }>`SELECT jsonb_build_object(
          'name', name, 'description', description, 'content', content,
          'files', files::jsonb) AS skill
        FROM skills WHERE id IN (SELECT skill_id FROM agent_skills WHERE agent_id = ${agent.id})`.pipe(
        Effect.flatMap((rows) => decodeSkills(rows.map((row) => row.skill))),
      );
      const capabilities = yield* sql`SELECT definition AS capability,
          (is_built_in = 1) AS "isBuiltIn"
        FROM capabilities WHERE id IN (SELECT capability_id FROM agent_capabilities
          WHERE agent_id = ${agent.id})`.pipe(Effect.flatMap(decodeCapabilities));
      yield* programs.publish({
        id: agent.id,
        kind: "agent",
        name: agent.name,
        protocol: AGENT_PROTOCOL,
        implementation: {
          kind: "agent",
          agentId: agent.id,
          definition: definitionOf(agent, skills, capabilities),
        },
        effect: "non_idempotent",
      });
      // Its running work finishes; nothing new starts.
      if (agent.status === "archived") yield* programs.archive(agent.id);
    });
  return {
    lockPublishing: programs.lockPublishing,
    /** Publishes each agent's next version where what its runs read changed, then its automations'. */
    publish: (agents: ReadonlyArray<Agent>) =>
      Effect.forEach(agents, publishOne, { discard: true }).pipe(
        Effect.andThen(automations.publishForAgents(agents.map((agent) => agent.id))),
        Effect.orDie,
      ),
    /** The agents with the skill. */
    listWithSkill: (skillId: string) =>
      readAgents(sql, sql`id IN (SELECT agent_id FROM agent_skills WHERE skill_id = ${skillId})`),
    /** The agents with one of the capabilities. */
    listWithCapabilities: (capabilityIds: ReadonlyArray<string>) =>
      readAgents(
        sql,
        sql`id IN (SELECT agent_id FROM agent_capabilities
          WHERE ${inJsonList(sql, "capability_id", capabilityIds)})`,
      ),
  };
});

export class AgentRepository extends Context.Service<
  AgentRepository,
  {
    readonly list: Effect.Effect<ReadonlyArray<Agent>>;
    /** Lightweight agent metadata without instructions, files, skills, or capabilities. */
    readonly listSummaries: Effect.Effect<ReadonlyArray<AgentSummary>>;
    readonly get: (id: string) => Effect.Effect<Agent | null>;
    /**
     * Saves the agent and publishes its program's next version when what its runs read changed,
     * and the next version of each automation whose phases run it.
     */
    readonly save: (agent: Agent) => Effect.Effect<void, Refused>;
    /** Calls `onChange` with an agent's id once its save commits, while the scope is open. */
    readonly observeChanges: (
      onChange: (agentId: string) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Reads the agent and writes its change in one transaction, under the lock every agent write
     * takes, so the change never overwrites a write that committed meanwhile; null when there is
     * none.
     */
    readonly modify: <E>(
      id: string,
      change: (current: Agent) => Effect.Effect<Agent, E>,
    ) => Effect.Effect<Agent | null, Refused | E>;
  }
>()("t45/agents/AgentRepository") {}

export const layer = Layer.effect(
  AgentRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const agentPrograms = yield* makeAgentPrograms;
    const byId = ReadCache.make<string, Agent | null>(sql);
    const observers = new Set<(agentId: string) => void>();
    const read = (where: Fragment) => readAgents(sql, where);
    const requireNameFree = (agent: Pick<Agent, "id" | "name">) =>
      sql<{
        readonly id: string;
      }>`SELECT id FROM agents WHERE LOWER(name) = LOWER(${agent.name})`.pipe(
        Effect.flatMap((taken) =>
          taken.some((row) => row.id !== agent.id)
            ? new Refused({ reason: "name_taken" })
            : Effect.void,
        ),
      );

    const save = (agent: Agent) =>
      Effect.gen(function* () {
        yield* agentPrograms.lockPublishing;
        const row = yield* encodeAgent(agent).pipe(Effect.orDie);
        yield* requireNameFree(row);
        yield* sql`INSERT INTO agents (id, name, instructions, model, fallback_model,
            last_resort_model, files, network, is_conversational, has_summarizer,
            is_containerless, creator_user_id, is_published, status, role, created_at, updated_at)
          VALUES (${row.id}, ${row.name}, ${row.instructions}, ${row.model},
            ${row.fallbackModel}, ${row.lastResortModel}, ${row.files},
            ${row.permissions.network},
            ${row.isConversational}, ${row.hasSummarizer}, ${row.isContainerless},
            ${row.creatorUserId},
            ${row.isPublished}, ${row.status}, ${row.role}, ${row.createdAt}, ${row.updatedAt})
          ON CONFLICT (id) DO UPDATE SET name = excluded.name,
            instructions = excluded.instructions, model = excluded.model,
            fallback_model = excluded.fallback_model,
            last_resort_model = excluded.last_resort_model, files = excluded.files,
            network = excluded.network,
            is_conversational = excluded.is_conversational,
            has_summarizer = excluded.has_summarizer,
            is_containerless = excluded.is_containerless, is_published = excluded.is_published,
            status = excluded.status, role = excluded.role, updated_at = excluded.updated_at`;
        yield* sql`DELETE FROM agent_skills WHERE agent_id = ${agent.id}`;
        for (const skillId of new Set(agent.skills)) {
          yield* sql`INSERT INTO agent_skills (agent_id, skill_id) VALUES (${agent.id}, ${skillId})`;
        }
        yield* sql`DELETE FROM agent_capabilities WHERE agent_id = ${agent.id}`;
        for (const capabilityId of new Set(agent.capabilities)) {
          yield* sql`INSERT INTO agent_capabilities (agent_id, capability_id)
            VALUES (${agent.id}, ${capabilityId})`;
        }
        yield* agentPrograms.publish([agent]);
        yield* sql.afterCommit(
          Effect.sync(() => {
            for (const observer of observers) observer(agent.id);
          }),
        );
      }).pipe(byId.writing, sql.withTransaction, Effect.catchTags({ SqlError: Effect.die }));

    return AgentRepository.of({
      list: read(sql`1 = 1`),
      observeChanges: (observe) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            observers.add(observe);
          }),
          () =>
            Effect.sync(() => {
              observers.delete(observe);
            }),
        ),
      listSummaries: sql<{
        readonly id: string;
        readonly name: string;
        readonly isConversational: boolean;
        readonly creatorUserId: string | null;
        readonly isPublished: boolean;
        readonly status: string;
        readonly role: string;
      }>`SELECT id, name, (is_conversational = 1) AS "isConversational",
          creator_user_id AS "creatorUserId", (is_published = 1) AS "isPublished", status, role
        FROM agents ORDER BY LOWER(name), id`.pipe(
        Effect.flatMap(decodeAgentSummaries),
        Effect.orDie,
      ),
      get: (agentId) =>
        byId.get(agentId, read(sql`id = ${agentId}`).pipe(Effect.map(([agent]) => agent ?? null))),
      save,
      modify: (id, change) =>
        Effect.gen(function* () {
          yield* agentPrograms.lockPublishing;
          const [current] = yield* read(sql`id = ${id}`);
          if (current === undefined) return null;
          const agent = yield* change(current);
          yield* save(agent);
          return agent;
        }).pipe(sql.withTransaction, Effect.catchIf(SqlError.isSqlError, Effect.die)),
    });
  }),
);
