import {
  type Grant,
  isPermitted,
  type Operation,
  type Principal,
  type Standing,
} from "@t45/contracts/models/Grant";
import type { Role } from "@t45/contracts/models/User";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  /**
   * Each principal as it stands now; null for one that no longer exists. Read inside the caller's
   * transaction. An automation stands with access of its own only first in the chain, where its
   * schedule or webhook started it; under someone, it adds none and takes none.
   */
  const standingsOf = (chain: ReadonlyArray<Principal>) =>
    Effect.forEach(chain, (principal, index): Effect.Effect<Standing | null> => {
      switch (principal.kind) {
        case "user":
          return sql<{ readonly role: Role; readonly state: string }>`SELECT role, state FROM users
            WHERE id = ${principal.id}`.pipe(
            Effect.map(([row]): Standing | null =>
              row === undefined
                ? null
                : {
                    kind: "user",
                    id: principal.id,
                    role: row.role,
                    isActive: row.state === "active",
                  },
            ),
            Effect.orDie,
          );
        case "project":
          return sql<{
            readonly isArchived: number;
          }>`SELECT is_archived AS "isArchived" FROM projects
            WHERE id = ${principal.id}`.pipe(
            Effect.map(([row]): Standing | null =>
              row === undefined
                ? null
                : { kind: "project", id: principal.id, isActive: row.isArchived === 0 },
            ),
            Effect.orDie,
          );
        case "program":
          // An agent's program stands as its agent: its status, role and capabilities as they are now.
          return sql<{
            readonly kind: string;
            readonly agentStatus: string | null;
            readonly agentRole: Role | null;
            readonly capabilities: ReadonlyArray<string> | null;
            readonly automationRole: Role | null;
          }>`SELECT p.kind, a.status AS "agentStatus", a.role AS "agentRole",
              m.role AS "automationRole",
              (SELECT jsonb_agg(capability_id) FROM agent_capabilities c WHERE c.agent_id = a.id) AS capabilities
            FROM programs p
            LEFT JOIN agents a ON p.kind = 'agent' AND a.id = p.id
            LEFT JOIN automations m ON p.kind = 'automation' AND m.id = p.id
            WHERE p.id = ${principal.id}`.pipe(
            Effect.map(([row]): Standing | null => {
              if (row === undefined) return null;
              // Archiving one lets its runs under way finish.
              if (index === 0 && row.automationRole !== null)
                return {
                  kind: "automation",
                  id: principal.id,
                  role: row.automationRole,
                  isActive: true,
                };
              if (row.kind !== "agent")
                return { kind: "program", id: principal.id, isActive: true };
              return {
                kind: "agent",
                id: principal.id,
                role: row.agentRole ?? "member",
                isActive: row.agentStatus === "active",
                capabilities: row.capabilities ?? [],
              };
            }),
            Effect.orDie,
          );
      }
    });

  /** Whether a person may act in a project at all: a member of one of its steps, or one of its admins. */
  const isInProject = (userId: string, projectId: string) =>
    sql<{ readonly isIn: boolean }>`SELECT (
        EXISTS (SELECT 1 FROM step_members WHERE project_id = ${projectId} AND user_id = ${userId})
        OR EXISTS (SELECT 1 FROM projects p, jsonb_array_elements_text(p.admin_user_ids::jsonb) AS admin
          WHERE p.id = ${projectId} AND admin = ${userId})) AS "isIn"`.pipe(
      Effect.map(([row]) => row?.isIn === true),
      Effect.orDie,
    );

  /**
   * Whether everyone in a grant still stands: everyone in it is found and active, and every person
   * is still in the scope's project. Checked at each turn, claim and tool call, so a revocation
   * takes effect at the next one.
   */
  const isStanding = (grant: Grant) =>
    Effect.gen(function* () {
      const standings = yield* standingsOf(grant.chain);
      if (!isPermitted(standings, { allows: () => true })) return false;
      const projectId = grant.scope.projectId;
      if (projectId === undefined) return true;
      for (const principal of grant.chain)
        if (principal.kind === "user" && !(yield* isInProject(principal.id, projectId)))
          return false;
      return true;
    });

  /** Whether the chain may do `operation`: every participant on its own, and every agent with a capability. */
  const isAllowed = (chain: ReadonlyArray<Principal>, operation: Operation) =>
    Effect.map(standingsOf(chain), (standings) => isPermitted(standings, operation));

  const isOrgAdmin = (chain: ReadonlyArray<Principal>) =>
    Effect.gen(function* () {
      const first = chain[0];
      if (chain.length !== 1 || first?.kind !== "user") return false;
      const [standing] = yield* standingsOf([first]);
      return standing?.kind === "user" && standing.isActive && standing.role === "admin";
    });

  return {
    standingsOf,
    isStanding,
    isAllowed,
    isInProject,
    isOrgAdmin,
  };
});

export class Authority extends Context.Service<Authority, Effect.Success<typeof make>>()(
  "t45/runtime/Authority",
) {}
export const layer = Layer.effect(Authority, make);
