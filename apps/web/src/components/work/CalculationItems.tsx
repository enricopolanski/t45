import {
  enteredItemFields,
  itemStatus,
  type ItemStatus,
  withItemEdits,
} from "@t45/contracts/models/CalculationItems";
import type { CalculationSection } from "@t45/contracts/models/CalculationReview";
import { type FieldValues, withFieldValue } from "@t45/contracts/models/Field";
import { resolveRecordDisplay } from "@t45/contracts/models/Layout";
import type { StepView } from "@t45/contracts/resources/Workflows";
import { buildFieldViews } from "@t45/core/fieldViews";
import { InfoIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { cn } from "../../lib/utils";
import { api } from "../../rpc/api";
import { listImageUrls } from "../collections/RecordDisplay";
import { formatRecordValue } from "../collections/Records";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { FieldInputs } from "./StepFields";
import { ReasonDialog } from "./ReasonDialog";

type Review = NonNullable<StepView["calculatedReview"]>;
type Items = NonNullable<Review["items"]>;
type Result = NonNullable<Review["result"]>;

const STATUS_DOTS: Record<ItemStatus, string> = {
  ready: "bg-success",
  missing: "bg-warning",
  excluded: "bg-muted-foreground/60",
};

/** The input's records, each with what people entered layered over it and where it stands. */
const listItems = (view: StepView, items: Items) => {
  const input = view.inputs.find(
    (field) => field.key === items.fieldId && field.type === "records",
  );
  const display = input?.collection ? resolveRecordDisplay(input.collection) : null;
  return (input?.records ?? []).map((record) => {
    const values = withItemEdits(record.values, items.edits[record.key]);
    const excluded = items.excludedItems[record.key];
    const title =
      display?.title === undefined
        ? record.key
        : formatRecordValue(display.title, record.values[display.title.id], record.files) ||
          record.key;
    const subtitle =
      display?.subtitle === undefined
        ? ""
        : formatRecordValue(display.subtitle, record.values[display.subtitle.id], record.files);
    return {
      key: record.key,
      title,
      subtitle,
      image: display === null ? undefined : listImageUrls(display, record)[0],
      values,
      excluded,
      ...itemStatus(items, items.definitions, values, excluded !== undefined),
    };
  });
};
type Item = ReturnType<typeof listItems>[number];

/** Points for the whole calculation that don't hold it up. */
function Notices({ notices }: { readonly notices: Result["notices"] }) {
  return (notices ?? []).map((notice) => (
    <section
      key={notice.label}
      aria-label={notice.label}
      className="rounded-lg border border-warning/30 bg-warning/8 px-4 py-3 text-sm"
    >
      <h3 className="flex items-center gap-2 font-medium text-warning-foreground">
        <InfoIcon aria-hidden className="size-4" />
        {notice.label}
      </h3>
      <ul className="mt-1.5 list-disc space-y-0.5 ps-9">
        {notice.lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  ));
}

function ItemStatusText({ item }: { readonly item: Item }) {
  const t = useTranslation();
  if (item.status === "excluded") return <>{t("Excluded")}</>;
  if (item.status === "ready") return <>{t("Ready")}</>;
  return <>{t("Missing: {0}", item.missing.join(", "))}</>;
}

/** What the reviewer approves: how many records are ready, what's still open, and the actions. */
function ApprovalBar({
  items,
  result,
  isEditable,
  isBusy,
  onApprove,
  fileExport,
}: {
  readonly items: ReadonlyArray<Item>;
  readonly result: Result;
  readonly isEditable: boolean;
  readonly isBusy: boolean;
  readonly onApprove: () => void;
  readonly fileExport: ((isDisabled: boolean) => ReactNode) | undefined;
}) {
  const t = useTranslation();
  const open = items.filter(({ status }) => status === "missing");
  const settled = items.length - open.length;
  const shown = open.slice(0, 3).map(({ title }) => title);
  return (
    <section
      aria-label={result.approvalLabel || t("Approval")}
      className="card flex flex-wrap items-center justify-between gap-3 p-4"
    >
      <div className="flex min-w-0 flex-col gap-0.5 text-sm">
        <p className="font-medium">{t("{0} of {1} ready", settled, items.length)}</p>
        {open.length > 0 ? (
          <p className="text-muted-foreground">
            {open.length > shown.length
              ? t("Still open: {0} and {1} more", shown.join(", "), open.length - shown.length)
              : t("Still open: {0}", shown.join(", "))}
          </p>
        ) : result.blockingReason && !result.isApproved ? (
          <p className="text-muted-foreground">{result.blockingReason}</p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {result.isApproved ? (
          <span className="text-sm font-medium text-success-foreground">{t("Approved")}</span>
        ) : isEditable ? (
          <Button
            type="button"
            disabled={isBusy || result.isPending || !result.canApprove || open.length > 0}
            onClick={onApprove}
          >
            {t("Approve")}
          </Button>
        ) : null}
        {fileExport?.(open.length > 0)}
      </div>
    </section>
  );
}

function ItemList({
  items,
  picked,
  onPick,
}: {
  readonly items: ReadonlyArray<Item>;
  readonly picked: string | undefined;
  readonly onPick: (key: string) => void;
}) {
  const t = useTranslation();
  return (
    <nav aria-label={t("Records")} className="flex flex-wrap gap-2">
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          aria-current={item.key === picked ? "true" : undefined}
          onClick={() => onPick(item.key)}
          className={cn(
            "flex max-w-72 items-center gap-2 rounded-full border bg-card px-3 py-1.5 text-left text-sm hover:bg-accent",
            item.key === picked && "border-primary bg-primary/6 font-medium text-primary",
          )}
        >
          <span
            aria-hidden
            className={cn("size-2 shrink-0 rounded-full", STATUS_DOTS[item.status])}
          />
          <span className={cn("truncate", item.status === "excluded" && "line-through")}>
            {item.title}
          </span>
          <span className="sr-only">
            <ItemStatusText item={item} />
          </span>
        </button>
      ))}
    </nav>
  );
}

/** One record: its fields to fill in, layered over the record, and its results. */
function ItemForm({
  stepId,
  items,
  item,
  isEditable,
  results,
  onChanged,
}: {
  readonly stepId: string;
  readonly items: Items;
  readonly item: Item;
  readonly isEditable: boolean;
  readonly results: ReactNode;
  readonly onChanged: () => void;
}) {
  const t = useTranslation();
  // What was just saved shows until the step's values catch up with it.
  const basis = JSON.stringify(item.values);
  const [saved, setSaved] = useState<{ basis: string; values: FieldValues } | null>(null);
  const values = saved?.basis === basis ? saved.values : item.values;
  const [error, setError] = useState<string | null>(null);
  const [isExcluding, setIsExcluding] = useState(false);
  const fields = items.definitions;
  const entered = enteredItemFields(items.edits[item.key]).flatMap((id) =>
    fields.filter((field) => field.id === id),
  );
  const run = async (call: () => Promise<unknown>) => {
    setError(null);
    try {
      await call();
      onChanged();
      return null;
    } catch (cause) {
      const failure = describeFailure(cause);
      setError(failure);
      return failure;
    }
  };
  const save = (key: string, value: Parameters<typeof withFieldValue>[3]) => {
    const fieldId = key.split(".", 1)[0]!;
    const next = withFieldValue(fields, values, key, value);
    setSaved({ basis, values: next });
    void run(() =>
      api("workflows.setCalculatedItem", {
        stepId,
        recordKey: item.key,
        fieldId,
        values: Object.fromEntries(
          Object.entries(next).filter(
            ([other]) => other === fieldId || other.startsWith(`${fieldId}.`),
          ),
        ),
      }),
    );
  };
  const reset = (fieldId: string) =>
    void run(() =>
      api("workflows.setCalculatedItem", { stepId, recordKey: item.key, fieldId, values: null }),
    );
  return (
    <article aria-label={item.title} className="card flex min-w-0 flex-col gap-5 p-4">
      <header className="flex items-start gap-4">
        {item.image === undefined ? null : (
          <img
            src={item.image}
            alt=""
            className="size-16 shrink-0 rounded border bg-background object-contain"
          />
        )}
        <div className="flex min-w-0 grow flex-col gap-0.5">
          <h3 className="font-semibold wrap-anywhere">{item.title}</h3>
          {item.subtitle ? <p className="text-sm text-muted-foreground">{item.subtitle}</p> : null}
          <p
            className={cn(
              "text-xs font-medium",
              item.status === "missing" ? "text-warning-foreground" : "text-muted-foreground",
            )}
          >
            <ItemStatusText item={item} />
          </p>
        </div>
        {isEditable && item.excluded === undefined ? (
          <Button
            type="button"
            size="sm"
            variant="destructive-outline"
            onClick={() => setIsExcluding(true)}
          >
            {t("Exclude from final calculation…")}
          </Button>
        ) : null}
      </header>
      {error === null ? null : <ErrorText text={error} />}
      {item.excluded === undefined ? (
        <>
          <fieldset disabled={!isEditable} className="min-w-0">
            <FieldInputs
              fields={buildFieldViews(fields, values, () => null)}
              missing={new Set()}
              isTableOnly
              onSave={save}
              onUpload={() => undefined}
            />
          </fieldset>
          {entered.length > 0 ? (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              {t("Entered here instead of the record's value:")}
              {entered.map((field) => (
                <span key={field.id} className="inline-flex items-center gap-1">
                  {field.label}
                  {isEditable ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="link"
                      aria-label={t("Use the record's {0}", field.label)}
                      onClick={() => reset(field.id)}
                    >
                      {t("Undo")}
                    </Button>
                  ) : null}
                </span>
              ))}
            </p>
          ) : null}
          {results}
        </>
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border bg-muted/40 p-4 text-sm">
          <div className="flex min-w-0 flex-col gap-1">
            <p className="font-medium">{t("Excluded")}</p>
            <p className="whitespace-pre-wrap wrap-anywhere">{item.excluded.reason}</p>
          </div>
          {isEditable ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                void run(() =>
                  api("workflows.excludeCalculatedItem", {
                    stepId,
                    recordKey: item.key,
                    reason: null,
                  }),
                )
              }
            >
              {t("Take back in")}
            </Button>
          ) : null}
        </div>
      )}
      <ReasonDialog
        open={isExcluding}
        onOpenChange={setIsExcluding}
        title={t("Exclude {0}", item.title)}
        placeholder={t("Why is it left out?")}
        confirmLabel={t("Exclude")}
        onConfirm={(reason) =>
          run(() => api("workflows.excludeCalculatedItem", { stepId, recordKey: item.key, reason }))
        }
      />
    </article>
  );
}

