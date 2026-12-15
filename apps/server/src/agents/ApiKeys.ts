import { API_KEYS } from "@t45/contracts/models/Collection";
import { holdsData } from "@t45/contracts/models/Field";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import type { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";

type Records = CollectionRecordRepository["Service"];

/** The API keys collection's keys, each with its provider and whether a provider refused it. */
export const apiKeys = (records: Records) =>
  records.secretsOf(API_KEYS.collectionId, API_KEYS.keyFieldId).pipe(
    Effect.map((held) =>
      held.map((record) => ({
        name: record.key,
        provider: String(record.values[API_KEYS.providerFieldId] ?? ""),
        isRefused: holdsData(record.values[API_KEYS.refusalFieldId]),
        secret: record.secret,
      })),
    ),
  );

/**
 * Writes why a provider refused the key a run used on its record, where runs see to skip it, while
 * the record still holds that secret: a key an admin replaced or deleted meanwhile isn't refused.
 * The record is locked before its secret is read, so an admin's save or delete of it either
 * committed first, and the secret read is theirs, or waits until the refusal commits.
 */
export const refuseKey = Effect.fnUntraced(
  function* (
    records: Records,
    used: { readonly name: string; readonly secret: Redacted.Redacted },
    reason: string,
  ) {
    const record = yield* records.lock(API_KEYS.collectionId, used.name, "update");
    const secret = (yield* records.secretsOf(API_KEYS.collectionId, API_KEYS.keyFieldId)).find(
      (held) => held.key === used.name,
    )?.secret;
    if (
      record === null ||
      secret === undefined ||
      Redacted.value(secret) !== Redacted.value(used.secret)
    )
      return;
    const now = yield* DateTime.now;
    yield* records.save({
      ...record,
      values: {
        ...record.values,
        [API_KEYS.refusalFieldId]: `${DateTime.formatIso(now)}: ${reason}`,
      },
      updatedAt: now,
    });
  },
  (refusing, records) => records.transaction(refusing),
);
