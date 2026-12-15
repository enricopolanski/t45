import { itemStatus, type ItemStatus, withItemEdits } from "@t45/contracts/models/CalculationItems";
import type {
  CalculationChoice,
  CalculationSection as StoredSection,
} from "@t45/contracts/models/CalculationReview";
import { type FieldValues, withFieldValue } from "@t45/contracts/models/Field";
import { resolveRecordDisplay } from "@t45/contracts/models/Layout";
import type { Localized } from "@t45/contracts/models/Localization";
import type { StepView as StoredStepView } from "@t45/contracts/resources/Workflows";
import { buildFieldViews } from "@t45/core/fieldViews";
import { InfoIcon } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { useLocale, useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { cn, randomUUID } from "../../lib/utils";
import { api } from "../../rpc/api";
import { listImageUrls } from "../collections/RecordDisplay";
import { formatRecordValue } from "../collections/Records";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { ErrorText } from "../ui/error-text";
import { CardFold } from "./CardFold";
import { ItemCandidates } from "./ItemCandidates";
import { type EntryResults, FieldInputs, FormGrid, layOutForm } from "./StepFields";

// As the page shows them: each text in the viewer's language.
type CalculationSection = Localized<StoredSection>;
type StepView = Localized<StoredStepView>;

/** A calculated figure in the viewer's language with its unit, or a dash when there is none. */
export const formatMetric = (
  metric: CalculationSection["rows"][number]["metrics"][number],
  locale: string,
) =>
  metric.value === null
    ? "—"
    : new Intl.NumberFormat(locale, {
        minimumFractionDigits: metric.decimals,
        maximumFractionDigits: metric.decimals,
      }).format(metric.value) + (metric.unit ? " " + metric.unit : "");

/**
 * The results of the rows that work out a repeatable group's entries, as columns of its table; a
 * figure a person may type over saves through `save`, and clearing it brings the worked-out one back.
 */
const listEntryResults = (
  rows: ReadonlyArray<CalculationSection["rows"][number]>,
  locale: string,
  isPending: boolean,
  save: (rowId: string, editorId: string, value: number | string | null) => void,
  aside: ReactNode,
) => {
  const byGroup = new Map<string, Array<{ entryId: string; row: (typeof rows)[number] }>>();
  for (const row of rows)
    if (row.entry !== undefined)
      byGroup.set(row.entry.fieldId, [
        ...(byGroup.get(row.entry.fieldId) ?? []),
        { entryId: row.entry.id, row },
      ]);
  return new Map(
    [...byGroup].map(([fieldId, linked]): [string, EntryResults] => {
      const metrics = [...new Map(linked.flatMap(({ row }) => row.metrics.map((m) => [m.id, m])))];
      return [
        fieldId,
        {
          headers: metrics.map(([, { label }]) => label),
          formulas: metrics.map(([, { formula }]) => formula),
          isPending,
          aside,
          byEntry: new Map(
            linked.map(({ entryId, row }) => [
              entryId,
              metrics.map(([id]) => {
                const metric = row.metrics.find((candidate) => candidate.id === id);
                if (metric === undefined) return { text: "" };
                const { editor, editorPer = 1, review } = metric;
                const field = row.form.editors.find((candidate) => candidate.id === editor);
                const decimals = field?.type === "number" ? (field.decimals ?? 10) : 10;
                return editor === undefined
                  ? {
                      text: formatMetric(metric, locale),
                      isBelowTarget: metric.isBelowTarget === true,
                      review,
                    }
                  : {
                      text: formatMetric(metric, locale),
                      review,
                      typed: {
                        value: metric.value === null ? "" : metric.value.toFixed(metric.decimals),
                        onSave: (typed: string) =>
                          save(
                            row.id,
                            editor,
                            typed === ""
                              ? null
                              : Number((Number(typed) / editorPer).toFixed(decimals)),
                          ),
                      },
                    };
              }),
            ]),
          ),
        },
      ];
    }),
  );
};

/**
 * A percentage on a bar laid out by the figure it stands for, which grows from left to right as the
 * percentage falls: green past the upper band, yellow between the bands and red below the lower,
 * with its fixed marks and the record's own value of the figure's field marked too. People drag the
 * knob to see the figure another percentage stands for; letting go enters it in that field, and the
 * knob follows the worked-out percentage again once it changes.
 */
function Meter({
  meter: { label, value, bands, marks, figure },
  original,
  onEnter,
}: {
  readonly meter: NonNullable<CalculationSection["meter"]> & { readonly value: number | null };
  /** The record's own value of the figure's field, before anything entered on the step. */
  readonly original: unknown;
  readonly onEnter: (fieldId: string, value: number) => void;
}) {
  const t = useTranslation();
  const locale = useLocale();
  const [dragged, setDragged] = useState<{ basis: number | null; at: number } | null>(null);
  const at = dragged?.basis === value ? dragged.at : value;
  const [low, high] = bands ?? [50, 50];
  const percent = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const amount = (shown: number) =>
    figure === undefined
      ? ""
      : `${new Intl.NumberFormat(locale, {
          minimumFractionDigits: figure.decimals,
          maximumFractionDigits: figure.decimals,
        }).format(shown)} ${figure.unit}`;
  const figureAt = (percentage: number) =>
    figure === undefined
      ? 0
      : Number(
          (figure.atZero * (1 - percentage / 100) - (figure.offset ?? 0)).toFixed(figure.decimals),
        );
  const fixed = [
    ...(marks ?? []),
    ...(figure !== undefined && typeof original === "number" && figure.atZero > 0
      ? [
          {
            label: t("Original: {0}", amount(original)),
            at: 100 * (1 - (original + (figure.offset ?? 0)) / figure.atZero),
          },
        ]
      : []),
  ].filter((mark) => mark.at >= 0 && mark.at <= 100);
  const enter = () => {
    if (figure?.fieldId !== undefined && dragged !== null && dragged.basis === value)
      onEnter(figure.fieldId, figureAt(dragged.at));
  };
  return (
    <div className="flex flex-col gap-1.5 self-end pb-1 sm:col-span-5">
      <p className="flex flex-wrap justify-between gap-x-3 text-sm">
        <span>
          <span className="font-medium">{label}</span>{" "}
          <span className="font-semibold tabular-nums">
            {at === null ? "—" : `${percent.format(at)} %`}
          </span>
        </span>
        {figure === undefined || at === null ? null : (
          <span>
            {figure.label}{" "}
            <span className="font-semibold tabular-nums">{amount(figureAt(at))}</span>
          </span>
        )}
      </p>
      <div className="relative">
        <input
          type="range"
          aria-label={label}
          min={0}
          max={100}
          step={0.5}
          disabled={value === null}
          value={at === null ? 0 : 100 - at}
          onChange={(event) =>
            setDragged({ basis: value, at: 100 - Number(event.currentTarget.value) })
          }
          onPointerUp={enter}
          onKeyUp={enter}
          className="relative z-10 h-3 w-full cursor-pointer appearance-none rounded-full disabled:cursor-default [&::-moz-range-thumb]:size-4 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-background [&::-moz-range-thumb]:bg-foreground [&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-background [&::-webkit-slider-thumb]:bg-foreground [&::-webkit-slider-thumb]:shadow"
          style={{
            // Yellow by the lower band, red only well past it.
            background: `linear-gradient(to right, #86efac 0%, #d9f99d ${100 - high}%, #fde68a ${100 - low}%, #f87171 ${100 - low / 2}%, #991b1b 100%)`,
          }}
        />
        <div aria-hidden className="relative h-9">
          {fixed.map((mark) => (
            <span
              key={mark.label}
              className="absolute top-0 flex -translate-x-1/2 flex-col items-center text-xs leading-tight font-medium whitespace-nowrap text-foreground"
              style={{ left: `${100 - mark.at}%` }}
            >
              <span className="h-2.5 w-0.5 bg-foreground" />
              {mark.label}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The meter's figure at each band, such as the most a cost may be for the minimum margin. */
function FiguresAtBands({ meter }: { readonly meter: NonNullable<CalculationSection["meter"]> }) {
  const locale = useLocale();
  const { figure, bands } = meter;
  if (figure?.atBands === undefined || bands === undefined) return null;
  const format = new Intl.NumberFormat(locale, {
    minimumFractionDigits: figure.decimals,
    maximumFractionDigits: figure.decimals,
  });
  return figure.atBands.slice(0, bands.length).map(({ label, formula }, index) => (
    <Fragment key={label}>
      <div className="flex min-w-0 flex-col gap-1 sm:col-span-3 sm:col-start-1">
        <span className="text-xs/4 font-medium">{label}</span>
        <output className="control-frame h-8.5 items-center gap-2 px-3 text-sm tabular-nums sm:h-7.5">
          <span className="text-muted-foreground">{figure.unit}</span>
          {format.format(figure.atZero * (1 - bands[index]! / 100) - (figure.offset ?? 0))}
        </output>
      </div>
      {formula === undefined ? null : (
        <p className="self-end py-1.5 text-sm text-muted-foreground tabular-nums sm:col-span-9">
          {formula}
        </p>
      )}
    </Fragment>
  ));
}

/** Groups and record lists show on their own below; other fields share rows, labels above. */
const isSetApart = (field: { readonly type: string }) =>
  field.type === "group" || field.type === "records";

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
    const values = withItemEdits(items.definitions, record.values, items.edits[record.key]);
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
      recordValues: record.values,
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

/** A choice the record's results follow, such as what they're worked out from. */
function ChoicePicker({
  choice,
  isDisabled,
  onPick,
}: {
  readonly choice: Localized<CalculationChoice>;
  readonly isDisabled: boolean;
  readonly onPick: (value: string) => void;
}) {
  return (
    <Select
      value={typeof choice.value === "string" ? choice.value : null}
      onValueChange={(value) => {
        if (typeof value === "string" && value !== choice.value) onPick(value);
      }}
      items={choice.options}
    >
      <SelectTrigger
        aria-label={choice.label}
        size="sm"
        className="ml-auto w-auto"
        disabled={isDisabled}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {choice.options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** One record: its fields to fill in, layered over the record, and its results. */
function ItemForm({
  stepId,
  items,
  item,
  isEditable,
  results,
  rows,
  forms,
  meter,
  revision,
  isPending,
  onChanged,
}: {
  readonly stepId: string;
  readonly items: Items;
  readonly item: Item;
  readonly isEditable: boolean;
  readonly results: ReactNode;
  /** The calculation's rows for this record, whose figures may show in its groups' tables. */
  readonly rows: CalculationSection["rows"];
  /** The calculation's forms for this record; their choices show beside its groups' tables. */
  readonly forms: CalculationSection["forms"];
  readonly meter: CalculationSection["meter"];
  readonly revision: string;
  readonly isPending: boolean;
  readonly onChanged: () => void;
}) {
  const t = useTranslation();
  const locale = useLocale();
  // What was just saved shows until the step's values catch up with it.
  const basis = JSON.stringify(item.values);
  const [saved, setSaved] = useState<{ basis: string; values: FieldValues } | null>(null);
  const values = saved?.basis === basis ? saved.values : item.values;
  const [error, setError] = useState<string | null>(null);
  const fields = items.definitions;
  // A field people can't change, such as a quoted price, shows greyed out.
  const views = buildFieldViews(fields, values, () => null).map((view) =>
    items.readOnly?.includes(view.key) ? { ...view, isReadOnly: true } : view,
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
        commandId: randomUUID(),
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
      </header>
      {error === null ? null : <ErrorText text={error} />}
      {item.excluded === undefined ? (
        <>
          <fieldset disabled={!isEditable} className="min-w-0">
            <div className="flex flex-col gap-5">
              <FormGrid
                // Figures of a few digits: twice as many columns keeps each box short.
                className="sm:grid-cols-12"
                form={layOutForm(
                  fields.filter((field) => !isSetApart(field)),
                  undefined,
                  views,
                  "",
                )}
                missing={new Set()}
                onSave={save}
                onUpload={() => undefined}
              >
                {meter?.value === undefined ? null : (
                  <Meter
                    meter={{ ...meter, value: meter.value }}
                    original={item.recordValues[meter.figure?.fieldId ?? ""]}
                    onEnter={(fieldId, value) => {
                      // Dragging over a figure people can't change only shows what another margin needs.
                      if (views.some((view) => view.key === fieldId && !view.isReadOnly))
                        save(fieldId, value);
                    }}
                  />
                )}
                {meter === undefined ? null : <FiguresAtBands meter={meter} />}
                {isPending ? (
                  <p
                    role="status"
                    className="flex items-center gap-2 self-end py-1.5 text-sm font-medium sm:col-span-4"
                  >
                    <Spinner size="md" />
                    {t("Calculating…")}
                  </p>
                ) : null}
              </FormGrid>
              <FieldInputs
                fields={views.filter(isSetApart)}
                missing={new Set()}
                isTableOnly
                entryResults={listEntryResults(
                  rows,
                  locale,
                  isPending,
                  (rowId, editorId, value) =>
                    void run(() =>
                      api("workflows.setCalculatedStepRow", {
                        stepId,
                        commandId: randomUUID(),
                        rowId,
                        revision,
                        values: { [editorId]: value },
                      }),
                    ),
                  forms.flatMap(({ rowId, editors }) =>
                    editors.flatMap((editor) =>
                      editor.type === "choice"
                        ? [
                            <ChoicePicker
                              key={`${rowId}.${editor.id}`}
                              choice={editor}
                              isDisabled={isPending}
                              onPick={(value) =>
                                void run(() =>
                                  api("workflows.setCalculatedStepRow", {
                                    stepId,
                                    commandId: randomUUID(),
                                    rowId,
                                    revision,
                                    values: { [editor.id]: value },
                                  }),
                                )
                              }
                            />,
                          ]
                        : [],
                    ),
                  ),
                )}
                onSave={save}
                onUpload={() => undefined}
              />
            </div>
          </fieldset>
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
                    commandId: randomUUID(),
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
  renderSectionContent,
  onChanged,
}: {
  readonly view: StepView;
  readonly items: Items;
  readonly result: Result;
  readonly isEditable: boolean;
  readonly isBusy: boolean;
  readonly onApprove: () => void;
  readonly fileExport: ((isDisabled: boolean) => ReactNode) | undefined;
  /** A section's results without its title, which an item already shows. */
  readonly renderSectionContent: (section: CalculationSection) => ReactNode;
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
            rows={result.sections
              .filter((section) => section.key === item.key)
              .flatMap(({ rows }) => rows)}
            forms={result.sections
              .filter((section) => section.key === item.key)
              .flatMap(({ forms }) => forms)}
            meter={result.sections.find((section) => section.key === item.key)?.meter}
            revision={result.revision}
            isPending={result.isPending}
            results={
              <ItemCandidates
                key={`candidates-${item.key}`}
                view={view}
                itemKey={item.key}
                isEditable={isEditable}
                onChanged={onChanged}
              >
                {result.sections
                  .filter((section) => section.key === item.key)
                  .map((section) => (
                    <div key={section.key} className="flex flex-col gap-4">
                      {renderSectionContent(section)}
                    </div>
                  ))}
              </ItemCandidates>
            }
          />
        </div>
      )}
      {result.sections
        .filter((section) => !keys.has(section.key))
        .map((section) => (
          <CardFold title={section.label} key={section.key}>
            {renderSectionContent(section)}
          </CardFold>
        ))}
    </>
  );
}