/**
 * The step's records one at a time, each with the fields people fill in and its results, under
 * the calculation's notices and the bar to approve it.
 */
export function CalculationItems({
  view,
  items,
  result,
  isEditable,
  isBusy,
  onApprove,
  fileExport,
  renderSection,
  onChanged,
}: {
  readonly view: StepView;
  readonly items: Items;
  readonly result: Result;
  readonly isEditable: boolean;
  readonly isBusy: boolean;
  readonly onApprove: () => void;
  readonly fileExport: ((isDisabled: boolean) => ReactNode) | undefined;
  readonly renderSection: (section: CalculationSection) => ReactNode;
  readonly onChanged: () => void;
}) {
  const t = useTranslation();
  const list = listItems(view, items);
  const [picked, setPicked] = useState<string>();
  const item = list.find(({ key }) => key === picked) ?? list[0];
  const keys = new Set(list.map(({ key }) => key));
  return (
    <>
      <Notices notices={result.notices} />
      <ApprovalBar
        items={list}
        result={result}
        isEditable={isEditable}
        isBusy={isBusy}
        onApprove={onApprove}
        fileExport={fileExport}
      />
      {item === undefined ? (
        <p className="text-sm text-muted-foreground">{t("No records yet.")}</p>
      ) : (
        <div className="flex flex-col gap-3">
          <ItemList items={list} picked={item.key} onPick={setPicked} />
          <ItemForm
            key={item.key}
            stepId={view.step.id}
            items={items}
            item={item}
            isEditable={isEditable}
            onChanged={onChanged}
            results={result.sections
              .filter((section) => section.key === item.key)
              .map((section) => (
                <div key={section.key}>{renderSection(section)}</div>
              ))}
          />
        </div>
      )}
      {result.sections
        .filter((section) => !keys.has(section.key))
        .map((section) => (
          <div key={section.key}>{renderSection(section)}</div>
        ))}
    </>
  );
}
