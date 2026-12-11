import {
  Collection,
  CollectionColumnOrder,
  CollectionExtension,
  CollectionLayout,
} from "@t45/contracts/models/Collection";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

const decodeCollections = Schema.decodeUnknownEffect(Schema.Array(Collection));
const encodeCollection = Schema.encodeEffect(
  Schema.Struct({
    ...Collection.fields,
    fields: Schema.fromJsonString(Collection.fields.fields),
    memberUserIds: Schema.fromJsonString(Collection.fields.memberUserIds),
    isPublished: Schema.BooleanFromBit,
    columnOrder: Schema.optionalKey(Schema.fromJsonString(CollectionColumnOrder)),
    layout: Schema.optionalKey(Schema.fromJsonString(CollectionLayout)),
    extension: Schema.optionalKey(Schema.fromJsonString(CollectionExtension)),
  }),
);

export class CollectionRepository extends Context.Service<
  CollectionRepository,
  {
    readonly list: Effect.Effect<ReadonlyArray<Collection>>;
    readonly listExtensions: (
      parentCollectionId: string,
    ) => Effect.Effect<ReadonlyArray<Collection>>;
    readonly get: (collectionId: string) => Effect.Effect<Collection | null>;
    readonly save: (collection: Collection) => Effect.Effect<void>;
  }
>()("t45/collections/CollectionRepository") {}

const CACHE_TTL_MS = 10_000;

export const layer = Layer.effect(
  CollectionRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const byId = new Map<string, { readonly value: Collection; readonly expiresAt: number }>();
    const read = (where: Fragment) =>
      sql<{ readonly collection: unknown }>`SELECT jsonb_build_object(
          'id', id, 'title', title, 'fields', fields::jsonb,
          'primaryKeyFieldId', primary_key_field_id, 'memberUserIds', member_user_ids::jsonb,
          'isPublished', (is_published = 1),
          'columnOrder', column_order::jsonb, 'layout', layout,
          'createdAt', created_at, 'updatedAt', updated_at)
          || CASE WHEN extension IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('extension', extension) END AS collection
        FROM collections WHERE ${where} ORDER BY LOWER(title), id`.pipe(
        Effect.flatMap((rows) => decodeCollections(rows.map((row) => row.collection))),
        Effect.orDie,
      );

    return CollectionRepository.of({
      list: read(sql`1 = 1`),
      listExtensions: (parentCollectionId) =>
        read(sql`(extension ->> 'parentCollectionId') = ${parentCollectionId}`),
      get: (collectionId) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const cached = byId.get(collectionId);
          if (cached !== undefined && cached.expiresAt > now) return cached.value;
          const [collection] = yield* read(sql`id = ${collectionId}`);
          if (collection !== undefined) {
            byId.set(collectionId, { value: collection, expiresAt: now + CACHE_TTL_MS });
          } else {
            byId.delete(collectionId);
          }
          return collection ?? null;
        }),
      save: (collection) =>
        Effect.gen(function* () {
          byId.delete(collection.id);
          const row = yield* encodeCollection(collection);
          yield* sql`INSERT INTO collections (id, title, fields, primary_key_field_id,
              member_user_ids, is_published, column_order, layout, created_at, updated_at, extension)
            VALUES (${row.id}, ${row.title}, ${row.fields}, ${row.primaryKeyFieldId},
              ${row.memberUserIds}, ${row.isPublished}, ${row.columnOrder ?? "[]"},
              ${row.layout ?? "{}"}::jsonb,
              ${row.createdAt}, ${row.updatedAt}, ${row.extension ?? null}::jsonb)
            ON CONFLICT (id) DO UPDATE SET title = excluded.title, fields = excluded.fields,
              primary_key_field_id = excluded.primary_key_field_id,
              member_user_ids = excluded.member_user_ids, column_order = excluded.column_order,
              is_published = excluded.is_published,
              layout = excluded.layout,
              extension = excluded.extension,
              updated_at = excluded.updated_at`;
          yield* sql.afterCommit(
            Effect.sync(() => {
              byId.delete(collection.id);
            }),
          );
        }).pipe(Effect.orDie),
    });
  }),
);
