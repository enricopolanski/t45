import { useTranslation } from "~/i18n/locale";
import type { BenchmarkRun } from "@t45/contracts/models/Benchmark";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  CalendarIcon,
  ChevronRightIcon,
  FlaskConicalIcon,
  HistoryIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
} from "lucide-react";
import { useState } from "react";

import type { ApiSuccess } from "../../rpc/api";
import { apiWatch, useApiQuery } from "../../state/rpc";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { RUN_STATUSES, RunDetail } from "../work/StepPage";
import { AutomationNavButton, AutomationSettingsLayout } from "./AutomationSettingsLayout";
import { benchmarkInventory, benchmarksPath } from "./BenchmarkEditor";
import { BenchmarkResults, BenchmarkStatus } from "./BenchmarkResults";

const runsQuery = apiWatch("benchmarks.watchRuns", { idleTtlMs: 0 })(undefined);
type HistoricalRun = ApiSuccess<"benchmarks.inventory">["historicalRuns"][number];

export function BenchmarksSettings({
  taskId,
  runId,
}: {
  readonly taskId: string | null;
  readonly runId: string | null;
}) {
  const t = useTranslation();
  const navigate = useNavigate();
  const inventory = useApiQuery(benchmarkInventory);
  const runs = useApiQuery(runsQuery);
  const [showHistory, setShowHistory] = useState(false);
  const tasks = inventory.data?.tasks ?? [];
  const task = tasks.find(({ id }) => id === taskId);
  const target = inventory.data?.automations.find(({ id }) => id === task?.automationId);
  const runnableTasks = tasks.filter(
    (candidate) => candidate.samples.length > 0 || candidate.cases.some(({ isReady }) => isReady),
  );
  const canRun = runnableTasks.some((candidate) => taskId === null || candidate.id === taskId);
  const run = runs.data?.find(({ id }) => id === runId);
  const visibleRuns = runs.data?.filter((row) => taskId === null || row.taskId === taskId) ?? [];
  const isEmpty = runs.data !== null && runId === null && visibleRuns.length === 0;
  const title = task?.title ?? t("All benchmarks");
  const showTask = (id: string | null) => {
    setShowHistory(false);
    void navigate({ to: benchmarksPath, search: id === null ? {} : { taskId: id } });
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
          <AutomationNavButton isCurrent={showHistory} onSelect={() => setShowHistory(true)}>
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
          onBack={() => showTask(run.taskId)}
          onPinned={inventory.refresh}
        />
      ) : (
        <>
          <header className="mb-4 flex flex-wrap items-start gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h2 className="text-2xl font-semibold tracking-tight">{title}</h2>
              {target && (
                <p className="text-sm text-muted-foreground">
                  {t("Automation: {0}", target.title)}
                </p>
              )}
              {task?.description && (
                <p className="mt-1 max-w-prose whitespace-pre-wrap text-sm">{task.description}</p>
              )}
              {task && (
                <p className="text-sm text-muted-foreground">
                  {task.cases.length === 0
                    ? `${t("Benchmark cases")} · ${t("None")}`
                    : t(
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
            {task && (
              <Button
                size="sm"
                variant="outline"
                render={<Link to={benchmarksPath} search={{ view: "edit", taskId: task.id }} />}
              >
                <PencilIcon aria-hidden />
                {t("Edit benchmark")}
              </Button>
            )}
            {task && target && (
              <Button
                size="sm"
                variant={canRun ? "outline" : "default"}
                render={<Link to={benchmarksPath} search={{ view: "case", taskId: task.id }} />}
              >
                <PlusIcon aria-hidden />
                {t("Add case")}
              </Button>
            )}
            {canRun && (
              <Button
                size="sm"
                variant={task === undefined ? "outline" : "default"}
                render={
                  <Link
                    to={benchmarksPath}
                    search={{ view: "run", ...(task === undefined ? {} : { taskId: task.id }) }}
                  />
                }
              >
                <PlayIcon aria-hidden />
                {t("Run benchmark")}
              </Button>
            )}
            {!task && (
              <Button size="sm" render={<Link to={benchmarksPath} search={{ view: "new" }} />}>
                <PlusIcon aria-hidden />
                {t("New benchmark")}
              </Button>
            )}
          </header>
          {task && (
            <section
              aria-label={t("Benchmark cases")}
              className="mb-6 overflow-hidden rounded-xl border bg-card"
            >
              <h3 className="bg-muted/40 px-4 py-2.5 text-xs font-medium text-muted-foreground">
                {t("Benchmark cases")}
              </h3>
              {target === undefined && task.cases.length === 0 ? (
                <p className="border-t px-4 py-3 text-sm text-muted-foreground">
                  {t("Choose an available automation in benchmark settings.")}
                </p>
              ) : task.cases.length === 0 ? (
                <p className="border-t px-4 py-3 text-sm text-muted-foreground">
                  {t("Add a case to run this benchmark.")}
                </p>
              ) : (
                task.cases.map((example) => (
                  <details key={example.id} className="border-t px-4 py-3 text-sm">
                    <summary className="cursor-pointer font-medium">{example.title}</summary>
                    <div className="mt-3 space-y-3">
                      {example.resultDescription && (
                        <p className="whitespace-pre-wrap">{example.resultDescription}</p>
                      )}
                      {example.checks.length > 0 && (
                        <dl className="space-y-2">
                          {example.checks.map(({ id, label, expected }) => (
                            <div key={id} className="grid gap-1 sm:grid-cols-2">
                              <dt className="text-muted-foreground">{label}</dt>
                              <dd className="min-w-0 wrap-anywhere font-mono">
                                {JSON.stringify(expected)}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      )}
                    </div>
                  </details>
                ))
              )}
            </section>
          )}
          {runs.error ? (
            <ErrorText text={runs.error} />
          ) : runs.data === null || runId !== null ? (
            <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
          ) : inventory.data === null && isEmpty ? (
            !inventory.error && <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
          ) : isEmpty ? (
            <p className="text-sm text-muted-foreground">
              {t(
                tasks.length === 0
                  ? "No benchmark tasks are configured."
                  : "No benchmark runs yet.",
              )}
            </p>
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
                  <BenchmarkRunRow
                    key={row.id}
                    run={row}
                    onSelect={() =>
                      void navigate({
                        to: benchmarksPath,
                        search: { taskId: row.taskId, runId: row.id },
                      })
                    }
                  />
                ))}
              </ol>
            </section>
          )}
        </>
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
