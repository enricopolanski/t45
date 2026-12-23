import { CollectionRecord, type RecordFilters } from "@t45/contracts/models/Collection";
import type { Field } from "@t45/contracts/models/Field";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

import { inJsonList } from "../persistence/JsonList.ts";

const decodeRecords = Schema.decodeUnknownEffect(Schema.Array(CollectionRecord));
const decodeRecordList = Schema.decodeUnknownEffect(Schema.Array(CollectionRecord));
/** A menu's choices, as `[value, count, link]` in the order the search sorted them. */
const decodeChoices = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Tuple([
      Schema.Union([Schema.String, Schema.Number]),
      Schema.Number,
      Schema.NullOr(Schema.String),
    ]),
  ),
);
const encodeRecord = Schema.encodeEffect(
  Schema.Struct({
    ...CollectionRecord.fields,
    values: Schema.fromJsonString(CollectionRecord.fields.values),
  }),
);

/** The fewest letters of a word the trigram text index finds. */
const TRIGRAM = 3;
/** How many of the records linking one are listed. */
const LINKING_LIMIT = 20;
/** How many records one transaction of the background indexing reads. */
const INDEX_BATCH = 500;
/** How many batches one run indexes; runs come a minute apart. */
const INDEX_BATCHES_PER_RUN = 20;

const escapeLike = (word: string) =>
  word.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");

/** PostgreSQL JSONB rejects NUL escapes (`\u0000`) inside strings. */
const stripNullEscapes = (json: string) => json.replaceAll("\\u0000", "");

/** Which records a search finds: all must hold. */
export interface RecordSearch {
  readonly collectionId: string;
  /** Words that each appear, ignoring case, in one of `fields`, or of the text values when null. */
  readonly words: ReadonlyArray<string>;
  readonly fields: ReadonlyArray<string> | null;
  /** Values top-level fields hold exactly, or ranges they lie within, by field id. */
  readonly filters: typeof RecordFilters.Type;
  /** The top-level fields holding lists: a filter matches one of their items. */
  readonly listFieldIds: ReadonlyArray<string>;
}

type Filters = RecordSearch["filters"];
type RecordPage = RecordSearch & { readonly offset: number; readonly limit: number };
type ValueField = {
  readonly fieldId: string;
  readonly linkFieldId?: string;
  /** Whether the field holds a list, whose items are counted. */
  readonly isList?: boolean;
};
type CountedValue = { readonly value: string | number; readonly count: number };
type FilterChoice = CountedValue & { readonly link?: string };
type ValueCountRow = CountedValue & { readonly link: string | null };

