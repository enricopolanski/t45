import type { BenchmarkAutomation } from "@t45/contracts/models/Benchmark";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { api, type ApiSuccess } from "../../rpc/api";
import { apiQuery, apiWatch, useApiQuery } from "../../state/rpc";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { BackLink } from "../work/WorkFrame";
import { PageContent } from "../PageContent";

export const benchmarkInventory = apiQuery("benchmarks.inventory")(undefined);
export const benchmarkRuns = apiWatch("benchmarks.watchRuns", { idleTtlMs: 30_000 })(undefined);
export const benchmarksPath = "/settings/automations/benchmarks";

/** An automation's phases in order, each with its agent. */
export function AutomationPhases({ phases }: { readonly phases: BenchmarkAutomation["phases"] }) {
  const t = useTranslation();
  if (phases.length === 0) return null;
  return (
    <ol className="flex flex-col gap-0.5 text-xs font-normal text-muted-foreground">
      {/* oxlint-disable react/no-array-index-key -- A phase is its position. */}
      {phases.map(({ title, agentName }, index) => (
        <li key={index} className="wrap-anywhere">
          {[t("Phase {0}", index + 1), title, agentName].filter(Boolean).join(" · ")}
        </li>
      ))}
      {/* oxlint-enable react/no-array-index-key */}
    </ol>
  );
}

export function BenchmarkPage({
  title,
  taskId,
  children,
}: {
  readonly title: string;
  readonly taskId?: string | undefined;
  readonly children: ReactNode;
}) {
  const t = useTranslation();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <PageContent width="column">
        <BackLink to={benchmarksPath} search={taskId === undefined ? {} : { taskId }}>
          {t("Benchmarks")}
        </BackLink>
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {children}
      </PageContent>
    </div>
  );
}

export function BenchmarkEditor({ taskId }: { readonly taskId?: string }) {
  const t = useTranslation();
  const inventory = useApiQuery(benchmarkInventory);
  const title = taskId === undefined ? t("New benchmark") : t("Edit benchmark");
  const task = inventory.data?.tasks.find(({ id }) => id === taskId);
  return (
    <BenchmarkPage title={title} taskId={taskId}>
      {inventory.error ? (
        <ErrorText text={inventory.error} />
      ) : inventory.data === null ? (
        <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : taskId !== undefined && task === undefined ? (
        <p className="text-sm text-muted-foreground">{t("Benchmark unavailable.")}</p>
      ) : (
        <BenchmarkForm
          key={taskId}
          task={task}
          agents={inventory.data.agents}
          automations={inventory.data.automations}
          onSaved={inventory.refresh}
        />
      )}
    </BenchmarkPage>
  );
}

type Inventory = ApiSuccess<"benchmarks.inventory">;

function BenchmarkForm({
  task,
  agents,
  automations,
  onSaved,
}: {
  readonly task: Inventory["tasks"][number] | undefined;
  readonly agents: Inventory["agents"];
  readonly automations: Inventory["automations"];
  readonly onSaved: () => void;
}) {
  const t = useTranslation();
  const navigate = useNavigate();
  const [targetValue, setTargetValue] = useState(
    task?.automationId != null
      ? `automation:${task.automationId}`
      : task?.agentId != null
        ? `agent:${task.agentId}`
        : null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const options = [
    ...agents.map(({ id, name }) => ({ value: `agent:${id}`, label: name })),
    ...automations.map(({ id, title }) => ({
      value: `automation:${id}`,
      label: `${title} · ${t("Automation")}`,
    })),
  ];
  const agent = agents.find(({ id }) => `agent:${id}` === targetValue);
  const automation = automations.find(({ id }) => `automation:${id}` === targetValue);
  const target =
    automation !== undefined
      ? { automationId: automation.id }
      : agent !== undefined
        ? { agentId: agent.id }
        : null;
  const canSave = !busy && target !== null;
  const save = async () => {
    if (!canSave || target === null) return;
    setBusy(true);
    setError(null);
    try {
      const taskId = task === undefined ? await api("benchmarks.create", target) : task.id;
      if (task !== undefined) await api("benchmarks.update", { taskId, ...target });
      onSaved();
      void navigate({ to: benchmarksPath, search: { taskId } });
    } catch (failure) {
      setError(describeFailure(failure));
      setBusy(false);
    }
  };

  return (
    <form
      className="rounded-xl border border-border bg-card p-5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Fieldset disabled={busy}>
        <Field label={t("Target agent or automation")}>
          <Select
            items={options}
            value={targetValue}
            onValueChange={setTargetValue}
            disabled={options.length === 0}
          >
            <SelectTrigger>
              <SelectValue placeholder={t("Choose an agent or automation")} />
            </SelectTrigger>
            <SelectPopup>
              {options.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {automation !== undefined && <AutomationPhases phases={automation.phases} />}
          <p className="text-xs text-muted-foreground">
            {t(
              "A benchmark compares like with like: an agent's compares agents on its cases, an automation's compares automations on its cases' step. Chained and parallel automations can't be benchmarked yet: an attempt starts one automation.",
            )}
          </p>
          {options.length === 0 && (
            <Link to="/settings/agents" className="w-fit text-sm text-primary hover:underline">
              {t("Create an agent first")}
            </Link>
          )}
        </Field>
        {error !== null && <ErrorText text={error} />}
        <div>
          <Button type="submit" disabled={!canSave}>
            {task === undefined ? t("Create benchmark") : t("Save")}
          </Button>
        </div>
      </Fieldset>
    </form>
  );
}
