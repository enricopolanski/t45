import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The text of a record's search fields, `record` being a row of `collection_records`. */
const textOf = (record: string) => `(
  SELECT group_concat(item.value, ' ')
  FROM collection_search_fields field,
    json_each(${record}.field_values, '$."' || field.field_id || '"') item
  WHERE field.collection_id = ${record}.collection_id AND item.type IN ('text', 'integer', 'real')
)`;

/**
 * A trigram index of each record's search text, so a text search reads the records holding its
 * words instead of every record. Triggers keep it in step with records and layouts; the rows that
 * exist before them are indexed in batches after startup (CollectionRecordRepository), not here,
 * since one statement over a large collection outlasts a Durable Object's startup.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE collection_record_text (
    id INTEGER PRIMARY KEY,
    collection_id TEXT NOT NULL,
    key TEXT NOT NULL,
    body TEXT NOT NULL,
    UNIQUE (collection_id, key)
  )`;
  yield* sql`CREATE VIRTUAL TABLE collection_record_text_index USING fts5(
    body, content = 'collection_record_text', content_rowid = 'id', tokenize = 'trigram'
  )`;
  yield* sql`CREATE TRIGGER collection_record_text_indexed AFTER INSERT ON collection_record_text
    BEGIN
      INSERT INTO collection_record_text_index (rowid, body) VALUES (NEW.id, NEW.body);
    END`;
  yield* sql`CREATE TRIGGER collection_record_text_unindexed AFTER DELETE ON collection_record_text
    BEGIN
      INSERT INTO collection_record_text_index (collection_record_text_index, rowid, body)
      VALUES ('delete', OLD.id, OLD.body);
    END`;
  yield* sql`CREATE TRIGGER collection_record_text_reindexed AFTER UPDATE OF body ON collection_record_text
    BEGIN
      INSERT INTO collection_record_text_index (collection_record_text_index, rowid, body)
      VALUES ('delete', OLD.id, OLD.body);
      INSERT INTO collection_record_text_index (rowid, body) VALUES (NEW.id, NEW.body);
    END`;
  // Which collections the index covers whole, and how far a fill has come in those it doesn't.
  yield* sql`CREATE TABLE collection_record_text_state (
    collection_id TEXT PRIMARY KEY NOT NULL,
    after_key TEXT NOT NULL DEFAULT '',
    is_complete INTEGER NOT NULL DEFAULT 0 CHECK (is_complete IN (0, 1))
  ) WITHOUT ROWID`;
  yield* sql.unsafe(`CREATE TRIGGER collection_record_text_insert AFTER INSERT ON collection_records
    BEGIN
      INSERT INTO collection_record_text (collection_id, key, body)
      SELECT NEW.collection_id, NEW.key, body FROM (SELECT ${textOf("NEW")} AS body)
      WHERE body IS NOT NULL
      ON CONFLICT (collection_id, key) DO UPDATE SET body = excluded.body;
    END`);
  yield* sql.unsafe(`CREATE TRIGGER collection_record_text_update AFTER UPDATE ON collection_records
    BEGIN
      DELETE FROM collection_record_text
      WHERE collection_id = OLD.collection_id AND key = OLD.key
        AND (OLD.key IS NOT NEW.key OR ${textOf("NEW")} IS NULL);
      INSERT INTO collection_record_text (collection_id, key, body)
      SELECT NEW.collection_id, NEW.key, body FROM (SELECT ${textOf("NEW")} AS body)
      WHERE body IS NOT NULL
      ON CONFLICT (collection_id, key) DO UPDATE SET body = excluded.body
        WHERE body IS NOT excluded.body;
    END`);
  yield* sql`CREATE TRIGGER collection_record_text_delete AFTER DELETE ON collection_records
    BEGIN
      DELETE FROM collection_record_text WHERE collection_id = OLD.collection_id AND key = OLD.key;
    END`;
  // New search fields: the collection's records are indexed again, from the first.
  yield* sql`CREATE TRIGGER collection_record_text_layout AFTER UPDATE OF layout ON collections
    WHEN (OLD.layout -> '$.search') IS NOT (NEW.layout -> '$.search')
    BEGIN
      INSERT INTO collection_record_text_state (collection_id) VALUES (NEW.id)
      ON CONFLICT (collection_id) DO UPDATE SET after_key = '', is_complete = 0;
    END`;
});
