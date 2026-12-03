import { useNavigate } from "@tanstack/react-router";
import type * as Schema from "effect/Schema";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";
import { isAttachmentImageMimeType } from "@t45/contracts/models/Attachment";
import { readStepOutput } from "@t45/contracts/models/Benchmark";
import {
  type Field as WorkflowField,
  type FieldValues,
  recordKeys,
  resolveFieldPath,
  withFieldValue,
} from "@t45/contracts/models/Field";
import { resolveRecordDisplay } from "@t45/contracts/models/Layout";
import type { CollectionRecordView } from "@t45/contracts/resources/Collections";
import type { FieldView } from "@t45/contracts/resources/Workflows";
import { buildFieldViews } from "@t45/core/fieldViews";
import { useTranslation } from "~/i18n/locale";

import { attachmentUploadUrl, decodeUploadResult } from "../../lib/attachmentUrl";
import { describeFailure } from "../../lib/failures";
import { api, type ApiInput, type ApiSuccess } from "../../rpc/api";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { FieldInputs } from "../work/StepFields";
import { RUN_STATUSES } from "../work/StepPage";
import { BenchmarkPage, benchmarkInventory, benchmarksPath } from "./BenchmarkEditor";

type History = ApiSuccess<"benchmarks.inventory">["historicalRuns"];
type RecordedCollections = ApiSuccess<"benchmarks.caseSource">["collections"];
type ExpectedOutput = ApiInput<"benchmarks.addCase">["outputs"][number];
type ValueType = "text" | "number" | "boolean" | "null" | "json";
type OutputRow = {
  readonly id: number;
  readonly source: ExpectedOutput["source"];
  readonly fieldId: string;
  readonly type: ValueType;
  readonly value: string;
  readonly stepValues?: FieldValues | undefined;
  readonly pickedRecords?: ReadonlyArray<CollectionRecordView> | undefined;
  readonly requireRecordImages?: boolean;
};

const caseSource = apiQuery("benchmarks.caseSource");
const noMissingFields = new Set<string>();

const newOutput = (id: number, source: OutputRow["source"]): OutputRow => ({
  id,
  source,
  fieldId: "",
  type: "text",
  value: "",
});

function expectedValue(
  row: OutputRow,
  field: WorkflowField | undefined,
  stepValues: FieldValues,
): Schema.Json | undefined {
  if (field !== undefined) {
    const output = readStepOutput(field, row.stepValues ?? stepValues);
    if (output !== undefined) return output;
    if (field.type === "group") return field.repeatable ? [] : {};
    return field.type === "records" ? [] : null;
  }
  switch (row.type) {
    case "text":
      return row.value;
    case "number": {
      const value = Number(row.value);
      return row.value.trim() && Number.isFinite(value) ? value : undefined;
    }
    case "boolean":
      return row.value === "true" ? true : row.value === "false" ? false : undefined;
    case "null":
      return null;
    case "json":
      try {
        const value: Schema.Json = JSON.parse(row.value);
        return value !== null && typeof value === "object" ? value : undefined;
      } catch {
        return undefined;
      }
  }
}

async function uploadCaseFile(file: File) {
  const mimeType = file.type || "application/octet-stream";
  const type = isAttachmentImageMimeType(mimeType) ? "image" : "file";
  const response = await fetch(attachmentUploadUrl({ type, name: file.name, mimeType }), {
    method: "POST",
    body: file,
  });
  const result = await response.text();
  if (!response.ok) throw new Error(result || response.statusText);
  return decodeUploadResult(result).attachmentId;
}

