import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The values `record`, a row of `collection_records`, holds in its indexed fields: a list's items. */
const indexedValuesOf = (
  record: string,
) => `SELECT ${record}.collection_id, field.field_id, item.value,
    ${record}.key
  FROM collection_value_index field,
    json_each(${record}.field_values, '$."' || field.field_id || '"') item
  WHERE field.collection_id = ${record}.collection_id AND field.is_removed = 0
    AND item.type IN ('text', 'integer', 'real', 'true', 'false')`;

/**
 * Indexes the values of each collection's filter fields, with how many records hold each, and how
 * many records each collection holds, so filters, their menus and counts read what they find
 * instead of every record. Triggers keep them in step with records and layouts; the records saved
 * before a field became a filter are indexed in batches after startup (CollectionRecordRepository),
 * as is the search projection after a layout change, which one statement over a large collection
 * would rewrite for longer than a Durable Object holds.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE collection_record_counts (
    collection_id TEXT PRIMARY KEY NOT NULL,
    count INTEGER NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`INSERT INTO collection_record_counts
    SELECT collection_id, count(*) FROM collection_records GROUP BY collection_id`;
  yield* sql`CREATE TRIGGER collection_record_counted AFTER INSERT ON collection_records
    BEGIN
      INSERT INTO collection_record_counts VALUES (NEW.collection_id, 1)
      ON CONFLICT (collection_id) DO UPDATE SET count = count + 1;
    END`;
  yield* sql`CREATE TRIGGER collection_record_uncounted AFTER DELETE ON collection_records
    BEGIN
      UPDATE collection_record_counts SET count = count - 1 WHERE collection_id = OLD.collection_id;
    END`;

  // Which fields are indexed, how far their indexing has come, and those whose values are being removed.
  yield* sql`CREATE TABLE collection_value_index (
    collection_id TEXT NOT NULL,
    field_id TEXT NOT NULL,
    after_key TEXT NOT NULL DEFAULT '',
    is_complete INTEGER NOT NULL DEFAULT 0 CHECK (is_complete IN (0, 1)),
    is_removed INTEGER NOT NULL DEFAULT 0 CHECK (is_removed IN (0, 1)),
    PRIMARY KEY (collection_id, field_id)
  ) WITHOUT ROWID`;
  // Values keep the type JSON gave them: the column has no affinity.
  yield* sql`CREATE TABLE collection_record_values (
    collection_id TEXT NOT NULL,
    field_id TEXT NOT NULL,
    value NOT NULL,
    key TEXT NOT NULL,
    PRIMARY KEY (collection_id, field_id, value, key)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX collection_record_values_by_key
    ON collection_record_values (collection_id, key, field_id, value)`;
  yield* sql`CREATE TABLE collection_value_counts (
    collection_id TEXT NOT NULL,
    field_id TEXT NOT NULL,
    value NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (collection_id, field_id, value)
  ) WITHOUT ROWID`;
  yield* sql`CREATE TRIGGER collection_value_counted AFTER INSERT ON collection_record_values
    BEGIN
      INSERT INTO collection_value_counts VALUES (NEW.collection_id, NEW.field_id, NEW.value, 1)
      ON CONFLICT (collection_id, field_id, value) DO UPDATE SET count = count + 1;
    END`;
  yield* sql`CREATE TRIGGER collection_value_uncounted AFTER DELETE ON collection_record_values
    BEGIN
      UPDATE collection_value_counts SET count = count - 1
      WHERE collection_id = OLD.collection_id AND field_id = OLD.field_id AND value = OLD.value;
      DELETE FROM collection_value_counts
      WHERE collection_id = OLD.collection_id AND field_id = OLD.field_id AND value = OLD.value
        AND count = 0;
    END`;

  yield* sql.unsafe(`CREATE TRIGGER collection_record_values_insert AFTER INSERT ON collection_records
    BEGIN
      INSERT OR IGNORE INTO collection_record_values ${indexedValuesOf("NEW")};
    END`);
  yield* sql.unsafe(`CREATE TRIGGER collection_record_values_update AFTER UPDATE ON collection_records
    WHEN NEW.field_values IS NOT OLD.field_values OR NEW.key IS NOT OLD.key
    BEGIN
      DELETE FROM collection_record_values WHERE collection_id = OLD.collection_id AND key = OLD.key;
      INSERT OR IGNORE INTO collection_record_values ${indexedValuesOf("NEW")};
    END`);
  yield* sql`CREATE TRIGGER collection_record_values_delete AFTER DELETE ON collection_records
    BEGIN
      DELETE FROM collection_record_values WHERE collection_id = OLD.collection_id AND key = OLD.key;
    END`;

  // A layout's filters are its indexed fields: a new one is indexed from the first record.
  yield* sql`CREATE VIEW collection_filter_fields AS
    SELECT c.id AS collection_id, choice.value ->> 'field' AS field_id
    FROM collections c, json_each(c.layout, '$.search.filters') choice`;
  yield* sql`INSERT INTO collection_value_index (collection_id, field_id)
    SELECT DISTINCT collection_id, field_id FROM collection_filter_fields`;
  yield* sql`CREATE TRIGGER collection_value_index_filters AFTER UPDATE OF layout ON collections
    WHEN (OLD.layout -> '$.search.filters') IS NOT (NEW.layout -> '$.search.filters')
    BEGIN
      UPDATE collection_value_index SET is_removed = 1
      WHERE collection_id = NEW.id AND field_id NOT IN (
        SELECT field_id FROM collection_filter_fields WHERE collection_id = NEW.id);
      INSERT INTO collection_value_index (collection_id, field_id)
      SELECT DISTINCT collection_id, field_id FROM collection_filter_fields
      WHERE collection_id = NEW.id
      ON CONFLICT (collection_id, field_id) DO UPDATE
        SET after_key = '', is_complete = 0, is_removed = 0 WHERE is_removed = 1;
    END`;
  yield* sql`CREATE TRIGGER collection_value_index_created AFTER INSERT ON collections
    BEGIN
      INSERT OR IGNORE INTO collection_value_index (collection_id, field_id)
      SELECT DISTINCT collection_id, field_id FROM collection_filter_fields
      WHERE collection_id = NEW.id;
    END`;

  // The search projection: a layout change re-projects the records in batches, not in one statement.
  yield* sql`DROP TRIGGER collection_record_search_layout`;
  yield* sql`CREATE TABLE collection_record_search_state (
    collection_id TEXT PRIMARY KEY NOT NULL,
    after_key TEXT NOT NULL DEFAULT ''
  ) WITHOUT ROWID`;
  yield* sql`CREATE TRIGGER collection_record_search_layout AFTER UPDATE OF layout ON collections
    WHEN (OLD.layout -> '$.search') IS NOT (NEW.layout -> '$.search')
    BEGIN
      INSERT INTO collection_record_search_state (collection_id) VALUES (NEW.id)
      ON CONFLICT (collection_id) DO UPDATE SET after_key = '';
    END`;
});
