import { API_KEYS } from "@t45/contracts/models/Collection";
import { holdsData } from "@t45/contracts/models/Field";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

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

/** Writes why a provider refused the key `name` on its record, where runs see to skip it. */
export const refuseKey = Effect.fnUntraced(function* (
  records: Records,
  name: string,
  reason: string,
) {
  const record = yield* records.get(API_KEYS.collectionId, name);
  if (record === null) return;
  const now = yield* DateTime.now;
  yield* records.save({
    ...record,
    values: {
      ...record.values,
      [API_KEYS.refusalFieldId]: `${DateTime.formatIso(now)}: ${reason}`,
    },
    updatedAt: now,
  });
});
