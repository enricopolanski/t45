import type {
  CalculationCard as StoredCalculationCard,
  CalculationEdits,
  CalculationForm as StoredCalculationForm,
  CalculationSection as StoredCalculationSection,
  CalculationTable as StoredCalculationTable,
} from "@t45/contracts/models/CalculationReview";
import type { Localized } from "@t45/contracts/models/Localization";
import type { StepView as StoredStepView } from "@t45/contracts/resources/Workflows";
import { useState, type FormEvent } from "react";
import { useLocale, useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { randomUUID } from "../../lib/utils";
import { api } from "../../rpc/api";
import { ExternalUrl } from "../ExternalUrl";
import { Badge } from "../ui/badge";
import { Spinner } from "../ui/spinner";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { CalculationItems, formatMetric } from "./CalculationItems";
import { CardFold } from "./CardFold";
import { useCandidates } from "./ItemCandidates";
import { formatStepResultValue } from "./formatStepResultValue";

// As the page shows them: each text in the viewer's language.
type CalculationCard = Localized<StoredCalculationCard>;
type CalculationForm = Localized<StoredCalculationForm>;
type CalculationSection = Localized<StoredCalculationSection>;
type CalculationTable = Localized<StoredCalculationTable>;
type StepView = Localized<StoredStepView>;

function LineText({ text, link }: CalculationCard["lines"][number]) {
  return link && /^https?:\/\/\S+$/iu.test(link) ? (
    <ExternalUrl href={link}>{text}</ExternalUrl>
  ) : (
    text
  );
}

function CardLines({ lines }: { readonly lines: CalculationCard["lines"] }) {
  return lines.map((line) => (
    <p key={JSON.stringify([line.text, line.link])} className="mt-1 break-words text-sm">
      <LineText {...line} />
    </p>
  ));
}

function ResultTable({ table }: { readonly table: CalculationTable }) {
  const t = useTranslation();
  const candidates = useCandidates();
  const recordKeyOf = (row: CalculationTable["rows"][number]) =>
    row.find(({ recordKey }) => recordKey !== undefined)?.recordKey;
  const hasActions =
    candidates !== null && table.rows.some((row) => recordKeyOf(row) !== undefined);
  const removed = hasActions ? candidates.removed : [];
  return (
    <div className="min-w-0 overflow-x-auto">
      <table aria-label={table.label} className="w-full text-sm">
        <thead>
          <tr className="border-b text-start text-xs text-muted-foreground">
            {table.columns.map((column) => (
              <th key={column} scope="col" className="px-2 py-1 text-start font-medium">
                {column}
              </th>
            ))}
            {hasActions ? (
              <th scope="col">
                <span className="sr-only">{t("Actions")}</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row) => {
            const recordKey = recordKeyOf(row);
            return (
              <tr key={JSON.stringify(row)} className="border-b last:border-0">
                {row.map((cell, index) => (
                  <td key={index} className="break-words px-2 py-1.5 tabular-nums">
                    <LineText {...cell} />
                  </td>
                ))}
                {hasActions ? (
                  <td className="px-2 py-1">
                    {recordKey === undefined ? null : candidates.actionsOf(recordKey)}
                  </td>
                ) : null}
              </tr>
            );
          })}
          {removed.map(({ recordKey, label }) => (
            <tr key={recordKey} className="border-b text-muted-foreground last:border-0">
              <td colSpan={table.columns.length} className="px-2 py-1.5">
                <span className="line-through">{label}</span> · {t("Removed")}
              </td>
              <td className="px-2 py-1">{candidates?.actionsOf(recordKey)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ResultCard({ card }: { readonly card: CalculationCard }) {
  const locale = useLocale();
  return (
    <section aria-label={card.label} className="min-w-0 rounded-lg border bg-muted/20 p-3">
      {card.label && <h3 className="text-sm font-medium">{card.label}</h3>}
      {card.value && (
        <p className="my-1 text-xl font-semibold tabular-nums">
          {formatStepResultValue(card.value, locale, {})}
        </p>
      )}
      <CardLines lines={card.lines} />
      {card.details && (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-muted-foreground">{card.details.label}</summary>
          <CardLines lines={card.details.lines} />
        </details>
      )}
    </section>
  );
}

function CalculationInputs({
  form,
  stepId,
  revision,
  onChanged,
}: {
  readonly form: CalculationForm;
  readonly stepId: string;
  readonly revision: string;
  readonly onChanged: () => void;
}) {
  const t = useTranslation();
  const [edited, setEdited] = useState<Readonly<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const values: Record<string, CalculationEdits[string]> = {};
    for (const field of form.editors) {
      const raw = edited[field.id];
      if (raw === undefined) continue;
      const value = raw.trim() === "" ? null : field.type === "number" ? Number(raw) : raw.trim();
      if (typeof value === "number" && !Number.isFinite(value)) return;
      values[field.id] = value;
    }
    if (!Object.keys(values).length) return;
    setSaving(true);
    setError(null);
    try {
      await api("workflows.setCalculatedStepRow", {
        stepId,
        commandId: randomUUID(),
        rowId: form.rowId,
        revision,
        values,
      });
      setEdited({});
      onChanged();
    } catch (cause) {
      setError(describeFailure(cause));
    } finally {
      setSaving(false);
    }
  }
  return (
    <form onSubmit={save} className="mt-3 space-y-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {form.editors.map((field) => (
          <Field key={field.id} label={field.label} size="xs">
            <Input
              type={field.type}
              step={
                field.type === "number"
                  ? field.decimals === undefined
                    ? "any"
                    : 10 ** -field.decimals
                  : undefined
              }
              min={field.type === "number" ? field.min : undefined}
              max={field.type === "number" ? field.max : undefined}
              size="sm"
              disabled={saving}
              value={edited[field.id] ?? String(field.value ?? "")}
              placeholder={field.sourceValue === null ? "—" : String(field.sourceValue)}
              onChange={(event) => setEdited({ ...edited, [field.id]: event.currentTarget.value })}
            />
          </Field>
        ))}
      </div>
      {error && <ErrorText text={error} />}
      <Button
        type="submit"
        variant="outline"
        size="sm"
        disabled={saving || Object.keys(edited).length === 0}
      >
        {form.actionLabel ?? t("Save")}
      </Button>
    </form>
  );
}

function ResultRow({
  row,
  renderForm,
}: {
  readonly row: CalculationSection["rows"][number];
  readonly renderForm: (form: CalculationForm) => React.ReactNode;
}) {
  const locale = useLocale();
  // Its figures show in its entry's row, where the ones that can be typed over are typed into.
  if (row.entry !== undefined)
    return renderForm({
      ...row.form,
      editors: row.form.editors.filter(
        ({ id }) => !row.metrics.some(({ editor }) => editor === id),
      ),
    });
  return (
    <div className="border-t py-3 first:border-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h4 className="font-semibold">{row.label}</h4>
        {row.isVisible && <span className="text-sm">{row.note}</span>}
      </div>
      {row.isVisible && (
        <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-sm sm:grid-cols-3 xl:grid-cols-4">
          {row.metrics.map((metric) => (
            <div key={metric.id}>
              <dt className="text-xs text-muted-foreground">{metric.label}</dt>
              <dd className="tabular-nums">{formatMetric(metric, locale)}</dd>
            </div>
          ))}
        </dl>
      )}
      {renderForm(row.form)}
    </div>
  );
}

export function CalculationReviewPanel({
  view,
  editable,
  fileExport,
  onChanged,
}: {
  readonly view: StepView;
  readonly editable: boolean;
  /** The step's file export, shown beside approval when the step completes records one at a time. */
  readonly fileExport?: ((isDisabled: boolean) => React.ReactNode) | undefined;
  readonly onChanged: () => void;
}) {
  const t = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const review = view.calculatedReview;
  const result = review?.result;
  if (!review || !result)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t("Calculating results…")}
      </p>
    );
  const { step } = view;
  async function approve(revision: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api("workflows.approveCalculatedStep", {
        stepId: step.id,
        commandId: randomUUID(),
        revision,
      });
      onChanged();
    } catch (error) {
      setError(describeFailure(error));
    } finally {
      setBusy(false);
    }
  }

  function renderForm(form: CalculationForm) {
    // A choice shows beside the table of the section's entries instead.
    const editors = form.editors.filter((editor) => editor.type !== "choice");
    if (!editable || !result || editors.length === 0) return null;
    const inputs = (
      <fieldset disabled={result.isPending}>
        <CalculationInputs
          form={{ ...form, editors }}
          stepId={step.id}
          revision={result.revision}
          onChanged={onChanged}
        />
      </fieldset>
    );
    return form.label === undefined ? (
      inputs
    ) : (
      <details className="my-3">
        <summary className="cursor-pointer text-sm font-medium text-primary">{form.label}</summary>
        {inputs}
      </details>
    );
  }

  function renderSectionContent(section: CalculationSection) {
    const visible = section.rows.filter(({ isVisible }) => isVisible);
    const additional = section.rows.filter(({ isVisible }) => !isVisible);
    return (
      <>
        {section.forms.map((form) => (
          // A row may have several forms, even without editors, told apart by their labels.
          <div
            key={JSON.stringify([
              form.rowId,
              form.label ?? form.actionLabel,
              form.editors.map(({ id }) => id),
            ])}
          >
            {renderForm(form)}
          </div>
        ))}
        {section.cards.map((card) => (
          <ResultCard key={card.label} card={card} />
        ))}
        {section.tables?.map((table) => (
          <ResultTable key={table.label} table={table} />
        ))}
        {visible.map((row) => (
          <ResultRow key={row.id} row={row} renderForm={renderForm} />
        ))}
        {visible.length === 0 && section.emptyRowsLabel && (
          <p className="text-sm text-muted-foreground">{section.emptyRowsLabel}</p>
        )}
        {editable && additional.length > 0 && section.additionalRowsLabel && (
          <details>
            <summary className="w-fit cursor-pointer text-sm font-medium text-primary">
              {section.additionalRowsLabel}
            </summary>
            {additional.map((row) => (
              <ResultRow key={row.id} row={row} renderForm={renderForm} />
            ))}
          </details>
        )}
      </>
    );
  }

  const pending = result.isPending && (
    <p
      role="status"
      className="flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm font-medium"
    >
      <Spinner size="md" />
      {t("Calculating results…")}
    </p>
  );
  if (review.items !== undefined)
    return (
      <div className="flex min-w-0 flex-col gap-4">
        {error && <ErrorText text={error} />}
        <CalculationItems
          view={view}
          items={review.items}
          result={result}
          isEditable={editable}
          isBusy={busy}
          onApprove={() => void approve(result.revision)}
          fileExport={fileExport}
          renderSectionContent={renderSectionContent}
          onChanged={onChanged}
        />
      </div>
    );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {error && <ErrorText text={error} />}
      {pending}
      {result.sections.map((section) => (
        <CardFold title={section.label} key={section.key}>
          {renderSectionContent(section)}
        </CardFold>
      ))}
      {editable && (
        <section className="card space-y-3 p-4">
          {result.approvalLabel && (
            <h3 className="text-sm font-semibold">{result.approvalLabel}</h3>
          )}
          {result.isApproved ? (
            <Badge variant="success">{t("Approved")}</Badge>
          ) : (
            <>
              {result.blockingReason && (
                <p className="text-sm text-muted-foreground">{result.blockingReason}</p>
              )}
              <Button
                type="button"
                size="sm"
                disabled={busy || result.isPending || !result.canApprove}
                onClick={() => void approve(result.revision)}
              >
                {t("Approve")}
              </Button>
            </>
          )}
        </section>
      )}
    </div>
  );
}
