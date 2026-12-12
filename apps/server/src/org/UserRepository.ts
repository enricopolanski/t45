/*
 * The organization's users: one validated identity each, keyed by the token's `sub`, with its role,
 * lifecycle state and profile. The repository stores them; it does not verify identity tokens or
 * mint sessions.
 */
import { type Locale, User } from "@t45/contracts/models/User";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";
import { transactionFor } from "../persistence/Transaction.ts";

import * as ReadCache from "../persistence/ReadCache.ts";
import { avatarJson, setAvatar } from "./avatars.ts";

const decodeUsers = Schema.decodeUnknownEffect(Schema.Array(User));
const encodeUser = Schema.encodeEffect(User);
const encodeCreatedAt = Schema.encodeSync(User.fields.createdAt);

const COLUMNS = `id, role, state, email, display_name AS "displayName",
  ${avatarJson("'/api/avatars/' || id")} AS avatar,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

export class UserRepository extends Context.Service<
  UserRepository,
  {
    /** Serializes membership decisions across people and agents, including first and last admin checks. */
    readonly withMembershipLock: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Oldest first. */
    readonly list: Effect.Effect<ReadonlyArray<User>>;
    readonly get: (userId: string) => Effect.Effect<User | null>;
    /**
     * Registers a validated identity. The first on a fresh deployment becomes the active admin, in the
     * insert itself; every later one is a pending member.
     */
    readonly register: (identity: {
      readonly id: string;
      readonly email: string;
      readonly displayName: string;
      readonly createdAt: User["createdAt"];
    }) => Effect.Effect<User>;
    /** Writes the user, with `upload` as its new avatar image. */
    readonly update: (user: User, upload?: Uint8Array | null) => Effect.Effect<User>;
    readonly setLocale: (userId: string, locale: Locale | null) => Effect.Effect<void>;
    /** Removes a declined registration after its sessions have been revoked. */
    readonly remove: (userId: string) => Effect.Effect<void>;
    /** The user's avatar image, a PNG. */
    readonly avatarImage: (userId: string) => Effect.Effect<Uint8Array | null>;
  }
>()("t45/org/UserRepository") {}

export const layer = Layer.effect(
  UserRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const byId = ReadCache.make<string, User | null>(sql);
    const withMembershipLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      transactionFor(sql)(
        Effect.andThen(sql`LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`, effect),
      );
    const savedUser = (rows: ReadonlyArray<unknown>) =>
      decodeUsers(rows).pipe(
        Effect.flatMap(([user]) => Effect.fromNullishOr(user)),
        Effect.orDie,
      );
    const select = (where: Fragment) =>
      sql`SELECT ${sql.literal(COLUMNS)} FROM users WHERE ${where} ORDER BY created_at, id`.pipe(
        Effect.flatMap(decodeUsers),
        Effect.orDie,
      );

    return UserRepository.of({
      withMembershipLock,
      list: select(sql`1 = 1`),
      get: (userId) =>
        byId.get(userId, select(sql`id = ${userId}`).pipe(Effect.map(([user]) => user ?? null))),
      register: (identity) => {
        const at = encodeCreatedAt(identity.createdAt);
        return sql`
                INSERT INTO users (id, role, state, email, display_name, created_at,
                  updated_at)
                SELECT ${identity.id},
                  CASE WHEN EXISTS (SELECT 1 FROM users) THEN 'member' ELSE 'admin' END,
                  CASE WHEN EXISTS (SELECT 1 FROM users) THEN 'pending' ELSE 'active' END,
                  ${identity.email}, ${identity.displayName}, ${at}, ${at}
                RETURNING ${sql.literal(COLUMNS)}
              `.pipe(Effect.flatMap(savedUser), withMembershipLock, byId.writing, Effect.orDie);
      },
      update: (user, upload = null) =>
        Effect.gen(function* () {
          const row = yield* encodeUser(user);
          return yield* sql`UPDATE users SET role = ${row.role}, state = ${row.state}, email = ${row.email},
            display_name = ${row.displayName}, ${setAvatar(sql, user.avatar, upload)},
            updated_at = ${row.updatedAt} WHERE id = ${row.id} RETURNING ${sql.literal(COLUMNS)}`.pipe(
            Effect.flatMap(savedUser),
          );
        }).pipe(byId.writing, Effect.orDie),
      setLocale: (userId, locale) =>
        sql`UPDATE users SET locale = ${locale} WHERE id = ${userId}`.pipe(
          Effect.asVoid,
          byId.writing,
          Effect.orDie,
        ),
      remove: (userId) =>
        sql`DELETE FROM users WHERE id = ${userId}`.pipe(Effect.asVoid, byId.writing, Effect.orDie),
      avatarImage: (userId) =>
        sql<{ readonly image: Uint8Array | null }>`
          SELECT avatar_image AS image FROM users WHERE id = ${userId}
        `.pipe(
          Effect.map(([row]) => row?.image ?? null),
          Effect.orDie,
        ),
    });
  }),
);
