import { useLocalizedView } from "~/i18n/locale";
import type { CollectionRecordView } from "@t45/contracts/resources/Collections";
import * as DateTime from "effect/DateTime";
import { createContext, useContext, useEffect, useState } from "react";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";

/** The step whose page shows the records: its view carries only what their tables and cards show. */
export const StepRecordsContext = createContext<string | null>(null);

/**
 * The whole of `record`, read again whenever it changes; null while it loads. Off a step page the
 * record is already whole.
 */
export function useWholeRecord(record: CollectionRecordView | undefined) {
  const stepId = useContext(StepRecordsContext);
  const version =
    record === undefined
      ? null
      : `${record.collectionId} ${record.key} ${DateTime.toEpochMillis(record.updatedAt)}`;
  const [loaded, setLoaded] = useState<{
    readonly version: string;
    readonly record: CollectionRecordView | null;
    readonly error: string | null;
  } | null>(null);
  const collectionId = record?.collectionId;
  const key = record?.key;
  useEffect(() => {
    if (stepId === null || collectionId === undefined || key === undefined || version === null)
      return;
    let isActive = true;
    void api("workflows.getStepRecord", { stepId, collectionId, key }).then(
      (whole) => isActive && setLoaded({ version, record: whole, error: null }),
      (failure: unknown) =>
        isActive && setLoaded({ version, record: null, error: describeFailure(failure) }),
    );
    return () => {
      isActive = false;
    };
  }, [stepId, collectionId, key, version]);
  const current = loaded?.version === version ? loaded : null;
  const whole = useLocalizedView(current?.record ?? null);
  if (stepId === null) return { record: record ?? null, error: null };
  return { record: whole, error: current?.error ?? null };
}
