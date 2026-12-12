/*
 * The deployment's one organization. The schema seeds its row, so it always exists; the row's id
 * is this repository's business, never the model's.
 */
import { Organization } from "@t45/contracts/models/Organization";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { avatarJson, setAvatar } from "./avatars.ts";

const ID = "organization";

const decodeOrganizations = Schema.decodeUnknownEffect(Schema.Array(Organization));
const encodeUpdatedAt = Schema.encodeSync(Organization.fields.updatedAt);
const COLUMNS = `name, ${avatarJson("'/api/organization/avatar'")} AS avatar,
  created_at AS "createdAt", updated_at AS "updatedAt"`;
const read = (rows: ReadonlyArray<unknown>) =>
  decodeOrganizations(rows).pipe(
    Effect.flatMap(([organization]) => Effect.fromNullishOr(organization)),
  );

export class OrganizationRepository extends Context.Service<
  OrganizationRepository,
  {
    readonly get: Effect.Effect<Organization>;
    /** Writes the organization, with `upload` as its new logo. */
    readonly update: (
      organization: Pick<Organization, "name" | "avatar" | "updatedAt">,
      upload?: Uint8Array | null,
    ) => Effect.Effect<Organization>;
    /** The organization's logo, a PNG. */
    readonly avatarImage: Effect.Effect<Uint8Array | null>;
  }
>()("t45/org/OrganizationRepository") {}

export const layer = Layer.effect(
  OrganizationRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return OrganizationRepository.of({
      get: sql`SELECT ${sql.literal(COLUMNS)} FROM organizations WHERE id = ${ID}`.pipe(
        Effect.flatMap(read),
        Effect.orDie,
      ),
      update: ({ name, avatar, updatedAt }, upload = null) =>
        sql`UPDATE organizations SET name = ${name},
          ${setAvatar(sql, avatar, upload)},
          updated_at = ${encodeUpdatedAt(updatedAt)} WHERE id = ${ID}
          RETURNING ${sql.literal(COLUMNS)}`.pipe(Effect.flatMap(read), Effect.orDie),
      avatarImage: sql<{ readonly image: Uint8Array | null }>`
        SELECT avatar_image AS image FROM organizations WHERE id = ${ID}
      `.pipe(
        Effect.map(([row]) => row?.image ?? null),
        Effect.orDie,
      ),
    });
  }),
);
