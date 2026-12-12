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
import { collectionListQuery } from "../collections/collectionQueries";
import { RecordDialog } from "../collections/Records";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { FieldInputs } from "../work/StepFields";
import { RUN_STATUSES } from "../work/StepPage";
import { STEP_STATE_LABELS } from "../work/workLogic";
import { BenchmarkPage, benchmarkInventory, benchmarksPath } from "./BenchmarkEditor";

type History = ApiSuccess<"benchmarks.inventory">["historicalRuns"];
type RecordedCollections = ApiSuccess<"benchmarks.caseSource">["collections"];
type ExpectedOutput = ApiInput<"benchmarks.updateCase">["outputs"][number];
type ExpectedOutcome = SavedCase["outcomes"][number];
type OutcomeRow = {
  readonly id: number;
  readonly kind: ExpectedOutcome["_tag"];
  readonly status: Extract<ExpectedOutcome, { _tag: "stepStatus" }>["expected"];
  readonly name: string;
  readonly text: string;
  /** An outcome this form shows but doesn't edit, kept as saved. */
  readonly saved?: ExpectedOutcome;
};
type EditableOutcomeKind = "stepStatus" | "stepComments" | "toolNotUsed";
type SavedCase = ApiSuccess<"benchmarks.getCase">;
type HandoffRow = { readonly title: string; readonly phase: string; readonly answer: string };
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

const newOutcome = (id: number, kind: OutcomeRow["kind"]): OutcomeRow => ({
  id,
  kind,
  status: "blocked",
  name: "",
  text: "",
});

function savedOutcome(outcome: ExpectedOutcome, index: number): OutcomeRow {
  const row = newOutcome(-1 - index, outcome._tag);
  switch (outcome._tag) {
    case "stepStatus":
      return { ...row, status: outcome.expected };
    case "stepComments":
      return { ...row, text: outcome.contains ?? "" };
    case "toolNotUsed":
      return { ...row, name: outcome.name, text: outcome.inputContains ?? "" };
    default:
      return { ...row, saved: outcome };
  }
}

