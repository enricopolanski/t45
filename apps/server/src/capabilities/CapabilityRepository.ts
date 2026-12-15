import { Capability } from "@t45/contracts/models/Capability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import { makeAgentPrograms } from "../agents/AgentRepository.ts";
import { inJsonList } from "../persistence/JsonList.ts";

const decodeCapabilities = Schema.decodeUnknownEffect(
  Schema.Array(Schema.fromJsonString(Capability)),
);
const decodeRequiredContext = Schema.decodeUnknownEffect(Schema.Array(Schema.String));
const encodeCapability = Schema.encodeEffect(Schema.fromJsonString(Capability));

export class CapabilityRepository extends Context.Service<
  CapabilityRepository,
  {
    readonly list: Effect.Effect<ReadonlyArray<Capability>>;
    readonly get: (capabilityId: string) => Effect.Effect<Capability | null>;
    readonly listForAgent: (agentId: string) => Effect.Effect<ReadonlyArray<Capability>>;
    /** Each agent's capabilities' `requiredContext` arrays, without reading capability bundles. */
    readonly listRequiredContextsForAgents: (
      agentIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<ReadonlyArray<string>>>>;
    /**
     * Saves imported capabilities. Agents' versions carry their content, so each agent with one
     * that changed publishes its next version.
     */
    readonly saveImported: (capabilities: ReadonlyArray<Capability>) => Effect.Effect<void>;
    /** Saves the capabilities T45 ships: agents' versions name them, and each turn reads them. */
    readonly saveBuiltIns: (capabilities: ReadonlyArray<Capability>) => Effect.Effect<void>;
  }
>()("t45/capabilities/CapabilityRepository") {}

export const layer = Layer.effect(
  CapabilityRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const agentPrograms = yield* makeAgentPrograms;
    const read = (where: Fragment) =>
      sql<{ readonly definition: string }>`SELECT definition FROM capabilities
        WHERE ${where} ORDER BY id`.pipe(
        Effect.flatMap((rows) => decodeCapabilities(rows.map((row) => row.definition))),
        Effect.orDie,
      );
    const save = (capabilities: ReadonlyArray<Capability>, isBuiltIn: boolean) =>
      Effect.gen(function* () {
        yield* agentPrograms.lockPublishing;
        const changed: Array<string> = [];
        for (const capability of capabilities) {
          const definition = yield* encodeCapability(capability);
          const written = yield* sql`INSERT INTO capabilities (id, definition, is_built_in)
            VALUES (${capability.id}, ${definition}, ${isBuiltIn ? 1 : 0})
            ON CONFLICT (id) DO UPDATE SET definition = excluded.definition,
              is_built_in = excluded.is_built_in
            WHERE (capabilities.definition, capabilities.is_built_in)
              IS DISTINCT FROM (excluded.definition, excluded.is_built_in)
            RETURNING id`;
          if (written.length > 0) changed.push(capability.id);
        }
        yield* agentPrograms.publish(yield* agentPrograms.listWithCapabilities(changed));
      }).pipe(sql.withTransaction, Effect.orDie);

    return CapabilityRepository.of({
      list: read(sql`1 = 1`),
      get: (capabilityId) =>
        read(sql`id = ${capabilityId}`).pipe(Effect.map(([capability]) => capability ?? null)),
      listForAgent: (agentId) =>
        read(sql`id IN (SELECT capability_id FROM agent_capabilities WHERE agent_id = ${agentId})`),
      listRequiredContextsForAgents: (agentIds) =>
        agentIds.length === 0
          ? Effect.succeed(new Map())
          : sql<{ readonly agentId: string; readonly requiredContext: unknown }>`
              SELECT ac.agent_id AS "agentId",
                     COALESCE(c.definition::jsonb -> 'requiredContext', '[]'::jsonb) AS "requiredContext"
              FROM agent_capabilities ac
              JOIN capabilities c ON c.id = ac.capability_id
              WHERE ${inJsonList(sql, "ac.agent_id", agentIds)}
              ORDER BY ac.agent_id, c.id`.pipe(
              Effect.flatMap((rows) =>
                Effect.forEach(rows, (row) =>
                  decodeRequiredContext(row.requiredContext).pipe(
                    Effect.map((requiredContext) => [row.agentId, requiredContext] as const),
                  ),
                ),
              ),
              Effect.map((entries) => {
                const byAgent = new Map<string, Array<ReadonlyArray<string>>>();
                for (const [agentId, requiredContext] of entries) {
                  const list = byAgent.get(agentId);
                  if (list === undefined) byAgent.set(agentId, [requiredContext]);
                  else list.push(requiredContext);
                }
                return byAgent as ReadonlyMap<string, ReadonlyArray<ReadonlyArray<string>>>;
              }),
              Effect.orDie,
            ),
      saveImported: (capabilities) => save(capabilities, false),
      saveBuiltIns: (capabilities) => save(capabilities, true),
    });
  }),
);
