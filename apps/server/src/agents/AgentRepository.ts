import { Agent, Refused } from "@t45/contracts/models/Agent";
import { AgentSummary } from "@t45/contracts/resources/Agents";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import * as ReadCache from "../persistence/ReadCache.ts";

const decodeAgents = Schema.decodeUnknownEffect(Schema.Array(Agent));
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

export class AgentRepository extends Context.Service<
  AgentRepository,
  {
    readonly list: Effect.Effect<ReadonlyArray<Agent>>;
    /** Lightweight agent metadata without instructions, files, skills, or capabilities. */
    readonly listSummaries: Effect.Effect<ReadonlyArray<AgentSummary>>;
    readonly get: (id: string) => Effect.Effect<Agent | null>;
    readonly save: (agent: Agent) => Effect.Effect<void, Refused>;
    /** Reads the agent and writes its change in one transaction; null when there is none. */
    readonly modify: (
      id: string,
      change: (current: Agent) => Effect.Effect<Agent, Refused>,
    ) => Effect.Effect<Agent | null, Refused>;
  }
>()("t45/agents/AgentRepository") {}

export const layer = Layer.effect(
  AgentRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const byId = ReadCache.make<string, Agent | null>(sql);
    const read = (where: Fragment) =>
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
      }).pipe(byId.writing, sql.withTransaction, Effect.catchTags({ SqlError: Effect.die }));

    return AgentRepository.of({
      list: read(sql`1 = 1`),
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
          const [current] = yield* read(sql`id = ${id}`);
          if (current === undefined) return null;
          const agent = yield* change(current);
          yield* save(agent);
          return agent;
        }).pipe(sql.withTransaction, Effect.catchTags({ SqlError: Effect.die })),
    });
  }),
);
