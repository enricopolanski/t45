import { AccessDenied, type CurrentActor } from "@t45/contracts/auth/Authorization";
import type { Attachment } from "@t45/contracts/models/Attachment";
import {
  canEditRecords,
  canReadRecords,
  type Collection,
  type CollectionExtension,
  type CollectionRecord,
  fieldsChangeRefusal,
  filtersProblem,
  hasExtensionCategory,
  linksParentByKey,
  matchesExtensionCategory,
  pageOf,
  pickRecordFields,
  primaryKeyRefusal,
  recordKeyOf,
  recordProblem,
  Refused,
  relinkProblem,
  removedFields,
  removedOptions,
  showsPage,
} from "@t45/contracts/models/Collection";
import { type Loss, Refused as DataTypeRefused } from "@t45/contracts/models/DataType";
import {
  Fields,
  fileKeys,
  FieldValues,
  foreignKeys,
  holdsData,
  isSecretField,
  isSecretMask,
  linkFields,
  secretMask,
} from "@t45/contracts/models/Field";
import { resolveRecordSearch } from "@t45/contracts/models/Layout";
import { migrateValues } from "@t45/contracts/models/recordMigration";
import { AttachmentId } from "@t45/contracts/models/Attachment";
import {
  COLLECTIONS_CAPABILITY_ID,
  DOCUMENT_EXTRACTION_CAPABILITY_ID,
  EXTRACTION_SAVING_CAPABILITY_ID,
} from "@t45/contracts/resources/AgentTools";
import type { Collections } from "@t45/contracts/resources/Collections";
import { NotFound } from "@t45/contracts/resources/errors";
import { toCollectionFields } from "@t45/dynamic-renderer/model/collectionFields";
import { readDataTypes } from "@t45/dynamic-renderer/model/dataTypes";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { DataTypeRepository } from "../automations/DataTypeRepository.ts";
import { makeActiveActor } from "../auth/Authentication.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { CollectionRecordRepository } from "./CollectionRecordRepository.ts";
import { CollectionRepository } from "./CollectionRepository.ts";

type Caller = CurrentActor["Service"];
type Payload<Tag extends string> = Rpc.Payload<
  Rpc.ExtractTag<RpcGroup.Rpcs<typeof Collections>, `collections.${Tag}`>
>;

const SEARCH_LIMIT = 25;
const MIGRATION_BATCH = 500;
const LOSS_EXAMPLES = 3;
const encodeFields = Schema.encodeSync(Fields);
const decodeFields = Schema.decodeEffect(Fields);
const isSameFields = Schema.toEquivalence(Fields);
const isSameValues = Schema.toEquivalence(FieldValues);
const isSameTitle = (one: Pick<Collection, "title">, other: Pick<Collection, "title">) =>
  one.title.toLowerCase() === other.title.toLowerCase();
const isAttachmentId = Schema.is(AttachmentId);

const withCategoryFilter = (collection: Collection, { categoryFieldId }: CollectionExtension) => {
  const search = collection.layout?.search;
  const filters = search?.filters ?? [];
  return filters.some(({ field }) => field === categoryFieldId)
    ? collection
    : {
        ...collection,
        layout: {
          ...collection.layout,
          search: { ...search, filters: [...filters, { field: categoryFieldId }] },
        },
      };
};

/** The top-level fields holding lists: multiple-choice selects. */
const listFieldIdsOf = (collection: Collection) =>
  collection.fields.flatMap((field) =>
    field.type === "select" && field.isMultiple === true ? [field.id] : [],
  );
const requireFieldValueQuery = Effect.fnUntraced(function* (
  collection: Collection,
  { fieldId, linkFieldId }: Omit<Payload<"listFieldValues">, "collectionId">,
) {
  if (!collection.fields.some((field) => field.id === fieldId))
    return yield* new Refused({ reason: "invalid_filter", detail: `${fieldId} isn't one.` });
  if (
    linkFieldId !== undefined &&
    !collection.fields.some((field) => field.id === linkFieldId && field.type === "url")
  )
    return yield* new Refused({
      reason: "invalid_filter",
      detail: `${linkFieldId} isn't a URL field.`,
    });
});

