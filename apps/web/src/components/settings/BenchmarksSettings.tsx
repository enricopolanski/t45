import { useTranslation } from "~/i18n/locale";
import type { BenchmarkRun } from "@t45/contracts/models/Benchmark";
import { Link } from "@tanstack/react-router";
import {
  CalendarIcon,
  ChevronRightIcon,
  FlaskConicalIcon,
  HistoryIcon,
  PlusIcon,
  UploadIcon,
} from "lucide-react";
import { useState } from "react";

import type { ApiSuccess } from "../../rpc/api";
import { apiQuery, apiWatch, useApiQuery } from "../../state/rpc";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { RUN_STATUSES, RunDetail } from "../work/StepPage";
import { AutomationNavButton, AutomationSettingsLayout } from "./AutomationSettingsLayout";
import { ImportBenchmarkDialog, RunBenchmarkDialog } from "./BenchmarkDialogs";
import { BenchmarkResults, BenchmarkStatus } from "./BenchmarkResults";

const inventoryQuery = apiQuery("benchmarks.inventory")(undefined);
const runsQuery = apiWatch("benchmarks.watchRuns", { idleTtlMs: 0 })(undefined);
type HistoricalRun = ApiSuccess<"benchmarks.inventory">["historicalRuns"][number];

export function BenchmarksSettings() {
  const t = useTranslation();
  const inventory = useApiQuery(inventoryQuery);
  const runs = useApiQuery(runsQuery);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"import" | "run" | null>(null);
  const tasks = inventory.data?.tasks ?? [];
  const task = tasks.find(({ id }) => id === taskId);
  const run = runs.data?.find(({ id }) => id === runId);
  const visibleRuns = runs.data?.filter((row) => taskId === null || row.taskId === taskId) ?? [];
  const isEmpty = runs.data !== null && runId === null && visibleRuns.length === 0;
  const title = task?.title ?? t("All benchmarks");
  const showTask = (id: string | null) => {
    setShowHistory(false);
    setRunId(null);
    setTaskId(id);
  };
  return (
    <AutomationSettingsLayout
      label={t("Benchmarks")}
      navigation={
        <>
          <AutomationNavButton
            isCurrent={!showHistory && taskId === null}
            onSelect={() => showTask(null)}
          >
            <FlaskConicalIcon aria-hidden className="size-4 shrink-0" />
            {t("All benchmarks")}
          </AutomationNavButton>
          <AutomationNavButton
            isCurrent={showHistory}
            onSelect={() => {
              setShowHistory(true);
              setRunId(null);
            }}
          >
            <HistoryIcon aria-hidden className="size-4 shrink-0" />
            {t("Historical automation runs")}
          </AutomationNavButton>
          {tasks.length > 0 && (
            <h2 className="mt-3 px-2 text-xs leading-6 font-medium text-muted-foreground">
              {t("Benchmark tasks")}
            </h2>
          )}
          {tasks.map(({ id, title }) => (
            <AutomationNavButton
              key={id}
              isCurrent={!showHistory && id === taskId}
              onSelect={() => showTask(id)}
            >
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-info/8 text-info-foreground">
                <FlaskConicalIcon aria-hidden className="size-3" />
              </span>
              <span className="min-w-0 wrap-anywhere">{title}</span>
            </AutomationNavButton>
          ))}
          <Button size="sm" variant="outline" className="mt-3" onClick={() => setDialog("import")}>
            <UploadIcon aria-hidden />
            {t("Import task")}
          </Button>
        </>
      }
    >
      {inventory.error && <ErrorText text={inventory.error} className="mb-4" />}
      {showHistory ? (
        <HistoricalRuns runs={inventory.data?.historicalRuns} />
      ) : run !== undefined ? (
        <BenchmarkResults
          key={run.id}
          run={run}
          onBack={() => setRunId(null)}
          onPinned={inventory.refresh}
        />
      ) : (
        <>
          <header className="mb-4 flex flex-wrap items-start gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h2 className="text-2xl font-semibold tracking-tight">{title}</h2>
              {task && (
                <p className="text-sm text-muted-foreground">
                  {t(
                    "{0} of {1} ready",
                    task.cases.filter(({ isReady }) => isReady).length,
                    task.cases.length,
                  )}
                </p>
              )}
              {task?.pinnedGrader && (
                <p className="text-sm text-muted-foreground">
                  {t("Grader: {0} · {1}", task.pinnedGrader.name, task.pinnedGrader.model)}
                </p>
              )}
            </div>
            {!isEmpty && (
              <Button
                size="sm"
                variant="outline"
                disabled={tasks.length === 0}
                onClick={() => setDialog("run")}
              >
                <PlusIcon aria-hidden />
                {t("New benchmark")}
              </Button>
            )}
          </header>
          {runs.error ? (
            <ErrorText text={runs.error} />
          ) : runs.data === null || runId !== null ? (
            <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
          ) : isEmpty ? (
            <section className="flex flex-col items-start gap-3 rounded-xl border bg-card p-4">
              <div className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold">{t("No benchmark runs yet.")}</h3>
                <p className="text-sm text-muted-foreground">
                  {t("Choose a task, then pick the agents and model settings to compare.")}
                </p>
              </div>
              <Button size="sm" disabled={tasks.length === 0} onClick={() => setDialog("run")}>
                <PlusIcon aria-hidden />
                {t("New benchmark")}
              </Button>
            </section>
          ) : (
            <section
              aria-label={t("Benchmark comparisons")}
              className="overflow-hidden rounded-xl border bg-card"
            >
              <h3 className="bg-muted/40 px-4 py-2.5 text-xs font-medium text-muted-foreground">
                {t("Benchmark comparisons")}
              </h3>
              <ol>
                {visibleRuns.map((row) => (
                  <BenchmarkRunRow key={row.id} run={row} onSelect={() => setRunId(row.id)} />
                ))}
              </ol>
            </section>
          )}
        </>
      )}
      {dialog === "run" && (
        <RunBenchmarkDialog
          tasks={tasks}
          initialTaskId={taskId}
          onClose={() => setDialog(null)}
          onStarted={(id, selectedTaskId) => {
            showTask(selectedTaskId);
            setRunId(id);
            setDialog(null);
          }}
        />
      )}
      {dialog === "import" && (
        <ImportBenchmarkDialog
          onClose={() => setDialog(null)}
          onImported={(id) => {
            inventory.refresh();
            showTask(id);
            setDialog(null);
          }}
        />
      )}
    </AutomationSettingsLayout>
  );
}

