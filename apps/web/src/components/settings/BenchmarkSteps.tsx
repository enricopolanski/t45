import { useTranslation } from "~/i18n/locale";
import { type BenchmarkRun, getBestSetup, getComparedKind } from "@t45/contracts/models/Benchmark";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";

import type { ApiSuccess } from "../../rpc/api";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { benchmarksPath } from "./BenchmarkEditor";
import { formatCost, formatElapsed } from "./BenchmarkGrid";

type Task = ApiSuccess<"benchmarks.inventory">["tasks"][number];

/** What a benchmark compares: agents at the boundary its cases stand at, or automations on its step. */
export const SHAPE_LABELS = {
  agents: "Agents at one boundary",
  automations: "Automations on the step",
} as const;

export const getShape = (task: Pick<Task, "automationId">) => getComparedKind(task, "candidates");

/**
 * The benchmarks by the step their cases run on, those on no one step last, each step's
 * benchmarks by shape.
 */
export function groupByStep(tasks: ReadonlyArray<Task>) {
  const groups = new Map<string, { step: Task["step"]; tasks: Array<Task> }>();
  for (const task of tasks) {
    const key = task.step === undefined ? "" : `${task.step.workflowId}\n${task.step.stepId}`;
    const group = groups.get(key) ?? { step: task.step, tasks: [] };
    group.tasks.push(task);
    groups.set(key, group);
  }
  return [...groups.values()]
    .toSorted((a, b) => Number(a.step === undefined) - Number(b.step === undefined))
    .map(({ step, tasks }) => ({
      step,
      tasks: tasks.toSorted((a, b) => getShape(a).localeCompare(getShape(b))),
    }));
}

/**
 * Each step's benchmarks with the best setup each found: its cases and checks passed, and what a
 * case took. Benchmarks are never ranked against each other, since their cases differ.
 */
export function BenchmarkStepRollup({
  tasks,
  runs,
}: {
  readonly tasks: ReadonlyArray<Task>;
  readonly runs: ReadonlyArray<BenchmarkRun>;
}) {
  const t = useTranslation();
  return groupByStep(tasks).map(({ step, tasks }) => (
    <section
      key={step === undefined ? "" : `${step.workflowId} ${step.stepId}`}
      aria-label={step?.stepName ?? t("Other benchmarks")}
      className="mb-6 overflow-hidden rounded-xl border bg-card"
    >
      <h3 className="bg-muted/40 px-4 py-2.5 text-xs font-medium text-muted-foreground">
        {step === undefined ? (
          t("Other benchmarks")
        ) : (
          <>
            <span className="text-foreground">{step.stepName}</span> · {step.workflowName}
          </>
        )}
      </h3>
      <ul>
        {tasks.map((task) => (
          <BestSetupRow
            key={task.id}
            task={task}
            runs={runs.filter(({ taskId }) => taskId === task.id)}
          />
        ))}
      </ul>
    </section>
  ));
}

function BestSetupRow({
  task,
  runs,
}: {
  readonly task: Task;
  readonly runs: ReadonlyArray<BenchmarkRun>;
}) {
  const t = useTranslation();
  const best = getBestSetup(runs);
  return (
    <li className="border-t">
      <Link
        to={benchmarksPath}
        search={{ taskId: task.id }}
        className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <span className="flex min-w-0 basis-64 flex-col gap-0.5">
          <span className="text-xs text-muted-foreground">{t(SHAPE_LABELS[getShape(task)])}</span>
          <span className="font-semibold wrap-anywhere">{task.title}</span>
        </span>
        {best === null ? (
          <span className="text-xs text-muted-foreground">{t("Not run yet")}</span>
        ) : (
          <span className="flex min-w-0 grow basis-80 flex-col gap-0.5 text-xs">
            <span className="wrap-anywhere">
              {t("Best: {0} · {1}", best.column.name, best.column.model)}
              <span className="text-muted-foreground">
                {" · "}
                {formatDayAwareTimestamp(best.run.startedAt)}
              </span>
            </span>
            <span className="text-muted-foreground tabular-nums">
              {[
                t("{0}/{1} cases passed", best.summary.passed, best.run.caseCount),
                ...(best.summary.checks > 0
                  ? [
                      t(
                        "{0}% of checks",
                        Math.round((best.summary.checksPassed / best.summary.checks) * 100),
                      ),
                    ]
                  : []),
                ...(best.summary.medianCost !== null && best.summary.medianElapsedMs !== null
                  ? [
                      t(
                        "{0} · {1} per case",
                        formatCost(best.summary.medianCost),
                        formatElapsed(best.summary.medianElapsedMs),
                      ),
                    ]
                  : []),
              ].join(" · ")}
            </span>
          </span>
        )}
        <ChevronRightIcon
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
        />
      </Link>
    </li>
  );
}
