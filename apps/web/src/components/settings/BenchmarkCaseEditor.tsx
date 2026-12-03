import { useNavigate } from "@tanstack/react-router";
import type * as Schema from "effect/Schema";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";
import { isAttachmentImageMimeType } from "@t45/contracts/models/Attachment";
import {
  getRecordOutputFields,
  getRecordOutputValues,
  readStepOutput,
  withRecordOutputValues,
} from "@t45/contracts/models/Benchmark";
import {
  type Field as WorkflowField,
  type FieldValues,
  recordKeys,
  resolveFieldPath,
  withFieldValue,
} from "@t45/contracts/models/Field";
import type { CollectionRecordView } from "@t45/contracts/resources/Collections";
import type { FieldView } from "@t45/contracts/resources/Workflows";
import { buildFieldViews } from "@t45/core/fieldViews";
import { useTranslation } from "~/i18n/locale";

import { attachmentUploadUrl, decodeUploadResult } from "../../lib/attachmentUrl";
import { describeFailure } from "../../lib/failures";
import { api, type ApiInput, type ApiSuccess } from "../../rpc/api";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { RecordDialog } from "../collections/Records";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { FieldInputs } from "../work/StepFields";
import { RUN_STATUSES } from "../work/StepPage";
import { BenchmarkPage, benchmarkInventory, benchmarksPath } from "./BenchmarkEditor";

type History = ApiSuccess<"benchmarks.inventory">["historicalRuns"];
type RecordedCollections = ApiSuccess<"benchmarks.caseSource">["collections"];
type ExpectedOutput = ApiInput<"benchmarks.updateCase">["outputs"][number];
type SavedCase = ApiSuccess<"benchmarks.getCase">;
type ValueType = "text" | "number" | "boolean" | "null" | "json";
type OutputRow = {
  readonly id: number;
  readonly source: ExpectedOutput["source"];
  readonly fieldId: string;
  readonly type: ValueType;
  readonly value: string;
  readonly stepValues?: FieldValues | undefined;
  readonly pickedRecords?: ReadonlyArray<CollectionRecordView> | undefined;
};

const caseSource = apiQuery("benchmarks.caseSource");
const caseDraft = apiQuery("benchmarks.getCase");
const noMissingFields = new Set<string>();

const newOutput = (id: number, source: OutputRow["source"]): OutputRow => ({
  id,
  source,
  fieldId: "",
  type: "text",
  value: "",
});

function savedOutput(output: ExpectedOutput, index: number, stepValues: FieldValues): OutputRow {
  const { source, fieldId, expected } = output;
  const row = { ...newOutput(-1 - index, source), fieldId };
  if (source === "step") return { ...row, stepValues };
  if (expected === null) return { ...row, type: "null" };
  if (typeof expected === "string") return { ...row, value: expected };
  if (typeof expected === "number" || typeof expected === "boolean")
    return {
      ...row,
      type: typeof expected === "number" ? "number" : "boolean",
      value: String(expected),
    };
  return { ...row, type: "json", value: JSON.stringify(expected, null, 2) };
}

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