function BenchmarkRunRow({
  run,
  onSelect,
}: {
  readonly run: BenchmarkRun;
  readonly onSelect: () => void;
}) {
  const t = useTranslation();
  return (
    <li className="border-t">
      <button
        type="button"
        className="flex w-full cursor-pointer flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-start text-sm hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        onClick={onSelect}
      >
        <span className="flex min-w-0 grow basis-60 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-2 font-semibold">
            <BenchmarkStatus status={run.status} />
            <span className="min-w-0 wrap-anywhere">{run.taskTitle}</span>
          </span>
          <span className="ps-6 text-xs text-muted-foreground">
            {t(run.mode === "graders" ? "Graders" : "Candidates")} ·{" "}
            {t(
              "{0} of {1} attempts recorded",
              run.attempts.length,
              run.caseCount * run.agents.length * run.models.length,
            )}
          </span>
        </span>
        <span className="flex flex-none items-center gap-2 text-xs text-muted-foreground">
          <CalendarIcon aria-hidden className="size-3" />
          {formatDayAwareTimestamp(run.startedAt)}
        </span>
        <ChevronRightIcon
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
        />
      </button>
    </li>
  );
}

function HistoricalRuns({ runs }: { readonly runs: ReadonlyArray<HistoricalRun> | undefined }) {
  const t = useTranslation();
  return (
    <>
      <h2 className="mb-4 text-2xl font-semibold tracking-tight">
        {t("Historical automation runs")}
      </h2>
      {runs === undefined ? (
        <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : runs.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("No runs yet.")}</p>
      ) : (
        <section aria-label={t("Runs")} className="overflow-hidden rounded-xl border bg-card">
          <h3 className="bg-muted/40 px-4 py-2.5 text-xs font-medium text-muted-foreground">
            {runs.length === 1 ? t("1 run") : t("{0} runs", runs.length)}
          </h3>
          <ol>
            {runs.map(({ chatId, stepId, name, status, caseTitle }) => {
              const { label, Icon, tone } = RUN_STATUSES[status];
              const linkClass = "font-semibold hover:underline";
              return (
                <li
                  key={chatId}
                  className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t px-4 py-3 text-sm"
                >
                  <div className="flex min-w-0 grow basis-60 items-center gap-2">
                    <span role="img" aria-label={t(label)} className="flex size-4 shrink-0">
                      <Icon aria-hidden className={`size-4 ${tone}`} />
                    </span>
                    {stepId === null ? (
                      <Link
                        to="/settings/automations/runs/$chatId"
                        params={{ chatId }}
                        className={linkClass}
                      >
                        {name}
                      </Link>
                    ) : (
                      <Link
                        to="/my-work/$stepId/runs/$chatId"
                        params={{ stepId, chatId }}
                        className={linkClass}
                      >
                        {name}
                      </Link>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    <RunDetail Icon={FlaskConicalIcon}>
                      {caseTitle ?? t("Reference needed")}
                    </RunDetail>
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      )}
    </>
  );
}
