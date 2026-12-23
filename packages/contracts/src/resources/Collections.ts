import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AccessDenied, AdminOnly } from "../auth/Authorization.ts";
import { Attachment } from "../models/Attachment.ts";
import {
  Collection,
  CollectionColumnOrder,
  CollectionExtension,
  CollectionRecord,
  RecordFilters,
  Refused,
} from "../models/Collection.ts";
import { FieldPathSegment, FieldValues } from "../models/Field.ts";
import { NonNegativeInt, StringId, TrimmedNonEmptyString } from "../models/primitives.ts";
import { NotFound } from "./errors.ts";

const CollectionErrors = Schema.Union([Refused, NotFound, AccessDenied]);

/** A record with the files its file fields hold. */
export const CollectionRecordView = Schema.Struct({
  ...CollectionRecord.fields,
  files: Schema.Array(Schema.Struct(Struct.pick(Attachment.fields, ["id", "name"]))),
});
export type CollectionRecordView = typeof CollectionRecordView.Type;

const FieldValueQuery = Schema.Struct({
  fieldId: FieldPathSegment,
  /** A URL field: each value then names a web address one of its records holds there. */
  linkFieldId: Schema.optionalKey(FieldPathSegment),
});

const FieldValuesWithCounts = Schema.Array(
  Schema.Struct({
    value: Schema.Union([Schema.String, Schema.Finite]),
    count: Schema.Finite,
    link: Schema.optionalKey(Schema.String),
  }),
);

/** What an admin sets of a collection. */
const CollectionDraft = Schema.Struct({
  ...Struct.pick(Collection.fields, [
    "title",
    "fields",
    "primaryKeyFieldId",
    "memberUserIds",
    "layout",
  ]),
  isPublished: Schema.optionalKey(Collection.fields.isPublished),
});

/**
 * What members and agents do with collections, each checking the caller's access itself; agents'
 * collection tools call these.
 */