export function BenchmarkCaseEditor({
  taskId,
  caseId,
}: {
  readonly taskId: string;
  readonly caseId: string | undefined;
}) {
  const t = useTranslation();
  const inventory = useApiQuery(benchmarkInventory);
  const savedCase = useApiQuery(caseId === undefined ? null : caseDraft({ taskId, caseId }));
  const task = inventory.data?.tasks.find(({ id }) => id === taskId);
  const target = inventory.data?.agents.find(({ id }) => id === task?.agentId);
  if (caseId !== undefined)
    return (
      <BenchmarkPage title={t("Edit case")} taskId={taskId}>
        {savedCase.error !== null ? (
          <ErrorText text={savedCase.error} />
        ) : savedCase.data === null ? (
          <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
        ) : (
          <CaseForm
            key={`${taskId}:${caseId}`}
            taskId={taskId}
            editedCase={{ id: caseId, draft: savedCase.data }}
            history={[]}
            onSaved={() => {
              savedCase.refresh();
              inventory.refresh();
            }}
          />
        )}
      </BenchmarkPage>
    );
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
  editedCase,
  history,
  onSaved,
}: {
  readonly taskId: string;
  readonly editedCase?: { readonly id: string; readonly draft: SavedCase };
  readonly history: History;
  readonly onSaved: () => void;
}) {
  const t = useTranslation();
  const navigate = useNavigate();
  const draft = editedCase?.draft;
  const rowId = useRef(1);
  const [origin, setOrigin] = useState<"adHoc" | "history">(
    draft?.isRecorded ? "history" : "adHoc",
  );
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
  const [title, setTitle] = useState(draft?.title ?? "");
  const [input, setInput] = useState(draft?.input ?? "");
  const [files, setFiles] = useState<ReadonlyArray<File>>([]);
  const [keptFiles, setKeptFiles] = useState(() => draft?.files.map((_, index) => index) ?? []);
  const [description, setDescription] = useState(draft?.resultDescription ?? "");
  const [editedRows, setEditedRows] = useState<ReadonlyArray<OutputRow> | null>(
    () =>
      draft?.outputs.map((output, index) => savedOutput(output, index, draft.stepValues)) ?? null,
  );
  const [recordEdits, setRecordEdits] = useState<ReadonlyArray<CollectionRecordView>>([]);
  const [editingRecord, setEditingRecord] = useState<CollectionRecordView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reference = draft ?? savedInput.data;
  const editingCollection = reference?.collections.find(
    ({ collection }) => collection.id === editingRecord?.collectionId,
  )?.collection;
  const stepFields = reference?.stepFields ?? [];
  const stepValues = reference?.stepValues ?? {};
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
    const expected = expectedValue(row, field, stepValues);
    const linked =
      field?.type === "records"
        ? reference?.collections.find(({ collection }) => collection.id === field.collectionId)
        : undefined;
    const records =
      linked === undefined
        ? []
        : recordKeys(expected).flatMap((key) => {
            const saved = getLinkedRecord(linked, key, row.pickedRecords ?? [], recordEdits);
            return saved === undefined
              ? []
              : [{ key, values: getRecordOutputValues(linked.collection, saved.values) }];
          });
    return {
      source: row.source,
      fieldId: row.fieldId.trim(),
      expected,
      ...(records.length === 0 ? {} : { records }),
    };
  });
  const inputsReady =
    origin === "adHoc"
      ? input.trim() !== "" || files.length > 0 || keptFiles.length > 0
      : draft !== undefined || (selectedRun !== null && savedInput.data !== null);
  const ready =
    !busy &&
    inputsReady &&
    title.trim() !== "" &&
    (draft !== undefined || description.trim() !== "") &&
    outputs.every(
      ({ fieldId, expected, source }) =>
        fieldId !== "" &&
        expected !== undefined &&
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
    setBusy(true);
    setError(null);
    try {
      const common = {
        taskId,
        title: title.trim(),
      };
      if (editedCase !== undefined) {
        await api("benchmarks.updateCase", {
          ...common,
          caseId: editedCase.id,
          revision: editedCase.draft.revision,
          resultDescription: description.trim() || null,
          outputs: valid,
          ...(origin === "adHoc"
            ? {
                input: {
                  text: input.trim(),
                  keptFiles,
                  attachments: await Promise.all(files.map(uploadCaseFile)),
                },
              }
            : {}),
        });
      } else {
        const [first, ...others] = valid;
        if (first === undefined) return;
        const source =
          origin === "history" && selectedRun !== null
            ? { _tag: "history" as const, chatId: selectedRun }
            : {
                _tag: "adHoc" as const,
                input: input.trim(),
                attachments: await Promise.all(files.map(uploadCaseFile)),
              };
        await api("benchmarks.addCase", {
          ...common,
          source,
          resultDescription: description.trim(),
          outputs: [first, ...others],
        });
      }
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
          {draft === undefined && (
            <Field label={t("Case source")}>
              <Select
                value={origin}
                onValueChange={(value) => {
                  if (value === null || value === origin) return;
                  setOrigin(value);
                  setEditedRows(null);
                  setRecordEdits([]);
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
          )}
          {origin === "adHoc" ? (
            <>
              <Field label={t("Case input")}>
                <Textarea value={input} onChange={(event) => setInput(event.target.value)} />
              </Field>
              <Field label={t("Attachments")}>
                {draft !== undefined && keptFiles.length > 0 && (
                  <ul className="space-y-1">
                    {keptFiles.map((index) => (
                      <li key={index} className="flex items-center justify-between gap-2 text-sm">
                        <span className="min-w-0 wrap-anywhere">{draft.files[index]}</span>
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={t("Remove attachment")}
                          onClick={() =>
                            setKeptFiles((current) => current.filter((value) => value !== index))
                          }
                        >
                          <Trash2Icon aria-hidden />
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                <Input
                  type="file"
                  multiple
                  onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
                />
              </Field>
            </>
          ) : (
            <>
              {draft === undefined && (
                <Field label={t("Choose a run")}>
                  <Select
                    items={historyOptions}
                    value={selectedRun}
                    onValueChange={(value) => {
                      if (value === selectedRun) return;
                      setSelectedRun(value);
                      setEditedRows(null);
                      setRecordEdits([]);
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
              )}
              {isLoadingRun && savedInput.error === null && (
                <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
              )}
              {savedInput.error !== null && <ErrorText text={savedInput.error} />}
              {reference !== null && (
                <div className="space-y-2 text-sm text-muted-foreground">
                  <details key={selectedRun}>
                    <summary className="cursor-pointer font-medium">{t("Recorded input")}</summary>
                    <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3">
                      {reference.input}
                    </pre>
                    {reference.files.length > 0 && (
                      <p className="mt-2">{reference.files.join(", ")}</p>
                    )}
                  </details>
                  {draft === undefined && stepFields.length > 0 && (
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
              required={draft === undefined}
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
                collections={reference?.collections ?? []}
                recordEdits={recordEdits}
                onEditRecord={setEditingRecord}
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
      {editingRecord !== null && editingCollection !== undefined && (
        <RecordDialog
          collection={{ ...editingCollection, fields: getRecordOutputFields(editingCollection) }}
          record={{
            values: getRecordOutputValues(editingCollection, editingRecord.values),
            files: [],
          }}
          onClose={() => setEditingRecord(null)}
          onSaveDraft={(values) => {
            setRecordEdits((current) => [
              ...current.filter(
                ({ collectionId, key }) =>
                  collectionId !== editingRecord.collectionId || key !== editingRecord.key,
              ),
              { ...editingRecord, values },
            ]);
            setEditingRecord(null);
          }}
        />
      )}
    </form>
  );
}

function getLinkedRecord(
  saved: RecordedCollections[number],
  key: string,
  pickedRecords: ReadonlyArray<CollectionRecordView>,
  recordEdits: ReadonlyArray<CollectionRecordView>,
) {
  const isMatch = (record: CollectionRecordView) =>
    record.collectionId === saved.collection.id && record.key === key;
  const record = pickedRecords.find(isMatch) ?? saved.records.find(isMatch);
  if (record === undefined) return undefined;
  const draft = recordEdits.find(isMatch);
  return draft === undefined
    ? record
    : {
        ...record,
        values: withRecordOutputValues(saved.collection, record.values, draft.values),
      };
}

function addLinkedRecords(
  view: FieldView,
  field: WorkflowField,
  collections: RecordedCollections,
  pickedRecords: ReadonlyArray<CollectionRecordView>,
  recordEdits: ReadonlyArray<CollectionRecordView>,
): FieldView {
  const resolved = resolveFieldPath([field], view.key);
  if (typeof resolved === "string") return view;
  const definition = resolved.field;
  if (definition.type === "records") {
    const saved = collections.find(({ collection }) => collection.id === definition.collectionId);
    if (saved === undefined) return view;
    return {
      ...view,
      collection: saved.collection,
      records: recordKeys(view.value).flatMap((key) => {
        const record = getLinkedRecord(saved, key, pickedRecords, recordEdits);
        return record === undefined ? [] : [record];
      }),
    };
  }
  if (definition.type !== "group") return view;
  return {
    ...view,
    rows: view.rows.map((row) => ({
      ...row,
      fields: row.fields.map((child) =>
        addLinkedRecords(child, field, collections, pickedRecords, recordEdits),
      ),
    })),
  };
}

function OutputEditor({
  row,
  stepFields,
  stepValues,
  collections,
  recordEdits,
  onEditRecord,
  onChange,
  onRemove,
}: {
  readonly row: OutputRow;
  readonly stepFields: ReadonlyArray<WorkflowField>;
  readonly stepValues: FieldValues;
  readonly collections: RecordedCollections;
  readonly recordEdits: ReadonlyArray<CollectionRecordView>;
  readonly onEditRecord: (record: CollectionRecordView) => void;
  readonly onChange: (patch: Partial<OutputRow>) => void;
  readonly onRemove: (() => void) | undefined;
}) {
  const t = useTranslation();
  const field = row.source === "step" ? stepFields.find(({ id }) => id === row.fieldId) : undefined;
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
              addLinkedRecords(view, field, collections, row.pickedRecords ?? [], recordEdits),
            )}
            missing={noMissingFields}
            onSave={(key, value) =>
              onChange({ stepValues: withFieldValue([field], values, key, value) })
            }
            onRecordPicked={(record) =>
              onChange({ pickedRecords: [...(row.pickedRecords ?? []), record] })
            }
            onEditRecord={onEditRecord}
          />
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
