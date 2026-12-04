import { getRecordOutputFields, type Attempt } from "@t45/contracts/models/Benchmark";
import type { Field } from "@t45/contracts/models/Field";
import { resolveRecordDisplay } from "@t45/contracts/models/Layout";
import type * as Schema from "effect/Schema";
import { useState } from "react";
import { useTranslation } from "~/i18n/locale";

import { apiQuery, useApiQuery } from "../../state/rpc";
import { formatRecordValue, renderRecordValue } from "../collections/Records";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { FoldChevron } from "../work/CardFold";
import { ComparisonRow, ComparisonStatus, ComparisonTable } from "../work/ComparisonCriteriaTable";
import { compareOutputs, readLegacyComparison } from "./benchmarkComparison";

const caseDraft = apiQuery("benchmarks.getCase");
type Check = Attempt["checks"][number];
type Comparison = NonNullable<Check["comparison"]>;

export function BenchmarkChecks({
  taskId,
  caseId,
  checks,
}: {
  readonly taskId: string;
  readonly caseId: string;
  readonly checks: ReadonlyArray<Check>;
}) {
  const t = useTranslation();
  const compared = checks.map((check) => ({
    check,
    comparison: check.comparison ?? readLegacyComparison(check.detail),
  }));
  const { data } = useApiQuery(
    compared.some(({ comparison }) => comparison !== undefined)
      ? caseDraft({ taskId, caseId })
      : null,
  );
  const titles = new Map<string, string>();
  for (const { collection, records } of data?.collections ?? []) {
    const field = resolveRecordDisplay(collection).title;
    if (field === undefined) continue;
    for (const record of records) {
      const title = formatRecordValue(field, record.values[field.id], record.files);
      if (title !== "") titles.set(record.key, title);
    }
  }
  const firstDifference = checks.find((check) => !check.isCorrect);
  return (
    <ol className="divide-y rounded-xl border bg-card">
      {compared.map(({ check, comparison }) => {
        const field = data?.stepFields.find(
          ({ label }) => label.slice(0, 200).trim() === check.label,
        );
        const linked = data?.collections.find(({ collection }) =>
          check.label.startsWith(`${collection.title} · `),
        );
        const recordKey =
          linked === undefined ? undefined : check.label.slice(linked.collection.title.length + 3);
        const title =
          recordKey === undefined ? check.label : (titles.get(recordKey) ?? check.label);
        const dataForComparison =
          comparison === undefined || check.comparison !== undefined
            ? comparison
            : {
                ...comparison,
                ...(field === undefined ? {} : { field }),
                ...(linked === undefined
                  ? {}
                  : { fields: getRecordOutputFields(linked.collection) }),
              };
        return (
          <li key={check.label}>
            <Collapsible defaultOpen={check === firstDifference}>
              <CollapsibleTrigger className="group flex w-full items-center gap-2 px-4 py-3 text-start text-sm hover:bg-muted/40">
                <FoldChevron />
                <span className="min-w-0 flex-1 font-medium wrap-anywhere">{title}</span>
                <Badge size="sm" variant={check.isCorrect ? "success" : "error"}>
                  {t(check.isCorrect ? "Correct" : "Incorrect")}
                </Badge>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="min-w-0 px-4 pb-4">
                  {dataForComparison === undefined ? (
                    <p className="whitespace-pre-wrap text-sm text-muted-foreground wrap-anywhere">
                      {check.detail}
                    </p>
                  ) : (
                    <CheckComparison
                      label={title}
                      comparison={dataForComparison}
                      recordTitles={titles}
                    />
                  )}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </li>
        );
      })}
    </ol>
  );
}

