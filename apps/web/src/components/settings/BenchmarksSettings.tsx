import { useTranslation } from "~/i18n/locale";
import {
  type BenchmarkRun,
  type CheckKind,
  getCandidates,
  getColumnAttempts,
  getColumns,
  summarize,
} from "@t45/contracts/models/Benchmark";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  CalendarIcon,
  ChevronRightIcon,
  FlaskConicalIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { Fragment, useState } from "react";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { useApiQuery } from "../../state/rpc";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  AlertDialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ErrorText } from "../ui/error-text";
import { AutomationNavButton, AutomationSettingsLayout } from "./AutomationSettingsLayout";
import { benchmarkInventory, benchmarkRuns, benchmarksPath } from "./BenchmarkEditor";
import type { Selection } from "./BenchmarkGrid";
import { BenchmarkResults, BenchmarkStatus } from "./BenchmarkResults";
import { BenchmarkStepRollup, getShape, groupByStep, SHAPE_LABELS } from "./BenchmarkSteps";

// Their labels already say what they expect, such as "Step blocked".
const OUTCOME_KINDS = new Set<CheckKind>([
  "stepStatus",
  "stepComments",
  "toolNotUsed",
  "recordCount",
  "answerValue",
]);

export function BenchmarksSettings({
  taskId,
  runId,
  selection,
}: {
  readonly taskId: string | null;
  readonly runId: string | null;
  readonly selection: Selection | null;
}) {
  const t = useTranslation();
  const navigate = useNavigate();
  const inventory = useApiQuery(benchmarkInventory);
  const runs = useApiQuery(benchmarkRuns);
  const tasks = inventory.data?.tasks ?? [];
  const task = tasks.find(({ id }) => id === taskId);
  const target =
    inventory.data?.agents.find(({ id }) => id === task?.agentId) ??
    inventory.data?.automations.find(({ id }) => id === task?.automationId);
  const runnableTasks = tasks.filter(
    (candidate) => candidate.samples.length > 0 || candidate.cases.some(({ isReady }) => isReady),
  );
  const canRun = runnableTasks.some((candidate) => taskId === null || candidate.id === taskId);
  const run = runs.data?.find(({ id }) => id === runId);
  const runTask = tasks.find(({ id }) => id === run?.taskId);
  const visibleRuns = runs.data?.filter((row) => taskId === null || row.taskId === taskId) ?? [];
  const isEmpty = runs.data !== null && runId === null && visibleRuns.length === 0;
  const title = task?.title ?? t("All benchmarks");
  const showTask = (id: string | null) =>
    void navigate({ to: benchmarksPath, search: id === null ? {} : { taskId: id } });
  return (
    <AutomationSettingsLayout
      label={t("Benchmarks")}
      navigation={
        <>
          <AutomationNavButton isCurrent={taskId === null} onSelect={() => showTask(null)}>
            <FlaskConicalIcon aria-hidden className="size-4 shrink-0" />
            {t("All benchmarks")}
          </AutomationNavButton>
          {groupByStep(tasks).map(({ step, tasks }) => (
            <Fragment key={step === undefined ? "" : `${step.workflowId} ${step.stepId}`}>
              <h2 className="mt-3 px-2 text-xs leading-6 font-medium text-muted-foreground">
                {step === undefined ? (
                  t("Other benchmarks")
                ) : (
                  <>
                    <span className="text-foreground">{step.stepName}</span> · {step.workflowName}
                  </>
                )}
              </h2>
              {tasks.map((task) => (
                <AutomationNavButton
                  key={task.id}
                  isCurrent={task.id === taskId}
                  onSelect={() => showTask(task.id)}
                >
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-info/8 text-info-foreground">
                    <FlaskConicalIcon aria-hidden className="size-3" />
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className="wrap-anywhere">{task.title}</span>
                    <span className="text-xs text-muted-foreground">
                      {t(SHAPE_LABELS[getShape(task)])}
                    </span>
                  </span>
                </AutomationNavButton>
              ))}
            </Fragment>
          ))}
        </>
      }
    >
      {inventory.error && <ErrorText text={inventory.error} className="mb-4" />}
      {run !== undefined ? (
        <BenchmarkResults
          key={run.id}
          run={run}
          caseTitles={
            new Map(
              [...(runTask?.cases ?? []), ...(runTask?.samples ?? [])].map(({ id, title }) => [
                id,
                title,
              ]),
            )
          }
          selection={selection}
          onSelect={(chosen) =>
            void navigate({
              to: benchmarksPath,
              search: {
                taskId: run.taskId,
                runId: run.id,
                ...(chosen === null
                  ? {}
                  : { case: chosen.caseId, variant: chosen.candidateId, model: chosen.model }),
              },
              replace: true,
            })
          }
          onBack={() => showTask(run.taskId)}
          onPinned={inventory.refresh}
          onRetried={(id) =>
            void navigate({ to: benchmarksPath, search: { taskId: run.taskId, runId: id } })
          }
        />
      ) : (
        <>
          <header className="mb-4 flex flex-wrap items-start gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h2 className="text-2xl font-semibold tracking-tight">{title}</h2>
              {task && (
                <p className="text-sm text-muted-foreground">
                  {[
                    t(SHAPE_LABELS[getShape(task)]),
                    ...(task.step === undefined ? [] : [task.step.stepName]),
                    task.cases.length === 0
                      ? `${t("Benchmark cases")} · ${t("None")}`
                      : t(
                          "{0} of {1} ready",
                          task.cases.filter(({ isReady }) => isReady).length,
                          task.cases.length,
                        ),
                  ].join(" · ")}
                </p>
              )}
              {task?.pinnedGrader && (
                <p className="text-sm text-muted-foreground">
                  {t("Grader: {0} · {1}", task.pinnedGrader.name, task.pinnedGrader.model)}
                </p>
              )}
            </div>
            {task && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  render={<Link to={benchmarksPath} search={{ view: "edit", taskId: task.id }} />}
                >
                  <PencilIcon aria-hidden />
                  {t("Edit benchmark")}
                </Button>
                <DeleteBenchmarkButton
                  key={task.id}
                  taskId={task.id}
                  title={task.title}
                  onDeleted={() => {
                    inventory.refresh();
                    showTask(null);
                  }}
                />
              </>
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
          {!task && runs.data !== null && <BenchmarkStepRollup tasks={tasks} runs={runs.data} />}
          {runs.error ? (
            <ErrorText text={runs.error} />
          ) : runs.data === null || runId !== null ? (
            <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
          ) : inventory.data === null && isEmpty ? (
            !inventory.error && <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
          ) : isEmpty ? (
            <p className="text-sm text-muted-foreground">
              {t(tasks.length === 0 ? "No benchmarks yet." : "No benchmark runs yet.")}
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
                    hasTitle={task === undefined}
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
          {task && (
            <section
              aria-label={t("Benchmark cases")}
              className="mt-6 overflow-hidden rounded-xl border bg-card"
            >
              <h3 className="bg-muted/40 px-4 py-2.5 text-xs font-medium text-muted-foreground">
                {t("Benchmark cases")}
              </h3>
              {target === undefined && task.cases.length === 0 ? (
                <p className="border-t px-4 py-3 text-sm text-muted-foreground">
                  {t("Choose an available agent in benchmark settings.")}
                </p>
              ) : task.cases.length === 0 ? (
                <p className="border-t px-4 py-3 text-sm text-muted-foreground">
                  {t("Add a case to run this benchmark.")}
                </p>
              ) : (
                task.cases.map((example) => (
                  <div key={example.id} className="border-t px-4 py-3 text-sm">
                    <details>
                      <summary className="cursor-pointer font-medium">
                        {example.title}
                        {example.isAwaitingInputs && (
                          <Badge variant="warning" className="ms-2 align-middle">
                            {t("Inputs needed")}
                          </Badge>
                        )}
                        {example.handoffPhase !== null && (
                          <span className="ms-2 text-xs font-normal text-muted-foreground">
                            {t(
                              "Phase {0} · after phase {1}",
                              example.handoffPhase + 1,
                              example.handoffPhase,
                            )}
                          </span>
                        )}
                      </summary>
                      <div className="mt-3 space-y-3">
                        {example.resultDescription && (
                          <p className="whitespace-pre-wrap">{example.resultDescription}</p>
                        )}
                        {example.checks.length > 0 && (
                          <dl className="space-y-2">
                            {example.checks.map(({ id, kind, label, expected }) => (
                              <div key={id} className="grid gap-1 sm:grid-cols-2">
                                <dt className="text-muted-foreground">{label}</dt>
                                {!OUTCOME_KINDS.has(kind) && (
                                  <dd className="min-w-0 wrap-anywhere font-mono">
                                    {JSON.stringify(expected)}
                                  </dd>
                                )}
                              </div>
                            ))}
                          </dl>
                        )}
                        <Button
                          size="xs"
                          variant="outline"
                          render={
                            <Link
                              to={benchmarksPath}
                              search={{ view: "case", taskId: task.id, caseId: example.id }}
                            />
                          }
                        >
                          <PencilIcon aria-hidden />
                          {t("Edit case")}
                        </Button>
                      </div>
                    </details>
                  </div>
                ))
              )}
            </section>
          )}
        </>
      )}
    </AutomationSettingsLayout>
  );
}

function DeleteBenchmarkButton({
  taskId,
  title,
  onDeleted,
}: {
  readonly taskId: string;
  readonly title: string;
  readonly onDeleted: () => void;
}) {
  const t = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api("benchmarks.delete", { taskId });
      onDeleted();
    } catch (failure) {
      setError(describeFailure(failure));
      setBusy(false);
    }
  };
  return (
    <>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t("Delete benchmark")}
        title={t("Delete benchmark")}
        onClick={() => {
          setError(null);
          setConfirming(true);
        }}
      >
        <Trash2Icon aria-hidden />
      </Button>
      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!busy) setConfirming(open);
        }}
      >
        <DialogPopup closeButton={false}>
          <DialogHeader>
            <DialogTitle>{t('Delete benchmark "{0}"?', title)}</DialogTitle>
            <DialogDescription>
              {t("This deletes the benchmark, its cases, and its comparison results.")}
            </DialogDescription>
          </DialogHeader>
          {error !== null && (
            <DialogPanel>
              <ErrorText text={error} />
            </DialogPanel>
          )}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={busy} />}>
              {t("Cancel")}
            </DialogClose>
            <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
              {t("Delete")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </AlertDialog>
    </>
  );
}

