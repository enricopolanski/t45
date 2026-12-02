import { useTranslation } from "~/i18n/locale";
import { canUse } from "@t45/contracts/models/Agent";
import { BenchmarkTask, type Mode } from "@t45/contracts/models/Benchmark";
import * as Schema from "effect/Schema";
import { UploadIcon } from "lucide-react";
import { useId, useState } from "react";

import { describeFailure, errorMessage } from "../../lib/failures";
import { api, type ApiSuccess } from "../../rpc/api";
import { agentsList } from "../../state/agents";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { useSession } from "../../state/session";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

type Tasks = ApiSuccess<"benchmarks.inventory">["tasks"];
const ALL_CASES = "all";
const modelsQuery = apiQuery("agents.listModels")(undefined);
const readTask = Schema.decodeUnknownSync(Schema.fromJsonString(BenchmarkTask));

export function RunBenchmarkDialog({
  tasks,
  initialTaskId,
  onStarted,
  onClose,
}: {
  readonly tasks: Tasks;
  readonly initialTaskId: string | null;
  readonly onStarted: (id: string, taskId: string) => void;
  readonly onClose: () => void;
}) {
  const t = useTranslation();
  const agents = useApiQuery(agentsList);
  const models = useApiQuery(modelsQuery);
  const userId = useSession()?.userId;
  const modelsError = models.error ?? models.data?.reason;
  const formId = useId();
  const [taskId, setTaskId] = useState(initialTaskId ?? tasks[0]?.id ?? "");
  const [mode, setMode] = useState<Mode>("candidates");
  const [caseId, setCaseId] = useState(ALL_CASES);
  const [agentIds, setAgentIds] = useState<Array<string>>([]);
  const [modelIds, setModelIds] = useState<Array<string>>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const task = tasks.find(({ id }) => id === taskId);
  const usesRubric = Boolean(task?.samples.length);
  const needsGrader = usesRubric && mode === "candidates";
  const readyCases = task?.cases.filter(({ isReady }) => isReady) ?? [];
  const caseCount =
    mode === "graders" ? (task?.samples.length ?? 0) : caseId === ALL_CASES ? readyCases.length : 1;
  const planned = caseCount * agentIds.length * modelIds.length;
  const agentOptions =
    agents.data
      ?.filter(
        (agent) => userId !== undefined && agent.status === "active" && canUse(agent, userId),
      )
      .map(({ id, name }) => ({ value: id, label: name })) ?? [];
  const modelOptions =
    models.data?.models.flatMap(({ slug, name, efforts }) => [
      { value: slug, label: name },
      ...efforts.map((effort) => ({ value: `${slug}#${effort}`, label: `${name} · ${effort}` })),
    ]) ?? [];
  const taskOptions = tasks.map(({ id, title }) => ({ value: id, label: title }));
  const caseOptions = [
    { value: ALL_CASES, label: t("All ready cases"), disabled: readyCases.length === 0 },
    ...(task?.cases ?? []).map(({ id, title, isReady }) => ({
      value: id,
      label: isReady ? title : t("{0} (reference needed)", title),
      disabled: !isReady,
    })),
  ];
  const modeOptions = [
    { value: "candidates", label: t("Candidates") },
    { value: "graders", label: t("Graders") },
  ] as const;

  const canRun = task !== undefined && planned > 0 && (!needsGrader || task.pinnedGrader !== null);
  const start = async () => {
    const [agent, ...otherAgents] = agentIds;
    const [model, ...otherModels] = modelIds;
    if (task === undefined || agent === undefined || model === undefined || !canRun || saving)
      return;
    setSaving(true);
    setError(null);
    try {
      const id = await api("benchmarks.start", {
        taskId: task.id,
        mode,
        caseIds: mode === "graders" || caseId === ALL_CASES ? null : [caseId],
        agentIds: [agent, ...otherAgents],
        models: [model, ...otherModels],
      });
      onStarted(id, task.id);
    } catch (failure) {
      setError(describeFailure(failure));
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("Run benchmark")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void start();
            }}
          >
            <Fieldset disabled={saving}>
              <Field label={t("Benchmark task")}>
                <Select
                  items={taskOptions}
                  value={taskId}
                  onValueChange={(id) => {
                    if (id === null) return;
                    setTaskId(id);
                    setMode("candidates");
                    setCaseId(ALL_CASES);
                  }}
                >
                  <SelectTrigger size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {taskOptions.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
              {usesRubric && (
                <Field label={t("Comparison")}>
                  <Select<Mode>
                    items={modeOptions}
                    value={mode}
                    onValueChange={(value) => {
                      if (value !== null) setMode(value);
                    }}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {modeOptions.map(({ value, label }) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              )}
              {mode === "candidates" && (
                <Field label={t("Benchmark cases")}>
                  <Select
                    items={caseOptions}
                    value={caseId}
                    onValueChange={(id) => {
                      if (id !== null) setCaseId(id);
                    }}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {caseOptions.map(({ value, label, disabled }) => (
                        <SelectItem key={value} value={value} disabled={disabled}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              )}
              <BenchmarkChoices
                label={t("Agents")}
                options={agentOptions}
                values={agentIds}
                onChange={setAgentIds}
              />
              {agents.error && <ErrorText text={agents.error} />}
              <BenchmarkChoices
                label={t("Models and efforts")}
                options={modelOptions}
                values={modelIds}
                onChange={setModelIds}
              />
              {modelsError && <ErrorText text={modelsError} />}
              {needsGrader && (
                <p className="text-sm text-muted-foreground">
                  {task?.pinnedGrader
                    ? t("Grader: {0} · {1}", task.pinnedGrader.name, task.pinnedGrader.model)
                    : t("Benchmark the graders and pin one before scoring candidates.")}
                </p>
              )}
              {error !== null && <ErrorText text={error} />}
            </Fieldset>
          </form>
        </DialogPanel>
        <DialogFooter className="sm:items-center">
          <p className="me-auto text-xs text-muted-foreground">
            {needsGrader
              ? t("{0} runs · {1} grading runs", planned, planned)
              : planned === 1
                ? t("1 run")
                : t("{0} runs", planned)}
          </p>
          <DialogClose render={<Button size="sm" variant="outline" disabled={saving} />}>
            {t("Cancel")}
          </DialogClose>
          <Button size="sm" type="submit" form={formId} disabled={!canRun || saving}>
            {t("Run benchmark")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function BenchmarkChoices({
  label,
  options,
  values,
  onChange,
}: {
  readonly label: string;
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly values: Array<string>;
  readonly onChange: (values: Array<string>) => void;
}) {
  const t = useTranslation();
  return (
    <Field label={label}>
      <Select
        multiple
        items={options}
        value={values}
        onValueChange={onChange}
        disabled={options.length === 0}
      >
        <SelectTrigger size="sm" isWrapped>
          <SelectValue placeholder={t("Choose some")}>
            {(selected: Array<string>) =>
              selected.length === 0
                ? t("Choose some")
                : selected
                    .map(
                      (value) => options.find((option) => option.value === value)?.label ?? value,
                    )
                    .join(", ")
            }
          </SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {options.map(({ value, label }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </Field>
  );
}

export function ImportBenchmarkDialog({
  onClose,
  onImported,
}: {
  readonly onClose: () => void;
  readonly onImported: (taskId: string) => void;
}) {
  const t = useTranslation();
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const formId = useId();
  const save = async () => {
    if (file === null || saving) return;
    setError(null);
    setSaving(true);
    try {
      let task;
      try {
        task = readTask(await file.text());
      } catch (failure) {
        setError(errorMessage(failure, t("Invalid benchmark task.")));
        return;
      }
      await api("benchmarks.saveTask", task);
      onImported(task.id);
    } catch (failure) {
      setError(describeFailure(failure));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("Import a benchmark task")}</DialogTitle>
          <DialogDescription>
            {t("Choose a JSON file with the task and its cases.")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <Fieldset disabled={saving}>
              <Field label={t("Task definition (JSON)")}>
                <Input
                  type="file"
                  accept=".json,application/json"
                  onChange={(event) => {
                    setFile(event.target.files?.[0] ?? null);
                    setError(null);
                  }}
                />
              </Field>
              {error !== null && <ErrorText text={error} />}
            </Fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button size="sm" variant="outline" disabled={saving} />}>
            {t("Cancel")}
          </DialogClose>
          <Button size="sm" type="submit" form={formId} disabled={file === null || saving}>
            <UploadIcon aria-hidden />
            {t("Import task")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
