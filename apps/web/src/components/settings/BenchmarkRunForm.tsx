import { useTranslation } from "~/i18n/locale";
import { canUse } from "@t45/contracts/models/Agent";
import { getComparedKind, type Mode } from "@t45/contracts/models/Benchmark";
import { useState } from "react";

import { describeFailure } from "../../lib/failures";
import { api, type ApiSuccess } from "../../rpc/api";
import { agentsList } from "../../state/agents";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { useSession } from "../../state/session";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { AutomationPhases } from "./BenchmarkEditor";

type Inventory = ApiSuccess<"benchmarks.inventory">;
type Tasks = Inventory["tasks"];
const ALL_CASES = "all";
const modelsQuery = apiQuery("agents.listModels")(undefined);

export function RunBenchmarkForm({
  tasks,
  automations,
  initialTaskId,
  onStarted,
}: {
  readonly tasks: Tasks;
  readonly automations: Inventory["automations"];
  readonly initialTaskId: string | null;
  readonly onStarted: (id: string, taskId: string) => void;
}) {
  const t = useTranslation();
  const agents = useApiQuery(agentsList);
  const models = useApiQuery(modelsQuery);
  const userId = useSession()?.userId;
  const modelsError = models.error ?? models.data?.reason;
  const [taskId, setTaskId] = useState(initialTaskId ?? tasks[0]?.id ?? "");
  const [mode, setMode] = useState<Mode>("candidates");
  const [caseId, setCaseId] = useState(ALL_CASES);
  const [selectedAgents, setSelectedAgents] = useState<Array<string> | null>(null);
  const [selectedAutomations, setSelectedAutomations] = useState<Array<string> | null>(null);
  const [modelIds, setModelIds] = useState<Array<string>>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const task = tasks.find(({ id }) => id === taskId);
  const usesRubric = Boolean(task?.samples.length);
  const needsGrader = usesRubric && mode === "candidates";
  const readyCases = task?.cases.filter(({ isReady }) => isReady) ?? [];
  const caseCount =
    mode === "graders" ? (task?.samples.length ?? 0) : caseId === ALL_CASES ? readyCases.length : 1;
  const agentOptions =
    agents.data
      ?.filter(
        (agent) => userId !== undefined && agent.status === "active" && canUse(agent, userId),
      )
      .map(({ id, name }) => ({ value: id, label: name })) ?? [];
  // An automation's benchmark compares automations, starting with its own.
  const comparesAutomations = task !== undefined && getComparedKind(task, mode) === "automations";
  const automationOptions = automations.map(({ id, title }) => ({ value: id, label: title }));
  const automationIds = comparesAutomations
    ? (selectedAutomations ??
      (automations.some(({ id }) => id === task?.automationId) && task?.automationId != null
        ? [task.automationId]
        : []))
    : [];
  const agentIds = comparesAutomations
    ? []
    : (selectedAgents ??
      (mode === "candidates" &&
      task?.agentId &&
      agentOptions.some(({ value }) => value === task.agentId)
        ? [task.agentId]
        : []));
  const planned = caseCount * (agentIds.length + automationIds.length) * modelIds.length;
  const modelOptions =
    models.data?.models.flatMap(({ slug, name, efforts }) => [
      { value: slug, label: name },
      ...efforts.map((effort) => ({ value: `${slug}#${effort}`, label: `${name} · ${effort}` })),
    ]) ?? [];
  const taskOptions = tasks.map(({ id, title }) => ({ value: id, label: title }));
  const caseOptions = [
    { value: ALL_CASES, label: t("All ready cases"), disabled: readyCases.length === 0 },
    ...(task?.cases ?? []).map(({ id, title, isReady, isAwaitingInputs }) => ({
      value: id,
      label: isReady
        ? title
        : isAwaitingInputs
          ? t("{0} (inputs needed)", title)
          : t("{0} (reference needed)", title),
      disabled: !isReady,
    })),
  ];
  const modeOptions = [
    { value: "candidates", label: t("Candidates") },
    { value: "graders", label: t("Graders") },
  ] as const;

  const canRun = task !== undefined && planned > 0 && (!needsGrader || task.pinnedGrader !== null);
  const start = async () => {
    const [model, ...otherModels] = modelIds;
    if (task === undefined || model === undefined || !canRun || saving) return;
    setSaving(true);
    setError(null);
    try {
      const id = await api("benchmarks.start", {
        taskId: task.id,
        mode,
        caseIds: mode === "graders" || caseId === ALL_CASES ? null : [caseId],
        agentIds,
        automationIds: automations
          .filter(({ id }) => automationIds.includes(id))
          .map(({ id }) => id),
        models: [model, ...otherModels],
      });
      onStarted(id, task.id);
    } catch (failure) {
      setError(describeFailure(failure));
      setSaving(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-5 rounded-xl border border-border bg-card p-5"
      onSubmit={(event) => {
        event.preventDefault();
        void start();
      }}
    >
      <Fieldset disabled={saving}>
        {initialTaskId === null && (
          <Field label={t("Benchmark")}>
            <Select
              items={taskOptions}
              value={taskId}
              onValueChange={(id) => {
                if (id === null) return;
                setTaskId(id);
                setSelectedAgents(null);
                setSelectedAutomations(null);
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
        )}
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
        {comparesAutomations ? (
          <>
            <BenchmarkChoices
              label={t("Automations")}
              options={automationOptions}
              values={automationIds}
              onChange={setSelectedAutomations}
            />
            {automations
              .filter(({ id }) => automationIds.includes(id))
              .map(({ id, title, phases }) => (
                <div key={id} className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">{title}</span>
                  <AutomationPhases phases={phases} />
                </div>
              ))}
          </>
        ) : (
          <BenchmarkChoices
            label={t("Agents")}
            options={agentOptions}
            values={agentIds}
            onChange={setSelectedAgents}
          />
        )}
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
      <div className="flex flex-wrap items-center gap-3">
        <p className="me-auto text-xs text-muted-foreground">
          {needsGrader
            ? t("{0} runs · {1} grading runs", planned, planned)
            : planned === 1
              ? t("1 run")
              : t("{0} runs", planned)}
        </p>
        <Button type="submit" disabled={!canRun || saving}>
          {t("Run benchmark")}
        </Button>
      </div>
    </form>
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