/** A run, by its benchmark's title when runs of several benchmarks are listed, else by its date. */
function BenchmarkRunRow({
  run,
  hasTitle,
  onSelect,
}: {
  readonly run: BenchmarkRun;
  readonly hasTitle: boolean;
  readonly onSelect: () => void;
}) {
  const t = useTranslation();
  const columns = getColumns(run);
  const planned = run.caseCount * columns.length;
  // The best variant and model shows what the run reached.
  const bestPassed = Math.max(
    0,
    ...columns.map((column) => summarize(getColumnAttempts(run, column)).passed),
  );
  const variants = getCandidates(run).length;
  return (
    <li className="border-t">
      <button
        type="button"
        className="flex w-full cursor-pointer flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-start text-sm hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        onClick={onSelect}
      >
        <span className="flex min-w-0 grow basis-60 flex-col gap-1">
          <span className="flex min-w-0 flex-wrap items-center gap-2 font-semibold">
            <span className="min-w-0 wrap-anywhere">
              {hasTitle ? run.taskTitle : formatDayAwareTimestamp(run.startedAt)}
            </span>
            <BenchmarkStatus run={run} />
          </span>
          <span className="text-xs text-muted-foreground">
            {[
              t("{0}/{1} cases passed", bestPassed, run.caseCount),
              ...(run.mode === "graders" ? [t("Graders")] : []),
              `${variants === 1 ? t("1 variant") : t("{0} variants", variants)} × ${
                run.models.length === 1 ? t("1 model") : t("{0} models", run.models.length)
              }`,
              // Unfinished, its cases passed so far would read as a verdict.
              ...(run.status !== "completed"
                ? [t("{0} of {1} attempts recorded", run.attempts.length, planned)]
                : []),
            ].join(" · ")}
          </span>
        </span>
        {hasTitle && (
          <span className="flex flex-none items-center gap-2 text-xs text-muted-foreground">
            <CalendarIcon aria-hidden className="size-3" />
            {formatDayAwareTimestamp(run.startedAt)}
          </span>
        )}
        <ChevronRightIcon
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
        />
      </button>
    </li>
  );
}