function CheckComparison({
  label,
  comparison,
  recordTitles,
}: {
  readonly label: string;
  readonly comparison: Comparison;
  readonly recordTitles: ReadonlyMap<string, string>;
}) {
  const t = useTranslation();
  const [showsMatching, setShowsMatching] = useState(false);
  const [entryId, setEntryId] = useState<string | null>(null);
  const allRows = compareOutputs(comparison, label, t, recordTitles);
  const entries = new Map<string, { label: string; differences: number }>();
  for (const { entry, isDifferent } of allRows) {
    if (entry === undefined) continue;
    entries.set(entry.id, {
      label: entry.label,
      differences: (entries.get(entry.id)?.differences ?? 0) + Number(isDifferent),
    });
  }
  const defaultEntry =
    [...entries].find(([, { differences }]) => differences > 0) ?? [...entries][0];
  const selected = entryId !== null && entries.has(entryId) ? entryId : (defaultEntry?.[0] ?? null);
  const rows = allRows.filter(({ entry }) => entry === undefined || entry.id === selected);
  const differences = rows.filter(({ isDifferent }) => isDifferent);
  const matching = rows.length - differences.length;
  const visible = showsMatching || differences.length === 0 ? rows : differences;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {entries.size > 1 && (
        <Select value={selected} onValueChange={setEntryId}>
          <SelectTrigger
            aria-label={t("Entry to compare")}
            className="w-full sm:w-fit max-w-full"
            isWrapped
          >
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {[...entries].map(([id, entry]) => (
              <SelectItem key={id} value={id}>
                {entry.label} ·{" "}
                {t(entry.differences === 1 ? "1 difference" : "{0} differences", entry.differences)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      <ComparisonTable
        label={label}
        property={t("Property")}
        left={t("Expected value")}
        right={t("Received value")}
      >
        <tbody>
          {visible.map((row) => {
            const context = row.context.slice(entries.size > 1 && row.entry !== undefined ? 2 : 1);
            return (
              <ComparisonRow
                key={row.id}
                label={
                  <>
                    {context.length > 0 && (
                      <span className="block text-xs font-normal text-muted-foreground">
                        {context.join(" › ")}
                      </span>
                    )}
                    {row.label}
                  </>
                }
                left={<OutputValue value={row.expected} field={row.field} />}
                right={<OutputValue value={row.actual} field={row.field} />}
                status={<ComparisonStatus status={row.isDifferent ? "different" : "equal"} />}
                isDifferent={row.isDifferent}
              />
            );
          })}
        </tbody>
      </ComparisonTable>
      {differences.length > 0 && matching > 0 && (
        <Button
          size="xs"
          variant="outline"
          className="self-start"
          onClick={() => setShowsMatching(!showsMatching)}
        >
          {t(showsMatching ? "Hide matching values" : "Show matching values ({0})", matching)}
        </Button>
      )}
    </div>
  );
}

function OutputValue({
  value,
  field,
}: {
  readonly value: Schema.Json | undefined;
  readonly field: Field | undefined;
}) {
  const t = useTranslation();
  if (value === undefined)
    return <span className="text-muted-foreground">{t("Not provided")}</span>;
  if (value === null) return <span className="text-muted-foreground">{t("None")}</span>;
  if (
    (field?.type === "number" && typeof value === "number") ||
    (field?.type === "select" && typeof value === "string") ||
    (field?.type === "text" && field.isMarkdown && typeof value === "string")
  )
    return renderRecordValue(field, value, [], undefined, true, t);
  if (typeof value === "boolean") return t(value ? "Yes" : "No");
  if (typeof value !== "object") return String(value);
  if (Object.keys(value).length === 0)
    return <span className="text-muted-foreground">{t("None")}</span>;
  if (Array.isArray(value))
    return (
      <ul className="list-disc ps-4">
        {value.map((entry, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- Saved comparison entries are immutable.
          <li key={index}>
            <OutputValue value={entry} field={undefined} />
          </li>
        ))}
      </ul>
    );
  return (
    <dl className="space-y-1">
      {Object.entries(value).map(([key, entry]) => (
        <div key={key}>
          <dt className="text-xs font-medium text-muted-foreground">{key}</dt>
          <dd>
            <OutputValue value={entry} field={undefined} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
