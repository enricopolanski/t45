import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { openAutomation } from "../programs/AutomationActor.ts";

/** All operations run under the owning ticket's lock. */
export const makeAutomationActors = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    get: (stepId: string) =>
      sql<{
        snapshot: string;
      }>`SELECT snapshot FROM automation_actors WHERE step_id=${stepId}`.pipe(
        Effect.map(([row]) => openAutomation(stepId, row?.snapshot ?? null)),
        Effect.orDie,
      ),
    save: (ticketId: string, stepId: string, actor: ReturnType<typeof openAutomation>) =>
      sql`INSERT INTO automation_actors (ticket_id,step_id,snapshot) VALUES (${ticketId},${stepId},${actor.snapshot()})
      ON CONFLICT (step_id) DO UPDATE SET snapshot=excluded.snapshot`.pipe(
        Effect.orDie,
        Effect.asVoid,
      ),
    remove: (stepId: string) =>
      sql`DELETE FROM automation_actors WHERE step_id=${stepId}`.pipe(Effect.orDie, Effect.asVoid),
  };
});
