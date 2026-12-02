import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "~/i18n/locale";

import { BenchmarkCaseEditor } from "../components/settings/BenchmarkCaseEditor";
import {
  BenchmarkEditor,
  BenchmarkPage,
  benchmarkInventory,
  benchmarksPath,
} from "../components/settings/BenchmarkEditor";
import { RunBenchmarkForm } from "../components/settings/BenchmarkRunForm";
import { BenchmarksSettings } from "../components/settings/BenchmarksSettings";
import { ErrorText } from "../components/ui/error-text";
import { useApiQuery } from "../state/rpc";

export const Route = createFileRoute("/settings/automations/benchmarks")({
  validateSearch: (search: Record<string, unknown>) => {
    const { view, taskId, runId } = search;
    return {
      ...(view === "new" || view === "edit" || view === "case" || view === "run" ? { view } : {}),
      ...(typeof taskId === "string" ? { taskId } : {}),
      ...(typeof runId === "string" ? { runId } : {}),
    };
  },
  component: BenchmarksRoute,
});

function BenchmarksRoute() {
  const { view, taskId, runId } = Route.useSearch();
  if (view === "new") return <BenchmarkEditor />;
  if (view === "edit" && taskId !== undefined) return <BenchmarkEditor taskId={taskId} />;
  if (view === "case" && taskId !== undefined) return <BenchmarkCaseEditor taskId={taskId} />;
  if (view === "run") return <RunBenchmarkPage taskId={taskId} />;
  return <BenchmarksSettings taskId={taskId ?? null} runId={runId ?? null} />;
}

function RunBenchmarkPage({ taskId }: { readonly taskId: string | undefined }) {
  const t = useTranslation();
  const navigate = Route.useNavigate();
  const inventory = useApiQuery(benchmarkInventory);
  const tasks = inventory.data?.tasks.filter(
    (task) => task.samples.length > 0 || task.cases.some(({ isReady }) => isReady),
  );
  const target = inventory.data?.tasks.find(({ id }) => id === taskId);
  const agentId = inventory.data?.automations.find(
    ({ id }) => id === target?.automationId,
  )?.agentId;
  return (
    <BenchmarkPage title={t("Run benchmark")} taskId={taskId}>
      {inventory.error ? (
        <ErrorText text={inventory.error} />
      ) : tasks === undefined ? (
        <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : tasks.length === 0 || (taskId !== undefined && !tasks.some(({ id }) => id === taskId)) ? (
        <p className="text-sm text-muted-foreground">{t("Choose at least one ready case.")}</p>
      ) : (
        <RunBenchmarkForm
          tasks={tasks}
          initialTaskId={taskId ?? null}
          initialAgentId={agentId}
          onStarted={(runId, taskId) =>
            void navigate({ to: benchmarksPath, search: { taskId, runId } })
          }
        />
      )}
    </BenchmarkPage>
  );
}