function expectedOutcome(row: OutcomeRow): ExpectedOutcome | undefined {
  const text = row.text.trim();
  switch (row.kind) {
    case "recordCount":
    case "answerValue":
      return row.saved;
    case "stepStatus":
      return { _tag: row.kind, expected: row.status };
    case "stepComments":
      return { _tag: row.kind, ...(text === "" ? {} : { contains: text }) };
    case "toolNotUsed":
      return row.name.trim() === ""
        ? undefined
        : {
            _tag: row.kind,
            name: row.name.trim(),
            ...(text === "" ? {} : { inputContains: text }),
          };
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
  const automation = inventory.data?.automations.find(({ id }) => id === task?.automationId);
  const targetAgentIds =
    automation?.phases.map(({ agentId }) => agentId) ??
    inventory.data?.agents.flatMap(({ id }) => (id === task?.agentId ? [id] : [])) ??
    [];
  const history = (inventory.data?.historicalRuns ?? []).filter(
    (run) =>
      run.canUseAsCase &&
      // An automation's case starts from a run of its first phase on a workflow step.
      (automation === undefined
        ? targetAgentIds.includes(run.agentId)
        : run.firstPhaseAutomationId === automation.id),
  );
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
            history={history}
            isRecordedOnly={automation !== undefined}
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
      ) : task === undefined || targetAgentIds.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t("Choose an available agent in benchmark settings.")}
        </p>
      ) : (
        <CaseForm
          key={taskId}
          taskId={taskId}
          history={history}
          isRecordedOnly={automation !== undefined}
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
  isRecordedOnly = false,
  onSaved,
}: {
  readonly taskId: string;
  readonly editedCase?: { readonly id: string; readonly draft: SavedCase };
  readonly history: History;
  /**
   * An automation runs only on a step a recorded run worked on, with its phases' real prompts, so
   * its case has no previous phase answer and checks no response fields.
   */
  readonly isRecordedOnly?: boolean;
  readonly onSaved: () => void;
}) {
  const t = useTranslation();
  const navigate = useNavigate();
  const draft = editedCase?.draft;
  const rowId = useRef(1);
  const [origin, setOrigin] = useState<"adHoc" | "history">(
    draft?.isRecorded || isRecordedOnly ? "history" : "adHoc",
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
  const [pagesFile, setPagesFile] = useState<File | null>(null);
  const [shouldKeepPages, setShouldKeepPages] = useState(true);
  const [description, setDescription] = useState(draft?.resultDescription ?? "");
  const [editedRows, setEditedRows] = useState<ReadonlyArray<OutputRow> | null>(
    () =>
      draft?.outputs.map((output, index) => savedOutput(output, index, draft.stepValues)) ?? null,
  );
  const [outcomeRows, setOutcomeRows] = useState<ReadonlyArray<OutcomeRow>>(
    () => draft?.outcomes.map(savedOutcome) ?? [],
  );
  const [wholeCollectionIds, setWholeCollectionIds] = useState<ReadonlyArray<string>>(
    () => draft?.wholeCollectionIds ?? [],
  );
  const allCollections = useApiQuery(collectionListQuery);
  const [editedHandoff, setEditedHandoff] = useState<HandoffRow | null>(null);
  const [recordEdits, setRecordEdits] = useState<ReadonlyArray<CollectionRecordView>>([]);
  const [editingRecord, setEditingRecord] = useState<CollectionRecordView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A case drawn from a flow path can take a recorded run until it has one.
  const canBindRun = draft?.flowEnding !== undefined && !draft.isRecorded;
  const reference = (canBindRun ? savedInput.data : null) ?? draft ?? savedInput.data;
  // A case drawn from a flow path expects its ending once a run gives it a step.
  const expectsEnding =
    draft?.flowEnding !== undefined && selectedRun !== null && savedInput.data?.hasStep === true;
  const editingCollection = reference?.collections.find(
    ({ collection }) => collection.id === editingRecord?.collectionId,
  )?.collection;
  const stepFields = reference?.stepFields ?? [];
  const hasStep = reference?.hasStep ?? false;
  const handoffRow = editedHandoff ?? {
    title: reference?.handoff?.title ?? "",
    phase: String(reference?.handoff?.phase ?? 1),
    answer: reference?.handoff?.answer ?? "",
  };
  const updateHandoff = (patch: Partial<HandoffRow>) =>
    setEditedHandoff({ ...handoffRow, ...patch });
  const stepValues = reference?.stepValues ?? {};
  const recordedRows = stepFields.flatMap((field, index) =>
    readStepOutput(field, stepValues) === undefined
      ? []
      : [{ ...newOutput(-1 - index, "step"), fieldId: field.id, stepValues }],
  );
  const newOutputSource = isRecordedOnly || stepFields.length > 0 ? "step" : "answer";
  const rows =
    editedRows ??
    (recordedRows.length > 0 || expectsEnding
      ? recordedRows
      : [newOutput(0, isRecordedOnly ? "step" : "answer")]);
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
  const outcomes = outcomeRows.map(expectedOutcome);
  const phase = Number(handoffRow.phase);
  const handoff =
    handoffRow.answer.trim() === ""
      ? null
      : handoffRow.title.trim() === "" || !Number.isInteger(phase) || phase < 1
        ? undefined
        : { title: handoffRow.title.trim(), phase, answer: handoffRow.answer.trim() };
  const inputsReady =
    origin === "adHoc"
      ? input.trim() !== "" || files.length > 0 || keptFiles.length > 0
      : draft?.isRecorded === true || (selectedRun !== null && savedInput.data !== null);
  const ready =
    !busy &&
    inputsReady &&
    title.trim() !== "" &&
    (draft !== undefined || description.trim() !== "") &&
    (outputs.length + outcomes.length > 0 || expectsEnding) &&
    handoff !== undefined &&
    outcomes.every((outcome) => outcome !== undefined) &&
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
    const validOutcomes = outcomes.flatMap((outcome) => (outcome === undefined ? [] : [outcome]));
    setBusy(true);
    setError(null);
    try {
      const capturedPages = pagesFile === null ? undefined : await uploadCaseFile(pagesFile);
      const common = {
        taskId,
        title: title.trim(),
        outcomes: validOutcomes,
        wholeCollectionIds,
      };
      if (editedCase !== undefined) {
        await api("benchmarks.updateCase", {
          ...common,
          caseId: editedCase.id,
          revision: editedCase.draft.revision,
          resultDescription: description.trim() || null,
          outputs: valid,
          handoff: handoff ?? null,
          ...(capturedPages !== undefined
            ? { capturedPages }
            : draft?.capturedPages != null && !shouldKeepPages
              ? { capturedPages: null }
              : {}),
          ...(canBindRun && origin === "history" && selectedRun !== null
            ? { recordedRun: selectedRun }
            : {}),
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
          outputs: valid,
          ...(handoff == null ? {} : { handoff }),
          ...(capturedPages === undefined ? {} : { capturedPages }),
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
          {(draft === undefined || canBindRun) && !isRecordedOnly && (
            <Field label={t("Case source")}>
              <Select
                items={[
                  { value: "adHoc", label: t("Ad-hoc case") },
                  { value: "history", label: t("Recorded run") },
                ]}
                value={origin}
                onValueChange={(value) => {
                  if (value === null || value === origin) return;
                  setOrigin(value);
                  setEditedRows(null);
                  setEditedHandoff(null);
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
              {draft?.flowEnding !== undefined && (
                <p className="text-sm text-muted-foreground">
                  {t(
                    "Documents alone give the case no step, so add the outputs to check. A recorded run on the step also checks that it ends as the path does.",
                  )}
                </p>
              )}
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
              {(draft === undefined || canBindRun) && (
                <Field label={t("Choose a run")}>
                  <Select
                    items={historyOptions}
                    value={selectedRun}
                    onValueChange={(value) => {
                      if (value === selectedRun) return;
                      setSelectedRun(value);
                      setEditedRows(null);
                      setEditedHandoff(null);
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
                  {/* A path's case has no recorded input until a run is chosen. */}
                  {(!canBindRun || savedInput.data !== null) && (
                    <details key={selectedRun}>
                      <summary className="cursor-pointer font-medium">
                        {t("Recorded input")}
                      </summary>
                      <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3">
                        {reference.input}
                      </pre>
                      {reference.files.length > 0 && (
                        <p className="mt-2">{reference.files.join(", ")}</p>
                      )}
                    </details>
                  )}
                  {expectsEnding && (
                    <p>
                      {t(
                        draft?.flowEnding?._tag === "stop"
                          ? "Saving also checks that the step is blocked with a comment, as its path stops."
                          : "Saving also checks that the step completes, as its path ends.",
                      )}
                    </p>
                  )}
                  {(draft === undefined || canBindRun) && hasStep && (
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
          <Field
            label={t("Collections copied whole")}
            description={t(
              "The agent can search every record of these collections. Of other collections, a recorded run's case holds only the records its ticket links.",
            )}
          >
            <div className="flex flex-col gap-1">
              {(allCollections.data ?? []).map(({ id, title: name }) => (
                <label
                  key={id}
                  className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-muted"
                >
                  <Checkbox
                    checked={wholeCollectionIds.includes(id)}
                    onCheckedChange={(isChecked) =>
                      setWholeCollectionIds((current) =>
                        isChecked ? [...current, id] : current.filter((each) => each !== id),
                      )
                    }
                  />
                  {name}
                </label>
              ))}
            </div>
          </Field>
          <Field
            label={t("Captured pages")}
            description={t(
              "A HAR file of the web pages the agent can browse. Its browser serves only these pages, so online research finds the same each time.",
            )}
          >
            {draft?.capturedPages != null && shouldKeepPages && pagesFile === null && (
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="min-w-0 wrap-anywhere">{draft.capturedPages}</span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("Remove captured pages")}
                  onClick={() => setShouldKeepPages(false)}
                >
                  <Trash2Icon aria-hidden />
                </Button>
              </div>
            )}
            <Input
              type="file"
              accept=".har,application/json"
              onChange={(event) => setPagesFile(event.target.files?.[0] ?? null)}
            />
          </Field>
          {!isRecordedOnly && (
            <>
              <Field
                label={t("Previous phase answer")}
                description={t(
                  "Appended to the input as an automation hands it to its next phase. Leave it empty for a first phase.",
                )}
              >
                <Textarea
                  value={handoffRow.answer}
                  onChange={(event) => updateHandoff({ answer: event.target.value })}
                />
              </Field>
              {handoffRow.answer.trim() !== "" && (
                <div className="grid gap-3 sm:grid-cols-[minmax(0,3fr)_minmax(0,1fr)]">
                  <Field label={t("Automation title")}>
                    <Input
                      required
                      maxLength={200}
                      value={handoffRow.title}
                      onChange={(event) => updateHandoff({ title: event.target.value })}
                    />
                  </Field>
                  <Field label={t("Answering phase")}>
                    <Input
                      required
                      type="number"
                      min={1}
                      step={1}
                      value={handoffRow.phase}
                      onChange={(event) => updateHandoff({ phase: event.target.value })}
                    />
                  </Field>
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
                canCheckResponse={!isRecordedOnly}
                stepFields={stepFields}
                stepValues={stepValues}
                collections={reference?.collections ?? []}
                recordEdits={recordEdits}
                onEditRecord={setEditingRecord}
                onChange={(patch) => updateRow(row.id, patch)}
                onRemove={() => setEditedRows(rows.filter(({ id }) => id !== row.id))}
              />
            ))}
            <Button
              size="sm"
              variant="outline"
              className="self-start"
              onClick={() => {
                const id = rowId.current++;
                setEditedRows([...rows, newOutput(id, newOutputSource)]);
              }}
            >
              <PlusIcon aria-hidden />
              {t("Add output field")}
            </Button>
          </div>
          <div className="flex flex-col gap-3">
            <h3 className="text-sm font-medium">{t("Expected outcome")}</h3>
            {outcomeRows.map((row) => (
              <OutcomeEditor
                key={row.id}
                row={row}
                hasStep={hasStep}
                onChange={(patch) =>
                  setOutcomeRows((current) =>
                    current.map((each) => (each.id === row.id ? { ...each, ...patch } : each)),
                  )
                }
                onRemove={() =>
                  setOutcomeRows((current) => current.filter(({ id }) => id !== row.id))
                }
              />
            ))}
            <Button
              size="sm"
              variant="outline"
              className="self-start"
              onClick={() =>
                setOutcomeRows((current) => [
                  ...current,
                  newOutcome(rowId.current++, hasStep ? "stepStatus" : "toolNotUsed"),
                ])
              }
            >
              <PlusIcon aria-hidden />
              {t("Add expected outcome")}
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
  canCheckResponse,
  stepFields,
  stepValues,
  collections,
  recordEdits,
  onEditRecord,
  onChange,
  onRemove,
}: {
  readonly row: OutputRow;
  readonly canCheckResponse: boolean;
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
      {stepFields.length > 0 && canCheckResponse && (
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

function OutcomeEditor({
  row,
  hasStep,
  onChange,
  onRemove,
}: {
  readonly row: OutcomeRow;
  readonly hasStep: boolean;
  readonly onChange: (patch: Partial<OutcomeRow>) => void;
  readonly onRemove: () => void;
}) {
  const t = useTranslation();
  const kinds = (
    [
      { value: "stepStatus", label: t("Step status") },
      { value: "stepComments", label: t("Step comment") },
      { value: "toolNotUsed", label: t("Tool not called") },
    ] satisfies ReadonlyArray<{ value: EditableOutcomeKind; label: string }>
  ).filter(({ value }) => hasStep || value === "toolNotUsed");
  if (row.saved !== undefined)
    return (
      <div className="grid gap-3 rounded-lg border p-3">
        <Field label={t("Outcome")}>
          <code className="text-xs break-all">{JSON.stringify(row.saved)}</code>
        </Field>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("Remove expected outcome")}
          onClick={onRemove}
          className="justify-self-start"
        >
          <Trash2Icon aria-hidden />
        </Button>
      </div>
    );
  const statuses = (["working", "blocked", "completed", "left"] as const).map((value) => ({
    value,
    label: t(STEP_STATE_LABELS[value]),
  }));
  return (
    <div className="grid gap-3 rounded-lg border p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
      <Field label={t("Outcome")}>
        <Select<EditableOutcomeKind>
          items={kinds}
          value={row.kind as EditableOutcomeKind}
          onValueChange={(kind) => {
            if (kind !== null) onChange({ kind });
          }}
        >
          <SelectTrigger size="sm" className="min-w-0">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {kinds.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </Field>
      {row.kind === "stepStatus" && (
        <Field label={t("Expected value")}>
          <Select<OutcomeRow["status"]>
            items={statuses}
            value={row.status}
            onValueChange={(status) => {
              if (status !== null) onChange({ status });
            }}
          >
            <SelectTrigger size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {statuses.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
      )}
      {row.kind === "stepComments" && (
        <Field label={t("Comment contains (optional)")}>
          <Input
            size="sm"
            maxLength={150}
            value={row.text}
            onChange={(event) => onChange({ text: event.target.value })}
          />
        </Field>
      )}
      {row.kind === "toolNotUsed" && (
        <>
          <Field
            label={t("Tool name")}
            description={t(
              "The Web browser runs through the shell: enter shell, then browser-open.",
            )}
          >
            <Input
              size="sm"
              required
              maxLength={100}
              value={row.name}
              onChange={(event) => onChange({ name: event.target.value })}
            />
          </Field>
          <Field label={t("Call input contains (optional)")} className="sm:col-start-2">
            <Input
              size="sm"
              maxLength={100}
              value={row.text}
              onChange={(event) => onChange({ text: event.target.value })}
            />
          </Field>
        </>
      )}
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t("Remove expected outcome")}
        onClick={onRemove}
        className="col-span-full justify-self-start"
      >
        <Trash2Icon aria-hidden />
      </Button>
    </div>
  );
}
