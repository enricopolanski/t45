import { AccessDenied, type CurrentActor } from "@t45/contracts/auth/Authorization";
import type { Attachment } from "@t45/contracts/models/Attachment";
import {
  ACCESS_TOKENS,
  API_KEYS,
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
import {
  fileKeys,
  type FieldValues,
  foreignKeys,
  holdsData,
  isSecretField,
  isSecretMask,
  secretMask,
} from "@t45/contracts/models/Field";
import { resolveRecordSearch } from "@t45/contracts/models/Layout";
import { AttachmentId } from "@t45/contracts/models/Attachment";
import {
  COLLECTIONS_CAPABILITY_ID,
  DOCUMENT_EXTRACTION_CAPABILITY_ID,
  EXTRACTION_SAVING_CAPABILITY_ID,
} from "@t45/contracts/resources/AgentTools";
import type { Collections } from "@t45/contracts/resources/Collections";
import { NotFound } from "@t45/contracts/resources/errors";
import type { Role } from "@t45/contracts/models/User";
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
import { makeActiveActor } from "../auth/Authentication.ts";
import { makeCallerOf } from "../auth/Caller.ts";
import { CommandLogRepository } from "../persistence/CommandLogRepository.ts";
import { TicketRepository } from "../workflows/TicketRepository.ts";
import { CollectionRecordRepository } from "./CollectionRecordRepository.ts";
import { CollectionRepository } from "./CollectionRepository.ts";

type Caller = CurrentActor["Service"];
/** Someone a call acts for, with the role their permissions follow from. */
type Party = { readonly id: string; readonly role: Role };
type Payload<Tag extends string> = Rpc.Payload<
  Rpc.ExtractTag<RpcGroup.Rpcs<typeof Collections>, `collections.${Tag}`>
>;

const SEARCH_LIMIT = 25;
const isAttachmentId = Schema.is(AttachmentId);
/**
 * Credentials: an access token signs in as whoever it names, and an API key pays for every run. One
 * a run saved would act beyond the run, for anyone and after it ends, so only people save them.
 */
const CREDENTIAL_COLLECTION_IDS = new Set<string>([
  ACCESS_TOKENS.collectionId,
  API_KEYS.collectionId,
]);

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
  const callerOf = yield* makeCallerOf;
  const agents = yield* AgentRepository;
  const commandLog = yield* CommandLogRepository;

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

  /**
   * Everyone a call acts for, each of whom must be allowed what it does: `actor` alone, or with an
   * agent run's token every person and agent in its chain and the automation that started it by
   * itself, as each stands now.
   */
  const partiesOf = Effect.fnUntraced(function* (actor: Party) {
    const { run, actorIds, automation } = yield* callerOf(actor.id);
    if (run === null) return [actor];
    const parties = yield* Effect.forEach(actorIds, activeActor, { concurrency: "unbounded" });
    if (!parties.every((party) => party !== null))
      return yield* new AccessDenied({ message: "Someone this run acts for may no longer act." });
    return automation === null ? parties : [...parties, automation];
  });

  /** Whether all `parties` read the collection's records: a subcollection's are its parent's. */
  const canRead = Effect.fnUntraced(function* (parties: ReadonlyArray<Party>, target: Collection) {
    const collection = yield* accessCollection(target);
    return collection !== null && parties.every((party) => canReadRecords(party, collection));
  });

  const visible = Effect.fnUntraced(function* (caller: Caller) {
    yield* requireCapability(caller);
    const parties = yield* partiesOf(caller);
    const all = yield* collections.list;
    const byId = new Map(all.map((collection) => [collection.id, collection]));
    return all.filter((collection) => {
      const owner =
        collection.extension === undefined
          ? collection
          : byId.get(collection.extension.parentCollectionId);
      return owner !== undefined && parties.every((party) => canReadRecords(party, owner));
    });
  });

  const find = Effect.fnUntraced(function* (caller: Caller, collectionId: string) {
    yield* requireCapability(caller);
    const collection = yield* collections.get(collectionId);
    if (collection === null || !(yield* canRead(yield* partiesOf(caller), collection)))
      return yield* new NotFound();
    return collection;
  });

  const requireWritable = Effect.fnUntraced(function* (caller: Caller, collectionId: string) {
    const collection = yield* find(caller, collectionId);
    const owner = yield* accessCollection(collection);
    const parties = yield* partiesOf(caller);
    if (owner === null || !parties.every((party) => canEditRecords(party, owner)))
      return yield* new AccessDenied({ message: "You can only read this collection's records." });
    if (caller.chatId !== undefined && CREDENTIAL_COLLECTION_IDS.has(collection.id))
      return yield* new AccessDenied({ message: "Only people save access tokens and API keys." });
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
    for (const field of draft.fields)
      if (field.type === "foreignKey" && (yield* collections.get(field.collectionId)) === null)
        return yield* new Refused({
          reason: "invalid_link",
          detail: `${field.id} links collection ${field.collectionId}, which doesn't exist.`,
        });
  });

  /**
   * Hands the record's new files to the collection and lets go of those it no longer holds. A new
   * file must be the caller's upload: with an agent run's token, one that run uploaded.
   */
  const settleFiles = Effect.fnUntraced(function* (
    collection: Collection,
    caller: Caller,
    before: FieldValues,
    after: FieldValues,
  ) {
    for (const key of fileKeys(collection.fields, after)) {
      const id = after[key];
      if (before[key] === id || !isAttachmentId(id)) continue;
      const claimed = yield* files.claimForCollection({
        id,
        actor: caller.id,
        executionId: caller.chatId,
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

  /**
   * Adds each record or replaces the one with its key, all in one transaction, logging each under
   * `command`, the call that saved it.
   */
  const saveRecords = Effect.fnUntraced(function* (
    caller: Caller,
    input: Payload<"saveRecords">,
    command: "collections.saveRecord" | "collections.saveRecords",
  ) {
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
      for (const { field } of foreignKeys(collection.fields, values))
        yield* find(caller, field.collectionId);
      prepared.push({ key: recordKeyOf(collection, values)!, values });
    }
    const saved = yield* records.transaction(
      Effect.forEach(prepared, ({ key, values }) =>
        Effect.gen(function* () {
          // Each linked record stays locked until this commits, so a delete can't take it meanwhile.
          for (const { field, recordKey } of foreignKeys(collection.fields, values))
            if ((yield* records.lock(field.collectionId, recordKey, "link")) === null)
              return yield* new Refused({
                reason: "invalid_link",
                detail: `${field.id}: collection ${field.collectionId} holds no record ${recordKey}.`,
              });
          const before = yield* records.get(collection.id, key);
          const relinked = relinkProblem(collection.fields, before?.values ?? {}, values);
          if (relinked !== null)
            return yield* new Refused({ reason: "invalid_link", detail: relinked });
          yield* settleFiles(collection, caller, before?.values ?? {}, values);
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
          yield* commandLog.append({
            command,
            actorId: caller.id,
            details: { collectionId: collection.id, recordKey: key },
          });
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
      if (!(yield* partiesOf(caller)).every((party) => party.role === "admin"))
        return yield* new AccessDenied({
          message: "Creating a collection needs an admin.",
        });
      yield* requireDraft(input);
      const now = yield* DateTime.now;
      const collection = {
        id: yield* random.uuidV4(),
        ...input,
        isPublished: input.isPublished ?? false,
        createdAt: now,
        updatedAt: now,
      };
      yield* records.transaction(
        collections.save(collection).pipe(
          Effect.andThen(
            commandLog.append({
              command: "collections.create",
              actorId: caller.id,
              details: { collectionId: collection.id },
            }),
          ),
        ),
      );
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
          yield* requireDraft(draft);
          if (
            before.extension !== undefined &&
            !linksParentByKey(draft, before.extension.parentCollectionId)
          )
            return yield* new Refused({ reason: "invalid_extension" });
          const extensions = yield* collections.listExtensions(collectionId);
          for (const { extension } of extensions)
            if (extension !== undefined && !hasExtensionCategory(draft, extension))
              return yield* new Refused({
                reason: "invalid_extension",
                detail: "A subcollection uses that category.",
              });
          if (yield* records.hasAny(collectionId)) {
            const reason = fieldsChangeRefusal(before, draft);
            if (reason !== null) return yield* new Refused({ reason });
            for (const field of removedFields(before.fields, draft.fields))
              if (yield* records.holdsField(collectionId, field.id))
                return yield* new Refused({
                  reason: "fields_locked",
                  detail: `Records hold ${field.label}.`,
                });
            for (const { field, option } of removedOptions(before.fields, draft.fields)) {
              const held = yield* records.listValues(collectionId, {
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
          const collection = extensions.reduce<Collection>(
            (parent, { extension }) =>
              extension === undefined ? parent : withCategoryFilter(parent, extension),
            { ...before, ...draft, updatedAt: yield* DateTime.now },
          );
          yield* collections.save(collection);
          return collection;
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

    /** Adds the record or replaces the one with its key. */
    saveRecord: (caller: Caller, { collectionId, values }: Payload<"saveRecord">) =>
      saveRecords(caller, { collectionId, records: [values] }, "collections.saveRecord").pipe(
        Effect.map((saved) => saved[0]!),
      ),
    saveRecords: (caller: Caller, input: Payload<"saveRecords">) =>
      saveRecords(caller, input, "collections.saveRecords"),

    /**
     * Removes the record and lets go of its files, as saving it does; refused while a record of a
     * collection or a ticket's step links it, so no link is left without its record.
     */
    deleteRecord: Effect.fnUntraced(function* (caller: Caller, input: Payload<"deleteRecord">) {
      const collection = yield* requireWritable(caller, input.collectionId);
      yield* records.transaction(
        Effect.gen(function* () {
          // Locked before the links are counted: a save linking it either committed already, so
          // they count it, or waits for this delete and then finds the record gone.
          const record = yield* records.lock(collection.id, input.key, "remove");
          if (record === null) return yield* new NotFound();
          for (const linking of yield* collections.list)
            for (const field of linking.fields) {
              if (field.type !== "foreignKey" || field.collectionId !== collection.id) continue;
              const { matchCount } = yield* records.searchPage(
                {
                  collectionId: linking.id,
                  words: [],
                  fields: null,
                  filters: { [field.id]: input.key },
                  listFieldIds: [],
                  offset: 0,
                  limit: 1,
                },
                [],
              );
              if (matchCount > 0)
                return yield* new Refused({
                  reason: "linked",
                  detail: `${matchCount} in ${linking.title} through ${field.label}.`,
                });
            }
          const linkingTickets = yield* tickets.countLinking(collection.id, input.key);
          if (linkingTickets > 0)
            return yield* new Refused({
              reason: "linked",
              detail: `${linkingTickets} ticket${linkingTickets === 1 ? "" : "s"} in a step.`,
            });
          yield* settleFiles(collection, caller, record.values, {});
          yield* records.remove(collection.id, input.key);
          yield* commandLog.append({
            command: "collections.deleteRecord",
            actorId: caller.id,
            details: { collectionId: collection.id, recordKey: input.key },
          });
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
      const parties = yield* requireCapability(actor).pipe(
        Effect.andThen(partiesOf(actor)),
        Effect.catchTags({ AccessDenied: () => Effect.succeed(null) }),
      );
      if (parties === null)
        return new Map<string, Collection | null>(uniqueIds.map((id) => [id, null]));
      const checked = yield* Effect.forEach(
        loaded,
        ([id, collection]) =>
          collection === null
            ? Effect.succeed([id, null] as const)
            : canRead(parties, collection).pipe(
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
      return yield* partiesOf(actor).pipe(
        Effect.flatMap((parties) => canRead(parties, collection)),
        Effect.catchTags({ AccessDenied: () => Effect.succeed(false) }),
      );
    }),
  };
});

export class CollectionService extends Context.Service<
  CollectionService,
  Effect.Success<typeof make>
>()("t45/collections/CollectionService") {}

export const layer = Layer.effect(CollectionService, make);