export const CollectionOperations = RpcGroup.make(
  /** An admin creates collections. */
  Rpc.make("create", {
    payload: { ...CollectionDraft.fields, dataType: Collection.fields.dataType },
    success: Collection,
    error: CollectionErrors,
  }),
  Rpc.make("list", {
    success: Schema.Array(Collection),
    error: AccessDenied,
  }),
  Rpc.make("get", {
    payload: { collectionId: StringId },
    success: Collection,
    error: CollectionErrors,
  }),
  Rpc.make("getRecord", {
    payload: {
      collectionId: StringId,
      key: TrimmedNonEmptyString.annotate({ description: "The record's primary key value." }),
    },
    /** Null when the collection holds no record with that key. */
    success: Schema.NullOr(CollectionRecordView),
    error: CollectionErrors,
  }),
  /** The records that link this one, by the fields that do, in the collections the caller reads. */
  Rpc.make("listLinks", {
    payload: {
      collectionId: StringId,
      key: TrimmedNonEmptyString.annotate({ description: "The record's primary key value." }),
    },
    success: Schema.Array(
      Schema.Struct({
        collectionId: StringId,
        title: Schema.String,
        /** The field that links, with the groups it lies in. */
        label: Schema.String,
        recordCount: Schema.Int,
        /** The first of them. */
        keys: Schema.Array(Schema.String),
      }),
    ),
    error: CollectionErrors,
  }),
  /** The records with these primary key values; keys the collection holds no record for are left out. */
  Rpc.make("getRecords", {
    payload: {
      collectionId: StringId,
      keys: Schema.Array(TrimmedNonEmptyString).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(100),
      ),
    },
    success: Schema.Array(CollectionRecordView),
    error: CollectionErrors,
  }),
  Rpc.make("getRecordExtensions", {
    payload: { collectionId: StringId, key: TrimmedNonEmptyString },
    success: Schema.Array(
      Schema.Struct({ collection: Collection, record: Schema.NullOr(CollectionRecordView) }),
    ),
    error: CollectionErrors,
  }),
  Rpc.make("searchRecords", {
    payload: {
      collectionId: StringId,
      /** Words that each appear in one of the searched fields, ignoring case. */
      text: Schema.optionalKey(Schema.String),
      /** The fields the words are looked for in; those the collection's layout searches without it. */
      fields: Schema.optionalKey(Schema.Array(FieldPathSegment)),
      /** What top-level fields' values must be, all of them: exactly a value, or within a range. */
      filters: Schema.optionalKey(RecordFilters),
      /** Which filter menus need their available values and counts with this search. */
      filterChoices: Schema.optionalKey(Schema.Array(FieldValueQuery)),
      offset: Schema.optionalKey(NonNegativeInt),
      limit: Schema.optionalKey(
        NonNegativeInt.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
      ),
      /** The fields each record answers its values of; all of them without it, none when empty. */
      recordFields: Schema.optionalKey(Schema.Array(FieldPathSegment)),
    },
    success: Schema.Struct({
      records: Schema.Array(CollectionRecordView),
      /** Whether more records match after these. */
      hasMore: Schema.Boolean,
      /** How many records match, and how many the collection holds. */
      matchCount: NonNegativeInt,
      totalCount: NonNegativeInt,
      /** The values that match the search and all other filters, by filter field. */
      filterChoices: Schema.optionalKey(Schema.Record(FieldPathSegment, FieldValuesWithCounts)),
    }),
    error: CollectionErrors,
  }),
  /** For each URL, in order, the records whose URL field shows that page (see `showsPage`). */
  Rpc.make("findRecordsByPage", {
    payload: {
      collectionId: StringId,
      fieldId: FieldPathSegment.annotate({ description: "The top-level URL field to match." }),
      urls: Schema.Array(TrimmedNonEmptyString).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(200),
      ),
      recordFields: Schema.optionalKey(Schema.Array(FieldPathSegment)),
    },
    success: Schema.Array(
      Schema.Struct({ url: Schema.String, records: Schema.Array(CollectionRecordView) }),
    ),
    error: CollectionErrors,
  }),
  Rpc.make("listFieldValues", {
    payload: {
      collectionId: StringId,
      ...FieldValueQuery.fields,
    },
    /** The distinct values a top-level field holds, in order, up to 500, each with how many records hold it. */
    success: FieldValuesWithCounts,
    error: CollectionErrors,
  }),
  Rpc.make("saveRecord", {
    payload: {
      collectionId: StringId,
      /**
       * The record's values by field key, its primary key included. They replace the record with
       * that key whole, or add it when there is none.
       */
      values: FieldValues,
    },
    success: CollectionRecordView,
    error: CollectionErrors,
  }),
  /** Saves records as saveRecord does, in one call: all of them, or none when one is refused. */
  Rpc.make("saveRecords", {
    payload: {
      collectionId: StringId,
      records: Schema.Array(FieldValues).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    },
    success: Schema.Array(CollectionRecordView),
    error: CollectionErrors,
  }),
  /** Removes the record, refused while another collection's record links it. */
  Rpc.make("deleteRecord", {
    payload: {
      collectionId: StringId,
      key: TrimmedNonEmptyString.annotate({ description: "The record's primary key value." }),
    },
    error: CollectionErrors,
  }),
).prefix("collections.");

export const Collections = RpcGroup.make(
  Rpc.make("setExtension", {
    payload: { collectionId: StringId, extension: CollectionExtension },
    success: Collection,
    error: CollectionErrors,
  }),
  Rpc.make("update", {
    payload: { collectionId: StringId, ...CollectionDraft.fields },
    success: Collection,
    error: CollectionErrors,
  }),
  Rpc.make("reorderColumns", {
    payload: { collectionId: StringId, columnOrder: CollectionColumnOrder },
    success: Collection,
    error: CollectionErrors,
  }),
)
  .prefix("collections.")
  // Middleware applies only to existing RPCs: admins change collections; the rest check access.
  .middleware(AdminOnly)
  .merge(CollectionOperations);