const make = Effect.gen(function* () {
  const collections = yield* CollectionRepository;
  const records = yield* CollectionRecordRepository;
  const files = yield* AttachmentRepository;
  const tickets = yield* TicketRepository;
  const random = yield* SecureRandom.SecureRandom;
  const activeActor = yield* makeActiveActor;
  const agents = yield* AgentRepository;
  const dataTypes = yield* DataTypeRepository;

  const requireCapability = Effect.fnUntraced(function* (
    caller: Caller & { readonly kind?: "user" | "agent" },
  ) {
    if (caller.sessionId !== undefined || caller.kind === "user") return;
    const agent = yield* agents.get(caller.id);
    if (
      agent === null ||
      agent.capabilities.includes(COLLECTIONS_CAPABILITY_ID) ||
      agent.capabilities.includes(EXTRACTION_SAVING_CAPABILITY_ID) ||
      agent.capabilities.includes(DOCUMENT_EXTRACTION_CAPABILITY_ID)
    )
      return;
    return yield* new AccessDenied({ message: "This agent can't use collections." });
  });

  const accessCollection = (collection: Collection) =>
    collection.extension === undefined
      ? Effect.succeed(collection)
      : collections.get(collection.extension.parentCollectionId);

  const canRead = Effect.fnUntraced(function* (caller: Caller, target: Collection) {
    const collection = yield* accessCollection(target);
    return collection !== null && canReadRecords(caller, collection);
  });

  const visible = Effect.fnUntraced(function* (caller: Caller) {
    yield* requireCapability(caller);
    const all = yield* collections.list;
    const byId = new Map(all.map((collection) => [collection.id, collection]));
    return all.filter((collection) => {
      const owner =
        collection.extension === undefined
          ? collection
          : byId.get(collection.extension.parentCollectionId);
      return owner !== undefined && canReadRecords(caller, owner);
    });
  });

  const find = Effect.fnUntraced(function* (caller: Caller, collectionId: string) {
    yield* requireCapability(caller);
    const collection = yield* collections.get(collectionId);
    if (collection === null || !(yield* canRead(caller, collection))) return yield* new NotFound();
    return collection;
  });

  const requireWritable = Effect.fnUntraced(function* (caller: Caller, collectionId: string) {
    const collection = yield* find(caller, collectionId);
    const owner = yield* accessCollection(collection);
    if (owner === null || !canEditRecords(caller, owner))
      return yield* new AccessDenied({ message: "You can only read this collection's records." });
    return collection;
  });

  const viewsOf = (batch: ReadonlyArray<CollectionRecord>) => {
    const idsByRecord = batch.map((record) => Object.values(record.values).filter(isAttachmentId));
    const allIds = [...new Set(idsByRecord.flat())];
    return files.forIds(allIds).pipe(
      Effect.map((held) => {
        const byId = new Map(held.map((file) => [file.id, file]));
        return batch.map((record, index) => ({
          ...record,
          files: (idsByRecord[index] ?? []).flatMap((id) => {
            const file = byId.get(id);
            return file === undefined ? [] : [{ id: file.id, name: file.name }];
          }),
        }));
      }),
    );
  };
  const viewOf = (record: CollectionRecord) =>
    viewsOf([record]).pipe(Effect.map(([view]) => view!));

  const requireDraft = Effect.fnUntraced(function* (
    draft: Pick<Collection, "fields" | "primaryKeyFieldId">,
  ) {
    const reason = primaryKeyRefusal(draft);
    if (reason !== null) return yield* new Refused({ reason });
    for (const { field } of linkFields(draft.fields))
      if ((yield* collections.get(field.collectionId)) === null)
        return yield* new Refused({
          reason: "invalid_link",
          detail: `${field.id} links collection ${field.collectionId}, which doesn't exist.`,
        });
  });

  /** Gives a collection other settings, as far as its subcollections allow it. */
  const change = Effect.fnUntraced(function* <A, E>(
    before: Collection,
    draft: Omit<Payload<"update">, "collectionId">,
    /** Makes sure that the records fit the new fields. */
    fitRecords: Effect.Effect<A, E>,
  ) {
    yield* requireDraft(draft);
    if (
      before.extension !== undefined &&
      !linksParentByKey(draft, before.extension.parentCollectionId)
    )
      return yield* new Refused({ reason: "invalid_extension" });
    const extensions = yield* collections.listExtensions(before.id);
    for (const { extension } of extensions)
      if (extension !== undefined && !hasExtensionCategory(draft, extension))
        return yield* new Refused({
          reason: "invalid_extension",
          detail: "A subcollection uses that category.",
        });
    const fitted = yield* fitRecords;
    const collection = extensions.reduce<Collection>(
      (parent, { extension }) =>
        extension === undefined ? parent : withCategoryFilter(parent, extension),
      { ...before, ...draft, updatedAt: yield* DateTime.now },
    );
    yield* collections.save(collection);
    return { collection, fitted };
  });

  /** Refuses new fields that the records there are don't fit. */
  const requireFit = Effect.fnUntraced(function* (
    before: Collection,
    draft: Pick<Collection, "fields" | "primaryKeyFieldId">,
  ) {
    if (yield* records.hasAny(before.id)) {
      const reason = fieldsChangeRefusal(before, draft);
      if (reason !== null) return yield* new Refused({ reason });
      for (const field of removedFields(before.fields, draft.fields))
        if (yield* records.holdsField(before.id, field.id))
          return yield* new Refused({
            reason: "fields_locked",
            detail: `Records hold ${field.label}.`,
          });
      for (const { field, option } of removedOptions(before.fields, draft.fields)) {
        const held = yield* records.listValues(before.id, {
          fieldId: field.id,
          isList: field.isMultiple === true,
        });
        if (held.some(({ value }) => value === option))
          return yield* new Refused({
            reason: "fields_locked",
            detail: `Records hold ${option} in ${field.label}.`,
          });
      }
    }
  });

  /**
   * Carries the records over to new fields, and answers what they lose on the way. A link is lost
   * when its collection has no such record.
   */
  const migrateRecords = Effect.fnUntraced(function* (
    before: Collection,
    after: Pick<Collection, "fields" | "primaryKeyFieldId">,
  ) {
    const isAddition =
      fieldsChangeRefusal(before, after) === null &&
      removedFields(before.fields, after.fields).length === 0 &&
      removedOptions(before.fields, after.fields).length === 0;
    const lost = new Map<string, { recordCount: number; examples: Array<string> }>();
    if (isAddition) return [];
    const keys = yield* records.keys(before.id);
    for (let start = 0; start < keys.length; start += MIGRATION_BATCH) {
      const batch = yield* records.listByKeys(
        before.id,
        keys.slice(start, start + MIGRATION_BATCH),
      );
      const migrated = batch.map((record) => ({
        record,
        ...migrateValues(before.fields, after.fields, record.values),
      }));
      const known = yield* findLinked(
        migrated.flatMap(({ values }) => foreignKeys(after.fields, values)),
      );
      for (const { record, values, losses } of migrated) {
        const broken = foreignKeys(after.fields, values).filter((link) => !known(link));
        const kept = Object.fromEntries(
          Object.entries(values).filter(([path]) => !broken.some((link) => link.path === path)),
        );
        if (recordKeyOf(after, kept) !== record.key)
          return yield* new Refused({
            reason: "invalid_primary_key",
            detail: `${record.key} would lose its key.`,
          });
        const all = [
          ...losses,
          ...broken.map(({ field, recordKey }) => ({ label: field.label, value: recordKey })),
        ];
        for (const label of new Set(all.map((loss) => loss.label))) {
          const loss = lost.get(label) ?? { recordCount: 0, examples: [] };
          const [first] = all.filter((one) => one.label === label);
          loss.recordCount += 1;
          if (loss.examples.length < LOSS_EXAMPLES) loss.examples.push(first!.value.slice(0, 80));
          lost.set(label, loss);
        }
        if (isSameValues(kept, record.values)) continue;
        const held = new Set(Object.values(kept));
        for (const path of fileKeys(before.fields, record.values)) {
          const id = record.values[path];
          if (isAttachmentId(id) && !held.has(id)) yield* files.detach(id);
        }
        yield* records.save({ ...record, values: kept });
      }
    }
    return [...lost].map(([label, loss]) => ({ collection: before.title, label, ...loss }));
  });

  /** Tells which of these links lead to a record. */
  const findLinked = Effect.fnUntraced(function* (links: ReturnType<typeof foreignKeys>) {
    const found = new Map<string, ReadonlySet<string>>();
    for (const collectionId of new Set(links.map(({ field }) => field.collectionId))) {
      const keys = links.flatMap(({ field, recordKey }) =>
        field.collectionId === collectionId ? [recordKey] : [],
      );
      const linked = yield* records.listByKeys(collectionId, [...new Set(keys)]);
      found.set(collectionId, new Set(linked.map(({ key }) => key)));
    }
    return ({ field, recordKey }: (typeof links)[number]) =>
      found.get(field.collectionId)?.has(recordKey) === true;
  });

  /** The fields of the data type as it is now, showing as the given ones do. */
  const fieldsOf = Effect.fnUntraced(function* (name: string, fields: Collection["fields"]) {
    const dataType = readDataTypes(yield* dataTypes.list).find(
      (dataType) => dataType.name === name,
    );
    if (dataType === undefined) return yield* new Refused({ reason: "unknown_data_type" });
    return yield* decodeFields(toCollectionFields(dataType.fields, encodeFields(fields))).pipe(
      Effect.orDie,
    );
  });

  /** A draft with the fields of the data type, when there is one: then it can't have others. */
  const withDataType = Effect.fnUntraced(function* <Draft extends Pick<Collection, "fields">>(
    name: string | undefined,
    draft: Draft,
  ) {
    if (name === undefined) return draft;
    const fields = yield* fieldsOf(name, draft.fields);
    if (removedFields(draft.fields, fields).length > 0)
      return yield* new Refused({ reason: "data_type_fields" });
    return { ...draft, fields };
  });

  const requireFreeTitle = Effect.fnUntraced(function* (draft: Pick<Collection, "title">) {
    if ((yield* collections.list).some((other) => isSameTitle(other, draft)))
      return yield* new Refused({ reason: "title_taken" });
  });

  /**
   * Which records of `linking` link this one, by the field that does. A list of links and what is in
   * it have one name.
   */
  const linksTo = Effect.fnUntraced(function* (
    collectionId: string,
    key: string,
    linking: ReadonlyArray<Collection>,
  ) {
    const links = linking.flatMap(({ id, title, fields }) =>
      linkFields(fields).flatMap(({ field, groups }) =>
        field.collectionId === collectionId
          ? [{ collectionId: id, title, path: [...groups, field] }]
          : [],
      ),
    );
    const found = yield* Effect.forEach(links, ({ path, ...link }) =>
      records.listLinking(link.collectionId, path, key).pipe(
        Effect.map((linked) => ({
          ...link,
          label: [...new Set(path.map(({ label }) => label))].join(" › "),
          ...linked,
        })),
      ),
    );
    return found.filter(({ recordCount }) => recordCount > 0);
  });

  /** Hands the record's new files to the collection and lets go of those it no longer holds. */
  const settleFiles = Effect.fnUntraced(function* (
    collection: Collection,
    actorId: string,
    before: FieldValues,
    after: FieldValues,
  ) {
    for (const key of fileKeys(collection.fields, after)) {
      const id = after[key];
      if (before[key] === id || !isAttachmentId(id)) continue;
      const claimed = yield* files.claimForCollection({
        id,
        actor: actorId,
        collectionId: collection.id,
        fieldKey: key,
      });
      if (claimed === null || claimed.sizeBytes === 0)
        return yield* new Refused({
          reason: "invalid_attachment",
          detail: `${key} needs a file you uploaded and haven't used elsewhere.`,
        });
    }
    const kept = new Set(Object.values(after));
    for (const key of fileKeys(collection.fields, before)) {
      const id = before[key];
      if (isAttachmentId(id) && !kept.has(id)) yield* files.detach(id);
    }
  });

  /**
   * What a record holds of its secret fields: each new secret's mask, the secret itself kept apart.
   * A mask sent back keeps the secret it shows; a secret left out is forgotten.
   */
  const splitSecrets = Effect.fnUntraced(function* (
    collection: Collection,
    before: FieldValues,
    values: FieldValues,
  ) {
    const held: Record<string, FieldValues[string]> = { ...values };
    const secrets: Record<string, string | null> = {};
    for (const field of collection.fields.filter(isSecretField)) {
      const value = values[field.id];
      if (typeof value !== "string") secrets[field.id] = null;
      else if (!isSecretMask(value)) {
        secrets[field.id] = value;
        held[field.id] = secretMask(value);
      } else if (value !== before[field.id])
        return yield* new Refused({
          reason: "invalid_record",
          detail: `Enter ${field.label} again: a record shows only its last characters.`,
        });
    }
    return { held, secrets };
  });

  /** Adds each record or replaces the one with its key, all in one transaction. */
  const saveRecords = Effect.fnUntraced(function* (caller: Caller, input: Payload<"saveRecords">) {
    const collection = yield* requireWritable(caller, input.collectionId);
    const prepared: Array<{ key: string; values: FieldValues }> = [];
    for (const given of input.records) {
      const values = Object.fromEntries(
        Object.entries(given).flatMap(([key, value]) =>
          holdsData(value)
            ? [
                [
                  key,
                  typeof value === "string" && key === collection.primaryKeyFieldId
                    ? value.trim()
                    : value,
                ],
              ]
            : [],
        ),
      );
      const problem = recordProblem(collection, values);
      if (problem !== null)
        return yield* new Refused({ reason: "invalid_record", detail: problem });
      for (const { field, path, recordKey } of foreignKeys(collection.fields, values)) {
        yield* find(caller, field.collectionId);
        if ((yield* records.get(field.collectionId, recordKey)) === null)
          return yield* new Refused({
            reason: "invalid_link",
            detail: `${path}: collection ${field.collectionId} holds no record ${recordKey}.`,
          });
      }
      prepared.push({ key: recordKeyOf(collection, values)!, values });
    }
    const saved = yield* records.transaction(
      Effect.forEach(prepared, ({ key, values }) =>
        Effect.gen(function* () {
          const before = yield* records.get(collection.id, key);
          const relinked = relinkProblem(collection.fields, before?.values ?? {}, values);
          if (relinked !== null)
            return yield* new Refused({ reason: "invalid_link", detail: relinked });
          yield* settleFiles(collection, caller.id, before?.values ?? {}, values);
          const { held, secrets } = yield* splitSecrets(collection, before?.values ?? {}, values);
          const now = yield* DateTime.now;
          const saved = yield* records.save({
            collectionId: collection.id,
            key,
            values: held,
            createdAt: now,
            updatedAt: now,
          });
          yield* records.saveSecrets(collection.id, key, secrets);
          return saved;
        }),
      ),
    );
    return yield* viewsOf(saved);
  });

  return {
    list: visible,
    get: find,

    reorderColumns: ({ collectionId, columnOrder }: Payload<"reorderColumns">) =>
      records.transaction(
        Effect.gen(function* () {
          const before = yield* collections.get(collectionId);
          if (before === null) return yield* new NotFound();
          const collection = { ...before, columnOrder, updatedAt: yield* DateTime.now };
          yield* collections.save(collection);
          return collection;
        }),
      ),

    create: Effect.fnUntraced(function* (caller: Caller, input: Payload<"create">) {
      yield* requireCapability(caller);
      if (caller.role !== "admin")
        return yield* new AccessDenied({
          message: "Creating a collection needs an admin.",
        });
      yield* requireFreeTitle(input);
      const draft = yield* withDataType(input.dataType, input);
      yield* requireDraft(draft);
      const now = yield* DateTime.now;
      const collection = {
        id: yield* random.uuidV4(),
        ...draft,
        isPublished: input.isPublished ?? false,
        createdAt: now,
        updatedAt: now,
      };
      yield* collections.save(collection);
      return collection;
    }),

    setExtension: ({ collectionId, extension }: Payload<"setExtension">) =>
      records.transaction(
        Effect.gen(function* () {
          const child = yield* collections.get(collectionId);
          const parent = yield* collections.get(extension.parentCollectionId);
          if (child === null || parent === null) return yield* new NotFound();
          if (
            child.id === parent.id ||
            parent.extension !== undefined ||
            (yield* collections.listExtensions(child.id)).length > 0 ||
            !linksParentByKey(child, parent.id) ||
            !hasExtensionCategory(parent, extension)
          )
            return yield* new Refused({ reason: "invalid_extension" });

          const updatedAt = yield* DateTime.now;
          const next = { ...child, extension, updatedAt };
          yield* collections.save(next);
          const withFilter = withCategoryFilter(parent, extension);
          if (withFilter !== parent) yield* collections.save({ ...withFilter, updatedAt });
          return next;
        }),
      ),

    update: ({ collectionId, ...draft }: Payload<"update">) =>
      records.transaction(
        Effect.gen(function* () {
          const before = yield* collections.get(collectionId);
          if (before === null) return yield* new NotFound();
          if (!isSameTitle(before, draft)) yield* requireFreeTitle(draft);
          const next = yield* withDataType(before.dataType, draft);
          return (yield* change(before, next, requireFit(before, next))).collection;
        }),
      ),

    /**
     * Gives every collection with a data type its fields as they are now, carries the records over,
     * and answers what they lose; or changes nothing when one of them can't follow.
     */
    followDataTypes: records.transaction(
      Effect.gen(function* () {
        const losses: Array<Loss> = [];
        for (const before of yield* collections.list) {
          const { dataType, title, primaryKeyFieldId } = before;
          if (dataType === undefined) continue;
          yield* Effect.gen(function* () {
            const fields = yield* fieldsOf(dataType, before.fields);
            if (isSameFields(fields, before.fields)) return;
            const next = { ...before, fields };
            if (primaryKeyRefusal(next) !== null)
              return yield* new Refused({
                reason: "invalid_primary_key",
                detail: `It is ${before.fields.find(({ id }) => id === primaryKeyFieldId)?.label}.`,
              });
            losses.push(...(yield* change(before, next, migrateRecords(before, next))).fitted);
          }).pipe(
            Effect.mapError(
              ({ message }) =>
                new DataTypeRefused({
                  reason: "collection_refuses",
                  detail: `${title}: ${message}`,
                }),
            ),
          );
        }
        return losses;
      }),
    ),

    getRecord: Effect.fnUntraced(function* (caller: Caller, input: Payload<"getRecord">) {
      yield* find(caller, input.collectionId);
      const record = yield* records.get(input.collectionId, input.key);
      return record === null ? null : yield* viewOf(record);
    }),

    getRecords: Effect.fnUntraced(function* (caller: Caller, input: Payload<"getRecords">) {
      yield* find(caller, input.collectionId);
      return yield* viewsOf(yield* records.listByKeys(input.collectionId, input.keys));
    }),

    getRecordExtensions: Effect.fnUntraced(function* (
      caller: Caller,
      input: Payload<"getRecordExtensions">,
    ) {
      yield* find(caller, input.collectionId);
      const parent = yield* records.get(input.collectionId, input.key);
      if (parent === null) return [];
      const children = (yield* collections.listExtensions(input.collectionId)).filter(
        ({ extension }) =>
          extension !== undefined && matchesExtensionCategory(parent.values, extension),
      );
      return yield* Effect.forEach(children, (collection) =>
        Effect.gen(function* () {
          const record = yield* records.get(collection.id, input.key);
          return { collection, record: record === null ? null : yield* viewOf(record) };
        }),
      );
    }),

    searchRecords: Effect.fnUntraced(function* (caller: Caller, input: Payload<"searchRecords">) {
      const collection = yield* find(caller, input.collectionId);
      const filters = input.filters ?? {};
      const problem = filtersProblem(collection.fields, filters);
      if (problem !== null)
        return yield* new Refused({ reason: "invalid_filter", detail: problem });
      for (const field of input.filterChoices ?? [])
        yield* requireFieldValueQuery(collection, field);
      const limit = input.limit ?? SEARCH_LIMIT;
      // Fields named in the request replace the layout's, as the layout editor previews them.
      const searched = resolveRecordSearch(
        input.fields === undefined
          ? collection
          : { fields: collection.fields, layout: { search: { fields: input.fields } } },
      ).fields;
      const search = {
        collectionId: collection.id,
        words: (input.text ?? "").split(/\s+/u).filter((word) => word !== ""),
        fields: searched?.map((field) => field.id) ?? null,
        filters,
        listFieldIds: listFieldIdsOf(collection),
      };
      const {
        records: found,
        matchCount,
        totalCount,
        filterChoices,
      } = yield* records.searchPage(
        { ...search, offset: input.offset ?? 0, limit: limit + 1 },
        input.filterChoices ?? [],
      );
      const fieldIds = input.recordFields;
      const pageRecords = found
        .slice(0, limit)
        .map((record) =>
          fieldIds === undefined
            ? record
            : { ...record, values: pickRecordFields(record.values, fieldIds) },
        );
      return {
        records: yield* viewsOf(pageRecords),
        hasMore: found.length > limit,
        matchCount,
        totalCount,
        ...(input.filterChoices === undefined ? {} : { filterChoices }),
      };
    }),

    findRecordsByPage: Effect.fnUntraced(function* (
      caller: Caller,
      input: Payload<"findRecordsByPage">,
    ) {
      const collection = yield* find(caller, input.collectionId);
      const field = collection.fields.find((candidate) => candidate.id === input.fieldId);
      if (field?.type !== "url" && field?.type !== "text")
        return yield* new Refused({ reason: "invalid_page_field" });
      const found = yield* records.listByPages(collection.id, field.id, input.urls.map(pageOf));
      const fieldIds = input.recordFields;
      const viewed = yield* viewsOf(
        found.map((record) =>
          fieldIds === undefined
            ? record
            : { ...record, values: pickRecordFields(record.values, fieldIds) },
        ),
      );
      return input.urls.map((url) => ({
        url,
        records: viewed.filter((record, index) => {
          const stored = found[index]?.values[field.id];
          return typeof stored === "string" && showsPage(url, stored);
        }),
      }));
    }),

    listFieldValues: Effect.fnUntraced(function* (
      caller: Caller,
      input: Payload<"listFieldValues">,
    ) {
      const collection = yield* find(caller, input.collectionId);
      yield* requireFieldValueQuery(collection, input);
      return yield* records.listValues(collection.id, {
        ...input,
        isList: listFieldIdsOf(collection).includes(input.fieldId),
      });
    }),

    /** The records that link this one, in the collections that the caller reads. */
    listLinks: Effect.fnUntraced(function* (caller: Caller, input: Payload<"listLinks">) {
      yield* find(caller, input.collectionId);
      return yield* linksTo(input.collectionId, input.key, yield* visible(caller));
    }),

    /** Adds the record or replaces the one with its key. */
    saveRecord: (caller: Caller, { collectionId, values }: Payload<"saveRecord">) =>
      saveRecords(caller, { collectionId, records: [values] }).pipe(
        Effect.map((saved) => saved[0]!),
      ),
    saveRecords,

    /**
     * Removes the record and lets go of its files, as saving it does; refused while a record of a
     * collection or a ticket's step links it, so no link is left without its record.
     */
    deleteRecord: Effect.fnUntraced(function* (caller: Caller, input: Payload<"deleteRecord">) {
      const collection = yield* requireWritable(caller, input.collectionId);
      yield* records.transaction(
        Effect.gen(function* () {
          const record = yield* records.get(collection.id, input.key);
          if (record === null) return yield* new NotFound();
          const [link] = yield* linksTo(collection.id, input.key, yield* collections.list);
          if (link !== undefined)
            return yield* new Refused({
              reason: "linked",
              detail: `${link.recordCount} in ${link.title} through ${link.label}.`,
            });
          const linkingTickets = yield* tickets.countLinking(collection.id, input.key);
          if (linkingTickets > 0)
            return yield* new Refused({
              reason: "linked",
              detail: `${linkingTickets} ticket${linkingTickets === 1 ? "" : "s"} in a step.`,
            });
          yield* settleFiles(collection, caller.id, record.values, {});
          yield* records.remove(collection.id, input.key);
        }),
      );
    }),

    /**
     * The collection, when the actor reads its records, as linking them to a step needs.
     */
    requireReadable: Effect.fnUntraced(function* (actorId: string, collectionId: string) {
      const actor = yield* activeActor(actorId);
      if (actor === null) return yield* new NotFound();
      return yield* find(actor, collectionId);
    }),

    /**
     * Loads and authorizes a set of collections for `actorId` in one actor check plus parallel
     * collection reads, returning null for any missing or unreadable collection.
     */
    readReadable: Effect.fnUntraced(function* (
      actorId: string,
      collectionIds: ReadonlyArray<string>,
    ) {
      const uniqueIds = [...new Set(collectionIds)];
      if (uniqueIds.length === 0) return new Map<string, Collection | null>();
      const [actor, loaded] = yield* Effect.all(
        [
          activeActor(actorId),
          Effect.forEach(
            uniqueIds,
            (id) => collections.get(id).pipe(Effect.map((c) => [id, c] as const)),
            { concurrency: "unbounded" },
          ),
        ],
        { concurrency: "unbounded" },
      );
      if (actor === null)
        return new Map<string, Collection | null>(uniqueIds.map((id) => [id, null]));
      const allowed = yield* requireCapability(actor).pipe(
        Effect.as(true),
        Effect.catchTags({ AccessDenied: () => Effect.succeed(false) }),
      );
      if (!allowed) return new Map<string, Collection | null>(uniqueIds.map((id) => [id, null]));
      const checked = yield* Effect.forEach(
        loaded,
        ([id, collection]) =>
          collection === null
            ? Effect.succeed([id, null] as const)
            : canRead(actor, collection).pipe(
                Effect.map((ok) => [id, ok ? collection : null] as const),
              ),
        { concurrency: "unbounded" },
      );
      return new Map<string, Collection | null>(checked);
    }),

    /** Whether the actor opens a file a collection's record holds. */
    canReadFile: Effect.fnUntraced(function* (actorId: string, file: Attachment) {
      const collection =
        file.collectionId === null ? null : yield* collections.get(file.collectionId);
      const actor = yield* activeActor(actorId);
      if (collection === null || actor === null) return false;
      const owner = yield* accessCollection(collection);
      return owner !== null && canReadRecords(actor, owner);
    }),
  };
});

export class CollectionService extends Context.Service<
  CollectionService,
  Effect.Success<typeof make>
>()("t45/collections/CollectionService") {}

export const layer = Layer.effect(CollectionService, make);
