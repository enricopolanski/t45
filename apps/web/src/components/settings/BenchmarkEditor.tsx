import { Link, useNavigate } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { api, type ApiSuccess } from "../../rpc/api";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { BackLink } from "../work/WorkFrame";
import { PageContent } from "../PageContent";

export const benchmarkInventory = apiQuery("benchmarks.inventory")(undefined);
export const benchmarksPath = "/settings/automations/benchmarks";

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
  onSaved,
}: {
  readonly task: Inventory["tasks"][number] | undefined;
  readonly agents: Inventory["agents"];
  readonly onSaved: () => void;
}) {
  const t = useTranslation();
  const navigate = useNavigate();
  const [agentId, setAgentId] = useState(task?.agentId ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const options = agents.map(({ id, name }) => ({ value: id, label: name }));
  const hasAvailableTarget = agents.some(({ id }) => id === agentId);
  const canSave = !busy && hasAvailableTarget;
  const save = async () => {
    if (!canSave || agentId === null) return;
    setBusy(true);
    setError(null);
    try {
      const taskId = task === undefined ? await api("benchmarks.create", { agentId }) : task.id;
      if (task !== undefined) await api("benchmarks.update", { taskId, agentId });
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
        <Field label={t("Target agent")}>
          <Select
            items={options}
            value={agentId}
            onValueChange={setAgentId}
            disabled={options.length === 0}
          >
            <SelectTrigger>
              <SelectValue placeholder={t("Choose an agent")} />
            </SelectTrigger>
            <SelectPopup>
              {options.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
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