export function BenchmarkCaseEditor({ taskId }: { readonly taskId: string }) {
  const t = useTranslation();
  const inventory = useApiQuery(benchmarkInventory);
  const task = inventory.data?.tasks.find(({ id }) => id === taskId);
  const target = inventory.data?.agents.find(({ id }) => id === task?.agentId);
  return (
    <BenchmarkPage title={t("Add case")} taskId={taskId}>
      {inventory.error ? (
        <ErrorText text={inventory.error} />
      ) : inventory.data === null ? (
        <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : task === undefined || target === undefined ? (
        <p className="text-sm text-muted-foreground">
          {t("Choose an available agent in benchmark settings.")}
        </p>
      ) : (
        <CaseForm
          key={taskId}
          taskId={taskId}
          history={inventory.data.historicalRuns.filter(
            (run) => run.agentId === target.id && run.canUseAsCase,
          )}
          onSaved={inventory.refresh}
        />
      )}
    </BenchmarkPage>
  );
}

function CaseForm({
  taskId,
  history,
  onSaved,
}: {
  readonly taskId: string;
  readonly history: History;
  readonly onSaved: () => void;
}) {
  const t = useTranslation();
  const navigate = useNavigate();
  const rowId = useRef(1);
  const [origin, setOrigin] = useState<"adHoc" | "history">("adHoc");
  const [selectedRun, setSelectedRun] = useState<History[number]["chatId"] | null>(null);
  const savedInput = useApiQuery(
    origin === "history" && selectedRun !== null
      ? caseSource({ taskId, chatId: selectedRun })
      : null,
  );
  const historyOptions = history.map(({ chatId, title, startedAt, status }) => ({
    value: chatId,
    label: `${title} · ${formatDayAwareTimestamp(startedAt)} · ${t(RUN_STATUSES[status].label)}`,
  }));
  const [title, setTitle] = useState("");
  const [input, setInput] = useState("");
  const [files, setFiles] = useState<ReadonlyArray<File>>([]);
  const [description, setDescription] = useState("");
  const [editedRows, setEditedRows] = useState<ReadonlyArray<OutputRow> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stepFields = savedInput.data?.stepFields ?? [];
  const stepValues = savedInput.data?.stepValues ?? {};
  const recordedRows = stepFields.flatMap((field, index) =>
    readStepOutput(field, stepValues) === undefined
      ? []
      : [{ ...newOutput(-1 - index, "step"), fieldId: field.id, stepValues }],
  );
  const rows = editedRows ?? (recordedRows.length > 0 ? recordedRows : [newOutput(0, "answer")]);
  const isLoadingRun = origin === "history" && selectedRun !== null && savedInput.data === null;
  const outputs = rows.map((row) => {
    const field =
      row.source === "step" ? stepFields.find(({ id }) => id === row.fieldId) : undefined;
    return {
      source: row.source,
      fieldId: row.fieldId.trim(),
      expected: expectedValue(row, field, stepValues),
      ...(row.requireRecordImages ? { requireRecordImages: true as const } : {}),
    };
  });
  const inputsReady =
    origin === "adHoc"
      ? input.trim() !== "" || files.length > 0
      : selectedRun !== null && savedInput.data !== null;
  const ready =
    !busy &&
    inputsReady &&
    title.trim() !== "" &&
    description.trim() !== "" &&
    outputs.every(
      ({ fieldId, expected, source, requireRecordImages }) =>
        fieldId !== "" &&
        expected !== undefined &&
        (!requireRecordImages || recordKeys(expected).length > 0) &&
        (source === "answer" || stepFields.some(({ id }) => id === fieldId)),
    );
  const updateRow = (id: number, patch: Partial<OutputRow>) =>
    setEditedRows((current) =>
      (current ?? rows).map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
  const save = async () => {
    if (!ready) return;
    const valid = outputs.flatMap(({ expected, ...output }) =>
      expected === undefined ? [] : [{ ...output, expected }],
    );
    const [first, ...others] = valid;
    if (first === undefined || (origin === "history" && selectedRun === null)) return;
    setBusy(true);
    setError(null);
    try {
      const source =
        origin === "history" && selectedRun !== null
          ? { _tag: "history" as const, chatId: selectedRun }
          : {
              _tag: "adHoc" as const,
              input: input.trim(),
              attachments: await Promise.all(files.map(uploadCaseFile)),
            };
      await api("benchmarks.addCase", {
        taskId,
        title: title.trim(),
        source,
        resultDescription: description.trim(),
        outputs: [first, ...others],
      });
      onSaved();
      void navigate({ to: benchmarksPath, search: { taskId } });
    } catch (failure) {
      setError(describeFailure(failure));
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <section className="rounded-xl border border-border bg-card p-5">
        <Fieldset disabled={busy}>
          <Field label={t("Name")}>
            <Input
              required
              maxLength={200}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </Field>
          <Field label={t("Case source")}>
            <Select
              value={origin}
              onValueChange={(value) => {
                if (value === null || value === origin) return;
                setOrigin(value);
                setEditedRows(null);
              }}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="adHoc">{t("Ad-hoc case")}</SelectItem>
                <SelectItem value="history">{t("Recorded run")}</SelectItem>
              </SelectPopup>
            </Select>
          </Field>
          {origin === "adHoc" ? (
            <>
              <Field label={t("Case input")}>
                <Textarea value={input} onChange={(event) => setInput(event.target.value)} />
              </Field>
              <Field label={t("Attachments")}>
                <Input
                  type="file"
                  multiple
                  onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
                />
              </Field>
            </>
          ) : (
            <>
              <Field label={t("Choose a run")}>
                <Select
                  items={historyOptions}
                  value={selectedRun}
                  onValueChange={(value) => {
                    if (value === selectedRun) return;
                    setSelectedRun(value);
                    setEditedRows(null);
                  }}
                  disabled={history.length === 0}
                >
                  <SelectTrigger>
                    <SelectValue placeholder={t("Choose a run")} />
                  </SelectTrigger>
                  <SelectPopup>
                    {historyOptions.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {history.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    {t("This agent has no finished runs.")}
                  </p>
                )}
              </Field>
              {isLoadingRun && savedInput.error === null && (
                <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
              )}
              {savedInput.error !== null && <ErrorText text={savedInput.error} />}
              {savedInput.data !== null && (
                <div className="space-y-2 text-sm text-muted-foreground">
                  <details key={selectedRun}>
                    <summary className="cursor-pointer font-medium">{t("Recorded input")}</summary>
                    <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3">
                      {savedInput.data.input}
                    </pre>
                    {savedInput.data.files.length > 0 && (
                      <p className="mt-2">{savedInput.data.files.join(", ")}</p>
                    )}
                  </details>
                  {stepFields.length > 0 && (
                    <p>
                      {t(
                        "Replays use the recorded input and a copy of the current ticket. Checked step fields start empty.",
                      )}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </Fieldset>
      </section>

      <section className="rounded-xl border border-border bg-card p-5">
        <Fieldset disabled={busy || isLoadingRun}>
          <h2 className="text-base font-semibold">{t("Good result")}</h2>
          <Field
            label={t("Result description")}
            description={t(
              "Describe what the expected output means. The agent does not see this description or the expected values.",
            )}
          >
            <Textarea
              required
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </Field>
          <div className="flex flex-col gap-3">
            <h3 className="text-sm font-medium">{t("Expected output")}</h3>
            {rows.map((row) => (
              <OutputEditor
                key={row.id}
                row={row}
                stepFields={stepFields}
                stepValues={stepValues}
                collections={savedInput.data?.collections ?? []}
                onChange={(patch) => updateRow(row.id, patch)}
                onRemove={
                  rows.length === 1
                    ? undefined
                    : () => setEditedRows(rows.filter(({ id }) => id !== row.id))
                }
              />
            ))}
            <Button
              size="sm"
              variant="outline"
              className="self-start"
              onClick={() => {
                const id = rowId.current++;
                setEditedRows([...rows, newOutput(id, stepFields.length > 0 ? "step" : "answer")]);
              }}
            >
              <PlusIcon aria-hidden />
              {t("Add output field")}
            </Button>
          </div>
        </Fieldset>
      </section>

      {error !== null && <ErrorText text={error} />}
      <div>
        <Button type="submit" disabled={!ready}>
          {t("Save case")}
        </Button>
      </div>
    </form>
  );
}

function addLinkedRecords(
  view: FieldView,
  field: WorkflowField,
  collections: RecordedCollections,
  pickedRecords: ReadonlyArray<CollectionRecordView>,
): FieldView {
  const resolved = resolveFieldPath([field], view.key);
  if (typeof resolved === "string") return view;
  const definition = resolved.field;
  if (definition.type === "records") {
    const saved = collections.find(({ collection }) => collection.id === definition.collectionId);
    if (saved === undefined) return view;
    const byKey = new Map(
      [
        ...saved.records,
        ...pickedRecords.filter(({ collectionId }) => collectionId === definition.collectionId),
      ].map((record) => [record.key, record]),
    );
    return {
      ...view,
      collection: saved.collection,
      records: recordKeys(view.value).flatMap((key) => {
        const record = byKey.get(key);
        return record === undefined ? [] : [record];
      }),
    };
  }
  if (definition.type !== "group") return view;
  return {
    ...view,
    rows: view.rows.map((row) => ({
      ...row,
      fields: row.fields.map((child) => addLinkedRecords(child, field, collections, pickedRecords)),
    })),
  };
}

function OutputEditor({
  row,
  stepFields,
  stepValues,
  collections,
  onChange,
  onRemove,
}: {
  readonly row: OutputRow;
  readonly stepFields: ReadonlyArray<WorkflowField>;
  readonly stepValues: FieldValues;
  readonly collections: RecordedCollections;
  readonly onChange: (patch: Partial<OutputRow>) => void;
  readonly onRemove: (() => void) | undefined;
}) {
  const t = useTranslation();
  const field = row.source === "step" ? stepFields.find(({ id }) => id === row.fieldId) : undefined;
  const collection =
    field?.type === "records"
      ? collections.find(({ collection }) => collection.id === field.collectionId)?.collection
      : undefined;
  const imageField = collection === undefined ? undefined : resolveRecordDisplay(collection).image;
  const values = row.stepValues ?? stepValues;
  const types = [
    { value: "text", label: t("Text") },
    { value: "number", label: t("Number") },
    { value: "boolean", label: t("True or false") },
    { value: "null", label: t("Null") },
    { value: "json", label: t("Object or list") },
  ] satisfies ReadonlyArray<{ value: ValueType; label: string }>;
  return (
    <div className="relative grid gap-3 rounded-lg border p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
      {stepFields.length > 0 && (
        <Field label={t("Check result in")}>
          <Select<OutputRow["source"]>
            value={row.source}
            onValueChange={(value) => {
              if (value !== null)
                onChange({
                  source: value,
                  fieldId: "",
                  stepValues: undefined,
                  pickedRecords: undefined,
                  requireRecordImages: false,
                });
            }}
          >
            <SelectTrigger size="sm" className="min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="answer">{t("Agent response")}</SelectItem>
              <SelectItem value="step">{t("Workflow step field")}</SelectItem>
            </SelectPopup>
          </Select>
        </Field>
      )}
      <Field
        label={row.source === "answer" ? t("Field key") : t("Workflow step field")}
        className="sm:col-start-2 sm:row-start-1"
      >
        {row.source === "answer" ? (
          <Input
            size="sm"
            required
            maxLength={200}
            value={row.fieldId}
            onChange={(event) => onChange({ fieldId: event.target.value })}
          />
        ) : (
          <Select
            items={stepFields.map(({ id, label }) => ({ value: id, label }))}
            value={row.fieldId || null}
            onValueChange={(value) =>
              onChange({
                fieldId: value ?? "",
                stepValues: undefined,
                pickedRecords: undefined,
                requireRecordImages: false,
              })
            }
          >
            <SelectTrigger size="sm">
              <SelectValue placeholder={t("Choose a field")} />
            </SelectTrigger>
            <SelectPopup>
              {stepFields.map(({ id, label }) => (
                <SelectItem key={id} value={id}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
      </Field>
      {field !== undefined ? (
        <div key={field.id} className="col-span-full flex min-w-0 flex-col gap-3">
          <FieldInputs
            areRecordsReadOnly
            fields={buildFieldViews([field], values, () => null).map((view) =>
              addLinkedRecords(view, field, collections, row.pickedRecords ?? []),
            )}
            missing={noMissingFields}
            onSave={(key, value) =>
              onChange({ stepValues: withFieldValue([field], values, key, value) })
            }
            onRecordPicked={(record) =>
              onChange({ pickedRecords: [...(row.pickedRecords ?? []), record] })
            }
          />
          {imageField !== undefined && (
            <Field label={t("Require an image in {0} for each record", imageField.label)}>
              <Switch
                size="sm"
                checked={row.requireRecordImages ?? false}
                onCheckedChange={(requireRecordImages) => onChange({ requireRecordImages })}
              />
            </Field>
          )}
        </div>
      ) : row.source === "answer" ? (
        <>
          <Field label={t("Value type")} className="sm:col-start-1">
            <Select<ValueType>
              items={types}
              value={row.type}
              onValueChange={(type) => {
                if (type !== null) onChange({ type, value: "" });
              }}
            >
              <SelectTrigger size="sm" className="min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {types.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>
          {row.type !== "null" && (
            <Field label={t("Expected value")} className="sm:col-start-2 sm:row-start-2">
              {row.type === "boolean" ? (
                <Select
                  value={row.value || null}
                  onValueChange={(value) => onChange({ value: value ?? "" })}
                >
                  <SelectTrigger size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="true">{t("True")}</SelectItem>
                    <SelectItem value="false">{t("False")}</SelectItem>
                  </SelectPopup>
                </Select>
              ) : row.type === "json" ? (
                <Textarea
                  required
                  placeholder='{"example": 1}'
                  value={row.value}
                  onChange={(event) => onChange({ value: event.target.value })}
                />
              ) : (
                <Input
                  size="sm"
                  type={row.type}
                  step="any"
                  value={row.value}
                  onChange={(event) => onChange({ value: event.target.value })}
                />
              )}
            </Field>
          )}
        </>
      ) : null}
      {onRemove !== undefined && (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("Remove output field")}
          onClick={onRemove}
          className="col-span-full justify-self-start"
        >
          <Trash2Icon aria-hidden />
        </Button>
      )}
    </div>
  );
}