export class CollectionRecordRepository extends Context.Service<
  CollectionRecordRepository,
  {
    readonly get: (collectionId: string, key: string) => Effect.Effect<CollectionRecord | null>;
    readonly keys: (collectionId: string) => Effect.Effect<ReadonlyArray<string>>;
    readonly listByKeys: (
      collectionId: string,
      keys: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<CollectionRecord>>;
    /** The records whose top-level field holds a URL of one of these pages (`pageOf`). */
    readonly listByPages: (
      collectionId: string,
      fieldId: string,
      pages: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<CollectionRecord>>;
    readonly observeChanges: (
      onChange: (collectionId: string, key: string) => void,
    ) => Effect.Effect<void, never, import("effect/Scope").Scope>;
    readonly hasAny: (collectionId: string) => Effect.Effect<boolean>;
    /** Whether any record holds a value of the top-level field, or within it for a group. */
    readonly holdsField: (collectionId: string, fieldId: string) => Effect.Effect<boolean>;
    /** The records linking the one with `key` by the field at the end of `path`: how many, and the first. */
    readonly listLinking: (
      collectionId: string,
      path: ReadonlyArray<Field>,
      key: string,
    ) => Effect.Effect<{
      readonly recordCount: number;
      readonly keys: ReadonlyArray<string>;
    }>;
    /** A page of matches in key order, with counts and choices for the requested filters. */
    readonly searchPage: (
      search: RecordPage,
      choiceFields: ReadonlyArray<ValueField>,
    ) => Effect.Effect<{
      readonly records: ReadonlyArray<CollectionRecord>;
      readonly matchCount: number;
      readonly totalCount: number;
      readonly filterChoices: Readonly<Record<string, ReadonlyArray<FilterChoice>>>;
    }>;
    /** The distinct values a top-level field holds across the collection, up to 500; a list's items. */
    readonly listValues: (
      collectionId: string,
      field: ValueField,
    ) => Effect.Effect<ReadonlyArray<FilterChoice>>;
    /** Adds the record, or replaces the values of the one with its key, keeping its creation. */
    readonly save: (record: CollectionRecord) => Effect.Effect<CollectionRecord>;
    readonly remove: (collectionId: string, key: string) => Effect.Effect<void>;
    /** Stores a record's secret fields' values apart from it, by field id; null forgets one. */
    readonly saveSecrets: (
      collectionId: string,
      key: string,
      secrets: Readonly<Record<string, string | null>>,
    ) => Effect.Effect<void>;
    /** Each record holding the secret `fieldId`, with its values and that secret, oldest first. */
    readonly secretsOf: (
      collectionId: string,
      fieldId: string,
    ) => Effect.Effect<ReadonlyArray<CollectionRecord & { readonly secret: Redacted.Redacted }>>;
    /** Reads from one snapshot and commits any writes together. */
    readonly transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("t45/collections/CollectionRecordRepository") {}

export const layer = Layer.effect(
  CollectionRecordRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const observers = new Set<(collectionId: string, key: string) => void>();
    const publishChange = (collectionId: string, key: string) =>
      sql.afterCommit(
        Effect.sync(() => {
          for (const observer of observers) observer(collectionId, key);
        }),
      );
    const recordJson = sql.literal(`jsonb_build_object('collectionId', collection_id, 'key', key,
      'values', field_values, 'createdAt', created_at, 'updatedAt', updated_at)`);
    const read = (where: Fragment) =>
      sql<{ readonly record: unknown }>`SELECT ${recordJson} AS record
        FROM collection_records WHERE ${where}`.pipe(
        Effect.flatMap((rows) => decodeRecords(rows.map((row) => row.record))),
        Effect.orDie,
      );

    const valueOf = (fieldId: string) => sql`(field_values -> ${fieldId}::text)`;
    const contains = (value: Fragment, word: string) =>
      sql`strpos(LOWER(${value} #>> '{}'), LOWER(${word})) > 0`;
    const rangeBound = (value: Fragment, op: ">=" | "<=", bound: number | string) => {
      const kind = typeof bound === "number" ? "number" : "string";
      const literalOp = op === ">=" ? sql.literal(">=") : sql.literal("<=");
      return sql`(jsonb_typeof(${value}) = ${kind} AND ${value} ${literalOp} ${JSON.stringify(bound)}::jsonb)`;
    };
    const matchFilters = (
      filters: Filters,
      value: (fieldId: string) => Fragment,
      listFieldIds: ReadonlyArray<string>,
    ) =>
      sql.and(
        Object.entries(filters).flatMap(([fieldId, filter]) => {
          if (typeof filter === "object")
            return [
              ...(filter.min === undefined ? [] : [rangeBound(value(fieldId), ">=", filter.min)]),
              ...(filter.max === undefined ? [] : [rangeBound(value(fieldId), "<=", filter.max)]),
            ];
          const wanted = sql`${JSON.stringify(filter)}::jsonb`;
          return listFieldIds.includes(fieldId)
            ? [
                sql`EXISTS (SELECT 1 FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(${value(fieldId)}) = 'array' THEN ${value(fieldId)} ELSE '[]'::jsonb END
                ) AS elem WHERE elem = ${wanted})`,
              ]
            : [sql`${value(fieldId)} IS NOT DISTINCT FROM ${wanted}`];
        }),
      );
    /** Where a field's values are counted from: a list's items, each its own value. */
    const countedValues = (source: Fragment, value: Fragment, isList: boolean) =>
      isList
        ? {
            source: sql`${source} CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END
            ) AS item`,
            value: sql`item`,
          }
        : { source, value };
    const matchText = ({ collectionId, words, fields }: RecordSearch) =>
      sql.and([
        sql`collection_id = ${collectionId}`,
        ...words.map((word) =>
          fields === null
            ? sql`EXISTS (SELECT 1 FROM jsonb_each(field_values) AS entry
                WHERE jsonb_typeof(entry.value) = 'string'
                  AND strpos(LOWER(entry.value #>> '{}'), LOWER(${word})) > 0)`
            : sql.or(fields.map((fieldId) => contains(valueOf(fieldId), word))),
        ),
      ]);
    const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      sql.withTransaction(effect).pipe(Effect.catchTags({ SqlError: Effect.die }));
    /**
     * The records a search reads its fields from. `indexedWords`, when given, are words the
     * collection's trigram text index looks up first: only the records holding all of them are read.
     */
    const searchSource = (
      collectionId: string,
      fields: ReadonlyArray<string> | null,
      indexedWords: ReadonlyArray<string> = [],
    ) => {
      if (fields === null) return sql`collection_records`;
      const indexed =
        indexedWords.length === 0
          ? sql``
          : sql`AND key IN (SELECT text.key FROM collection_record_text text
              WHERE text.collection_id = ${collectionId}
                AND ${sql.and(
                  indexedWords.map(
                    (word) => sql`text.body ILIKE ${`%${escapeLike(word)}%`} ESCAPE '\\'`,
                  ),
                )})`;
      const missingFields = sql`
        SELECT value FROM jsonb_array_elements_text(${JSON.stringify(fields)}::jsonb) AS value
        EXCEPT SELECT field_id FROM collection_search_fields WHERE collection_id = ${collectionId}
      `;
      // The projection lacks fields it doesn't hold, and holds the last layout's while being redone.
      const isUncovered = sql`EXISTS (${missingFields}) OR EXISTS (
        SELECT 1 FROM collection_record_search_state WHERE collection_id = ${collectionId})`;
      return sql`(
        SELECT * FROM (SELECT collection_id, key, field_values FROM collection_record_search
          WHERE collection_id = ${collectionId} ${indexed}
          LIMIT CASE WHEN ${isUncovered} THEN 0 ELSE NULL END) AS covered_records
        UNION ALL
        SELECT * FROM (SELECT collection_id, key, field_values FROM collection_records
          WHERE collection_id = ${collectionId}
          LIMIT CASE WHEN ${isUncovered} THEN NULL ELSE 0 END) AS fallback_records
      ) AS search_records`;
    };
    const queryValueCounts = (
      source: Fragment,
      where: Fragment,
      value: Fragment,
      link: Fragment | undefined,
      selected?: Filters[string],
    ) => {
      const selectedFirst =
        selected === undefined
          ? sql``
          : sql`(value IS NOT DISTINCT FROM ${JSON.stringify(selected)}::jsonb) DESC,`;
      return sql<ValueCountRow>`SELECT
          value, count, link
        FROM (
          SELECT
            ${value} AS value,
            COUNT(*)::int AS count,
            ${link === undefined ? sql`NULL::text` : sql`MIN(${link} #>> '{}')`} AS link
          FROM ${source}
          WHERE ${where} AND ${value} IS NOT NULL AND jsonb_typeof(${value}) <> 'null'
          GROUP BY ${value}
        ) AS grouped_values
        ORDER BY ${selectedFirst} value LIMIT 500`;
    };
    const asChoice = ({ value, count, link }: ValueCountRow): FilterChoice =>
      link === null ? { value, count } : { value, count, link };

    /** The fields of a collection whose values the value index holds for every record. */
    const valueIndexedFields = (collectionId: string) =>
      sql<{ readonly fieldId: string }>`SELECT field_id AS "fieldId" FROM collection_value_index
        WHERE collection_id = ${collectionId} AND is_complete = 1 AND is_removed = 0`.pipe(
        Effect.map((rows) => new Set(rows.map(({ fieldId }) => fieldId))),
      );
    /** The keys of the records whose value-indexed field holds the filter's value, or lies in its range. */
    const filteredKeys = (collectionId: string, fieldId: string, filter: Filters[string]) =>
      sql`SELECT key FROM collection_record_values
        WHERE collection_id = ${collectionId} AND field_id = ${fieldId} AND ${
          typeof filter === "object"
            ? sql.and([
                ...(filter.min === undefined ? [] : [rangeBound(sql`value`, ">=", filter.min)]),
                ...(filter.max === undefined ? [] : [rangeBound(sql`value`, "<=", filter.max)]),
              ])
            : sql`value = ${JSON.stringify(filter)}::jsonb`
        }`;
    /**
     * A value-indexed field's values, counted among the records `keys` selects, or all of them
     * without it, each with the link one of their records holds in `linkFieldId`.
     */
    const indexedValueCounts = (
      collectionId: string,
      { fieldId, linkFieldId }: ValueField,
      keys: Fragment | null,
      selected?: Filters[string],
    ) => {
      const counted =
        keys === null
          ? sql`SELECT value, count, (SELECT key FROM collection_record_values sample
                WHERE sample.collection_id = ${collectionId} AND sample.field_id = ${fieldId}
                  AND sample.value = counted.value LIMIT 1) AS sample_key
              FROM collection_value_counts counted
              WHERE collection_id = ${collectionId} AND field_id = ${fieldId}`
          : sql`SELECT held.value, COUNT(*)::int AS count, MIN(held.key) AS sample_key
              FROM (${keys}) AS matched
              JOIN collection_record_values held
                ON held.collection_id = ${collectionId} AND held.key = matched.key
                  AND held.field_id = ${fieldId}
              GROUP BY held.value`;
      const link =
        linkFieldId === undefined
          ? sql`NULL::text`
          : sql`(SELECT (field_values ->> ${linkFieldId}::text) FROM collection_records
              WHERE collection_id = ${collectionId} AND key = sample_key)`;
      const selectedFirst =
        selected === undefined
          ? sql``
          : sql`(value IS NOT DISTINCT FROM ${JSON.stringify(selected)}::jsonb) DESC,`;
      return sql<ValueCountRow>`SELECT value, count, ${link} AS link FROM (${counted}) AS counted_values
        ORDER BY ${selectedFirst} value LIMIT 500`;
    };

    const searchPage = Effect.fnUntraced(function* (
      search: RecordPage,
      choiceFields: ReadonlyArray<ValueField>,
    ) {
      const { collectionId, filters, listFieldIds, limit, offset } = search;
      const fields = [...new Map(choiceFields.map((field) => [field.fieldId, field])).values()];
      const filterIds = Object.keys(filters);
      const hasCriteria = search.words.length > 0 || filterIds.length > 0;
      const inCollection = sql`collection_id = ${collectionId}`;
      const projectedFields = new Set(filterIds);
      for (const { fieldId, linkFieldId } of fields) {
        projectedFields.add(fieldId);
        if (linkFieldId !== undefined) projectedFields.add(linkFieldId);
      }
      const indexedWords = search.words.filter((word) => [...word].length >= TRIGRAM);
      const [isIndexed] =
        indexedWords.length === 0
          ? [false]
          : yield* sql<{ readonly isComplete: number }>`SELECT is_complete AS "isComplete"
              FROM collection_record_text_state WHERE collection_id = ${collectionId}`.pipe(
              Effect.map((rows) => rows.map((row) => row.isComplete === 1)),
            );
      const valueIndexed =
        search.words.length === 0 ? yield* valueIndexedFields(collectionId) : new Set<string>();
      const isValueIndexed =
        search.words.length === 0 &&
        [...filterIds, ...fields.map(({ fieldId }) => fieldId)].every((id) => valueIndexed.has(id));
      const ctes: Array<Fragment> = [];
      const choices: Array<Fragment> = [];
      let matching = sql`SELECT key FROM collection_records WHERE ${inCollection}`;
      if (isValueIndexed) {
        const matchesOf = (applied: Filters) => {
          const [first, ...rest] = Object.entries(applied).map(([fieldId, filter]) =>
            filteredKeys(collectionId, fieldId, filter),
          );
          return first === undefined
            ? null
            : sql`SELECT DISTINCT key FROM (${first}) AS first_keys
                WHERE ${sql.and(rest.map((keys) => sql`key IN (${keys})`))}`;
        };
        matching = matchesOf(filters) ?? matching;
        for (const field of fields) {
          const { [field.fieldId]: selected, ...otherFilters } = filters;
          const keys =
            selected !== undefined
              ? matchesOf(otherFilters)
              : hasCriteria
                ? sql`SELECT key FROM matching_keys`
                : null;
          choices.push(
            sql`, COALESCE((SELECT jsonb_agg(jsonb_build_array(value, count, link))
                FROM (${indexedValueCounts(collectionId, field, keys, selected)}) AS choice_rows), '[]'::jsonb)
              AS ${sql(`choices_${choices.length}`)}`,
          );
        }
      } else {
        const source = searchSource(
          collectionId,
          search.words.length === 0
            ? [...projectedFields]
            : search.fields === null
              ? null
              : [...projectedFields, ...search.fields],
          isIndexed === true ? indexedWords : [],
        );
        if (hasCriteria)
          matching = sql`SELECT key FROM ${source}
            WHERE ${matchText(search)} AND ${matchFilters(filters, valueOf, listFieldIds)}`;

        if (fields.length > 0) {
          const columns = new Map(
            [...projectedFields].map((fieldId, index) => [fieldId, sql`${sql(`field_${index}`)}`]),
          );
          const projectedValue = (fieldId: string) => columns.get(fieldId)!;
          const projection = [...columns].map(
            ([fieldId, column]) => sql`${valueOf(fieldId)} AS ${column}`,
          );
          ctes.push(sql`projected AS MATERIALIZED (
            SELECT ${hasCriteria ? sql`key,` : sql``} ${sql.csv(projection)}
            FROM ${source} WHERE ${matchText(search)}
          )`);
          if (hasCriteria) {
            matching = sql`SELECT key FROM projected
              WHERE ${matchFilters(filters, projectedValue, listFieldIds)}`;
          }
          for (const { fieldId, linkFieldId } of fields) {
            const { [fieldId]: selected, ...otherFilters } = filters;
            const counted = countedValues(
              sql`projected`,
              projectedValue(fieldId),
              listFieldIds.includes(fieldId),
            );
            const counts = queryValueCounts(
              counted.source,
              matchFilters(otherFilters, projectedValue, listFieldIds),
              counted.value,
              linkFieldId === undefined ? undefined : projectedValue(linkFieldId),
              selected,
            );
            choices.push(
              sql`, COALESCE((SELECT jsonb_agg(jsonb_build_array(value, count, link))
                  FROM (${counts}) AS choice_rows), '[]'::jsonb)
                AS ${sql(`choices_${choices.length}`)}`,
            );
          }
        }
      }

      if (hasCriteria) {
        ctes.push(sql`matching_keys AS MATERIALIZED (${matching})`);
        matching = sql`SELECT key FROM matching_keys`;
      }
      ctes.push(sql`page AS (${matching} ORDER BY key LIMIT ${limit} OFFSET ${offset})`);
      const [row] = yield* sql<{
        readonly records: unknown;
        readonly matchCount: number | null;
        readonly totalCount: number;
        readonly [choices: `choices_${number}`]: unknown;
      }>`WITH ${sql.csv(ctes)}
        SELECT
          COALESCE((SELECT jsonb_agg(record ORDER BY key) FROM (SELECT key, ${recordJson} AS record
            FROM collection_records
            WHERE ${inCollection} AND key IN (SELECT key FROM page)) AS page_rows), '[]'::jsonb) AS records,
          ${hasCriteria ? sql`(SELECT COUNT(*)::int FROM matching_keys)` : sql`NULL::int`} AS "matchCount",
          COALESCE((SELECT count FROM collection_record_counts WHERE ${inCollection}), 0)
            AS "totalCount"
        ${sql.join(" ", false)(choices)}`;
      const totalCount = row?.totalCount ?? 0;
      const filterChoices: Record<string, ReadonlyArray<FilterChoice>> = {};
      for (const [index, { fieldId }] of fields.entries()) {
        const counted = yield* decodeChoices(row?.[`choices_${index}`] ?? []);
        filterChoices[fieldId] = counted.map(([value, count, link]) =>
          asChoice({ value, count, link }),
        );
      }
      return {
        records: yield* decodeRecordList(row?.records ?? []),
        matchCount: row?.matchCount ?? totalCount,
        totalCount,
        filterChoices,
      };
    }, Effect.orDie);

    /** The keys of the next batch of a collection's records after `afterKey`, in order. */
    const batchKeys = (collectionId: string, afterKey: string) =>
      sql<{ readonly key: string }>`SELECT key FROM collection_records
        WHERE collection_id = ${collectionId} AND key > ${afterKey}
        ORDER BY key LIMIT ${INDEX_BATCH}`;

    const indexTexts = Effect.gen(function* () {
      const [next] = yield* sql<{ readonly collectionId: string; readonly afterKey: string }>`
        SELECT searched.collection_id AS "collectionId", COALESCE(state.after_key, '') AS "afterKey"
        FROM (SELECT DISTINCT collection_id FROM collection_search_fields) searched
        LEFT JOIN collection_record_text_state state USING (collection_id)
        WHERE state.is_complete IS DISTINCT FROM 1 LIMIT 1`;
      if (next === undefined) return false;
      const { collectionId, afterKey } = next;
      const keys = yield* batchKeys(collectionId, afterKey);
      const lastKey = keys.at(-1)?.key ?? afterKey;
      yield* sql`INSERT INTO collection_record_text (collection_id, key, body)
        SELECT collection_id, key, body FROM (
          SELECT record.collection_id, record.key,
            collection_record_text_body(record.collection_id, record.field_values) AS body
          FROM collection_records record
          WHERE record.collection_id = ${collectionId} AND record.key > ${afterKey}
            AND record.key <= ${lastKey}) AS batch
        WHERE body IS NOT NULL
        ON CONFLICT (collection_id, key) DO UPDATE SET body = EXCLUDED.body
          WHERE collection_record_text.body IS DISTINCT FROM EXCLUDED.body`;
      yield* sql`INSERT INTO collection_record_text_state (collection_id, after_key, is_complete)
        VALUES (${collectionId}, ${lastKey}, ${keys.length < INDEX_BATCH ? 1 : 0})
        ON CONFLICT (collection_id) DO UPDATE
          SET after_key = EXCLUDED.after_key, is_complete = EXCLUDED.is_complete`;
      return true;
    });
    const projectRecords = Effect.gen(function* () {
      const [next] = yield* sql<{ readonly collectionId: string; readonly afterKey: string }>`
        SELECT collection_id AS "collectionId", after_key AS "afterKey"
        FROM collection_record_search_state LIMIT 1`;
      if (next === undefined) return false;
      const { collectionId, afterKey } = next;
      const keys = yield* batchKeys(collectionId, afterKey);
      const lastKey = keys.at(-1)?.key ?? afterKey;
      const inBatch = sql`collection_id = ${collectionId} AND key > ${afterKey} AND key <= ${lastKey}`;
      yield* sql`DELETE FROM collection_record_search WHERE ${inBatch}`;
      yield* sql`INSERT INTO collection_record_search
        SELECT * FROM collection_search_projection WHERE ${inBatch}`;
      yield* keys.length < INDEX_BATCH
        ? sql`DELETE FROM collection_record_search_state WHERE collection_id = ${collectionId}`
        : sql`UPDATE collection_record_search_state SET after_key = ${lastKey}
            WHERE collection_id = ${collectionId}`;
      return true;
    });
    const indexValues = Effect.gen(function* () {
      const [next] = yield* sql<{ readonly collectionId: string; readonly afterKey: string }>`
        SELECT collection_id AS "collectionId", after_key AS "afterKey" FROM collection_value_index
        WHERE is_complete = 0 AND is_removed = 0 LIMIT 1`;
      if (next === undefined) return false;
      const { collectionId, afterKey } = next;
      const keys = yield* batchKeys(collectionId, afterKey);
      const lastKey = keys.at(-1)?.key ?? afterKey;
      const fields = sql`SELECT field_id FROM collection_value_index
        WHERE collection_id = ${collectionId} AND after_key = ${afterKey}
          AND is_complete = 0 AND is_removed = 0`;
      yield* sql`DELETE FROM collection_record_values
        WHERE collection_id = ${collectionId} AND key > ${afterKey} AND key <= ${lastKey}
          AND field_id IN (${fields})`;
      yield* sql`INSERT INTO collection_record_values (collection_id, field_id, value, key)
        SELECT record.collection_id, field.field_id, item, record.key
        FROM collection_records record
        CROSS JOIN (${fields}) AS field
        CROSS JOIN LATERAL collection_field_items(record.field_values -> field.field_id) AS item
        WHERE record.collection_id = ${collectionId} AND record.key > ${afterKey}
          AND record.key <= ${lastKey}
          AND jsonb_typeof(item) IN ('string', 'number', 'boolean')
        ON CONFLICT DO NOTHING`;
      yield* sql`UPDATE collection_value_index
        SET after_key = ${lastKey}, is_complete = ${keys.length < INDEX_BATCH ? 1 : 0}
        WHERE collection_id = ${collectionId} AND field_id IN (${fields})`;
      return true;
    });
    const removeValues = Effect.gen(function* () {
      const [next] = yield* sql<{ readonly collectionId: string; readonly fieldId: string }>`
        SELECT collection_id AS "collectionId", field_id AS "fieldId" FROM collection_value_index
        WHERE is_removed = 1 LIMIT 1`;
      if (next === undefined) return false;
      const { collectionId, fieldId } = next;
      const inField = sql`collection_id = ${collectionId} AND field_id = ${fieldId}`;
      const removed = yield* sql`DELETE FROM collection_record_values WHERE ${inField}
        AND (value, key) IN (SELECT value, key FROM collection_record_values WHERE ${inField}
          LIMIT ${INDEX_BATCH})
        RETURNING key`;
      if (removed.length < INDEX_BATCH)
        yield* sql`DELETE FROM collection_value_index WHERE ${inField} AND is_removed = 1`;
      return true;
    });
    /** Takes one batch of the first indexing that has work left: whether there was any. */
    const indexStep = Effect.gen(function* () {
      for (const step of [projectRecords, indexValues, removeValues, indexTexts])
        if (yield* transaction(step)) return true;
      return false;
    }).pipe(Effect.orDie);
    const indexAll = Effect.gen(function* () {
      for (let batch = 0; batch < INDEX_BATCHES_PER_RUN && (yield* indexStep); batch += 1)
        yield* Effect.sleep("20 millis");
    });
    yield* indexAll.pipe(
      Effect.catchDefect((cause) => Effect.logWarning("Indexing collections failed", { cause })),
      Effect.repeat(Schedule.spaced("1 minute")),
      Effect.forkScoped,
    );

    return CollectionRecordRepository.of({
      transaction,
      keys: (collectionId) =>
        sql<{ readonly key: string }>`SELECT key FROM collection_records
          WHERE collection_id = ${collectionId} ORDER BY key`.pipe(
          Effect.map((rows) => rows.map(({ key }) => key)),
          Effect.orDie,
        ),
      listByKeys: (collectionId, keys) =>
        keys.length === 0
          ? Effect.succeed([])
          : read(sql`collection_id = ${collectionId} AND ${inJsonList(sql, "key", keys)}`),
      listByPages: (collectionId, fieldId, pages) =>
        pages.length === 0
          ? Effect.succeed([])
          : read(sql`collection_id = ${collectionId} AND key IN (
              WITH url AS MATERIALIZED (
                SELECT key, trim(LOWER(${valueOf(fieldId)} #>> '{}')) AS u
                FROM collection_records
                WHERE collection_id = ${collectionId} AND ${valueOf(fieldId)} IS NOT NULL),
              no_scheme AS MATERIALIZED (SELECT key,
                CASE WHEN strpos(u, '://') > 0 THEN substr(u, strpos(u, '://') + 3) ELSE u END AS u
                FROM url),
              no_fragment AS MATERIALIZED (SELECT key,
                CASE WHEN strpos(u, '#') > 0 THEN substr(u, 1, strpos(u, '#') - 1) ELSE u END AS u
                FROM no_scheme),
              no_query AS MATERIALIZED (SELECT key,
                CASE WHEN strpos(u, '?') > 0 THEN substr(u, 1, strpos(u, '?') - 1) ELSE u END AS u
                FROM no_fragment)
              SELECT key FROM no_query
              WHERE rtrim(CASE WHEN u LIKE 'www.%' THEN substr(u, 5) ELSE u END, '/')
                IN (SELECT value FROM jsonb_array_elements_text(${JSON.stringify(pages)}::jsonb) AS value))`),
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
      get: (collectionId, key) =>
        read(sql`collection_id = ${collectionId} AND key = ${key}`).pipe(
          Effect.map(([record]) => record ?? null),
        ),
      hasAny: (collectionId) =>
        sql`SELECT 1 FROM collection_records WHERE collection_id = ${collectionId} LIMIT 1`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        ),
      // A group's values sit under dotted keys: "group.child", "group.row.child".
      holdsField: (collectionId, fieldId) =>
        sql`SELECT 1 FROM collection_records
            CROSS JOIN LATERAL jsonb_object_keys(field_values) AS k
            WHERE collection_id = ${collectionId}
              AND (k = ${fieldId} OR strpos(k, ${`${fieldId}.`}) = 1)
            LIMIT 1`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie,
        ),
      listLinking: (collectionId, path, key) => {
        const value = sql`${JSON.stringify(key)}::jsonb`;
        const [field] = path;
        // Ids have only letters, digits, "_" and "-", which stand for themselves in a pattern.
        const pattern = path
          .map((field, at) =>
            at < path.length - 1 && field.type === "group" && field.repeatable
              ? `${field.id}[.][^.]+`
              : field.id,
          )
          .join("[.]");
        const holdsKey =
          path.length === 1
            ? sql`${valueOf(field!.id)} = ${value}`
            : sql`EXISTS (SELECT 1 FROM jsonb_each(field_values) AS entry
                WHERE entry.value = ${value} AND entry.key ~ ${`^${pattern}$`})`;
        return sql<{ readonly key: string; readonly count: number }>`
          SELECT key, (COUNT(*) OVER ())::int AS count FROM collection_records
          WHERE collection_id = ${collectionId} AND ${holdsKey}
          ORDER BY key LIMIT ${LINKING_LIMIT}`.pipe(
          Effect.map((rows) => ({
            recordCount: rows[0]?.count ?? 0,
            keys: rows.map(({ key }) => key),
          })),
          Effect.orDie,
        );
      },
      searchPage,
      listValues: (collectionId, field) =>
        Effect.gen(function* () {
          const { fieldId, linkFieldId, isList = false } = field;
          if ((yield* valueIndexedFields(collectionId)).has(fieldId))
            return yield* indexedValueCounts(collectionId, field, null);
          const source = searchSource(
            collectionId,
            linkFieldId === undefined ? [fieldId] : [fieldId, linkFieldId],
          );
          const counted = countedValues(source, valueOf(fieldId), isList);
          return yield* queryValueCounts(
            counted.source,
            sql`collection_id = ${collectionId}`,
            counted.value,
            linkFieldId === undefined ? undefined : valueOf(linkFieldId),
          );
        }).pipe(
          Effect.map((rows) => rows.map(asChoice)),
          Effect.orDie,
        ),
      remove: (collectionId, key) =>
        sql`DELETE FROM collection_records WHERE collection_id = ${collectionId} AND key = ${key}`.pipe(
          Effect.andThen(publishChange(collectionId, key)),
          Effect.orDie,
        ),
      saveSecrets: (collectionId, key, secrets) =>
        Effect.forEach(
          Object.entries(secrets),
          ([fieldId, value]) =>
            value === null
              ? sql`DELETE FROM collection_record_secrets WHERE collection_id = ${collectionId}
                  AND key = ${key} AND field_id = ${fieldId}`
              : sql`INSERT INTO collection_record_secrets (collection_id, key, field_id, value)
                  VALUES (${collectionId}, ${key}, ${fieldId}, ${value})
                  ON CONFLICT (collection_id, key, field_id) DO UPDATE SET value = excluded.value`,
          { discard: true },
        ).pipe(Effect.orDie),
      secretsOf: (collectionId, fieldId) =>
        sql<{ readonly record: unknown; readonly secret: string }>`SELECT ${recordJson} AS record,
            s.secret
          FROM collection_records JOIN (SELECT key AS secret_key, value AS secret
            FROM collection_record_secrets
            WHERE collection_id = ${collectionId} AND field_id = ${fieldId}) s
            ON s.secret_key = collection_records.key
          WHERE collection_id = ${collectionId}
          ORDER BY created_at, key`.pipe(
          Effect.flatMap((rows) =>
            decodeRecords(rows.map((row) => row.record)).pipe(
              Effect.map((records) =>
                records.map((record, at) => ({
                  ...record,
                  secret: Redacted.make(rows[at]!.secret),
                })),
              ),
            ),
          ),
          Effect.orDie,
        ),
      save: (record) =>
        Effect.gen(function* () {
          const row = yield* encodeRecord(record);
          const values = stripNullEscapes(row.values);
          const [saved] = yield* sql<{ readonly record: unknown }>`INSERT INTO collection_records
              (collection_id, key, field_values, created_at, updated_at)
            VALUES (${row.collectionId}, ${row.key}, ${values}::jsonb, ${row.createdAt},
              ${row.updatedAt})
            ON CONFLICT (collection_id, key) DO UPDATE SET field_values = excluded.field_values,
              updated_at = excluded.updated_at
            RETURNING ${recordJson} AS record`;
          const decoded = (yield* decodeRecords([saved!.record]))[0]!;
          yield* publishChange(record.collectionId, record.key);
          return decoded;
        }).pipe(Effect.orDie),
    });
  }),
);
