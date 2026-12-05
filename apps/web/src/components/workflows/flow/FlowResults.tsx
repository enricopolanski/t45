import {
  type FlowSpotResult,
  getCandidateId,
  getColumnAttempts,
  getBestColumn,
  getColumns,
  getFlowResults,
  getVerdict,
  isPassed,
  summarize,
} from "@t45/contracts/models/Benchmark";
import type { FlowPath, StepFlow } from "@t45/contracts/models/StepFlow";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { type Translate, useTranslation } from "~/i18n/locale";
import { cn } from "~/lib/utils";

import { useApiQuery } from "../../../state/rpc";
import { useIsAdmin } from "../../../state/session";
import { formatDayAwareTimestamp } from "../../../timestampFormat";
import { benchmarkInventory, benchmarkRuns, benchmarksPath } from "../../settings/BenchmarkEditor";
import { formatCost, formatElapsed } from "../../settings/BenchmarkGrid";
import { Button } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";

export type ResultMetric = "pass" | "cost" | "time";
/** A result as a node or arrow shows it: the chosen measure, tinted by how many attempts passed. */
export type FlowSpotBubble = { readonly text: string; readonly tone: "pass" | "mixed" | "fail" };

const COVERAGE = "coverage";
const columnKey = ({ candidateId, model }: { candidateId: string; model: string }) =>
  `${candidateId}\n${model}`;

/**
 * Benchmark results drawn on a step's flow: which paths have cases, or what a run's attempts did
 * at each box and arrow, for one variant and model. Admins only, like benchmarks.
 */
export function useFlowResults(workflowId: string, stepId: string, flow: StepFlow | null) {
  const isAdmin = useIsAdmin();
  const [shown, setShown] = useState<string | null>(null);
  const [metric, setMetric] = useState<ResultMetric>("pass");
  const [chosenColumn, setChosenColumn] = useState<string | null>(null);
  const inventory = useApiQuery(isAdmin && flow !== null ? benchmarkInventory : null);
  const cases = (inventory.data?.tasks ?? []).flatMap((task) =>
    task.cases.flatMap((example) =>
      example.flowPath?.workflowId === workflowId && example.flowPath.stepId === stepId
        ? [{ ...example, flowPath: example.flowPath, taskId: task.id }]
        : [],
    ),
  );
  const taskIds = new Set(cases.map(({ taskId }) => taskId));
  const runs = useApiQuery(taskIds.size > 0 ? benchmarkRuns : null);
  const stepRuns = (runs.data ?? []).filter(
    (run) => run.mode === "candidates" && taskIds.has(run.taskId) && run.attempts.length > 0,
  );
  const run = stepRuns.find(({ id }) => id === shown);
  const columns = run === undefined ? [] : getColumns(run);
  const column =
    columns.find((each) => columnKey(each) === chosenColumn) ??
    // The run opens on the variant that did best.
    (run === undefined
      ? null
      : getBestColumn(
          columns.map((each) => ({
            column: each,
            summary: summarize(getColumnAttempts(run, each)),
          })),
        )) ??
    columns[0];
  const attempts = run === undefined || column === undefined ? [] : getColumnAttempts(run, column);
  const shownCases =
    shown === COVERAGE
      ? cases
      : run === undefined
        ? []
        : cases.filter(({ id, taskId }) => taskId === run.taskId && run.caseIds?.includes(id));
  const spots =
    flow === null || run === undefined
      ? null
      : getFlowResults(flow, { workflowId, stepId }, cases, attempts);
  return {
    hasCases: cases.length > 0,
    shown: run === undefined && shown !== COVERAGE ? null : shown,
    show: setShown,
    runs: stepRuns,
    run: run === undefined || column === undefined ? null : { ...run, column },
    columns,
    chooseColumn: (column: (typeof columns)[number]) => setChosenColumn(columnKey(column)),
    metric,
    setMetric,
    /** The cases shown, each with the attempt of the chosen column when a run is. */
    cases: shownCases.map((example) => ({
      ...example,
      attempt: attempts.find(({ caseId }) => caseId === example.id),
    })),
    /** Every node and arrow a shown case's path takes, while coverage is shown. */
    coverage:
      shown === COVERAGE && cases.length > 0
        ? {
            nodeIds: [...new Set(cases.flatMap(({ flowPath }) => flowPath.nodeIds))],
            edgeIds: [...new Set(cases.flatMap(({ flowPath }) => flowPath.edgeIds))],
          }
        : null,
    spots,
  };
}
export type FlowResults = ReturnType<typeof useFlowResults>;

export function describeSpot(
  spot: FlowSpotResult | undefined,
  metric: ResultMetric,
): FlowSpotBubble | null {
  if (spot === undefined) return null;
  const tone = spot.passed === spot.attempts.length ? "pass" : spot.passed === 0 ? "fail" : "mixed";
  if (metric === "pass") return { text: `${spot.passed}/${spot.attempts.length}`, tone };
  // Cost and time show only where they were spent: an owned box and the ending.
  const measure = metric === "cost" ? spot.medianCost : spot.medianElapsedMs;
  if (measure === null) return null;
  return { text: metric === "cost" ? formatCost(measure) : formatElapsed(measure), tone };
}

/** Chooses what the flow shows: nothing, which paths have cases, or a run's results. */
export function FlowResultsControls({ results }: { readonly results: FlowResults }) {
  const t = useTranslation();
  if (!results.hasCases) return null;
  // A model every column shares tells none of them apart.
  const describeColumn = (column: FlowResults["columns"][number]) =>
    results.run?.models.length === 1 ? column.name : `${column.name} · ${column.model}`;
  // Runs of one benchmark differ only by date; the benchmark is named when several are.
  const hasOneBenchmark = new Set(results.runs.map(({ taskId }) => taskId)).size === 1;
  const options = [
    { value: COVERAGE, label: t("Paths with cases") },
    ...results.runs.map((run) => ({
      value: run.id,
      label: hasOneBenchmark
        ? formatDayAwareTimestamp(run.startedAt)
        : `${formatDayAwareTimestamp(run.startedAt)} · ${run.taskTitle}`,
    })),
  ];
  return (
    <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg border border-border bg-background/90 p-0.5 shadow-xs backdrop-blur">
      <Select value={results.shown ?? ""} onValueChange={(value) => results.show(value || null)}>
        <SelectTrigger size="sm" className="w-40" aria-label={t("Results")}>
          <SelectValue>
            {(value: string) =>
              options.find((option) => option.value === value)?.label ?? t("No results shown")
            }
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="">{t("No results shown")}</SelectItem>
          {options.map(({ value, label }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {results.run !== null && results.columns.length > 1 ? (
        <Select
          value={columnKey(results.run.column)}
          onValueChange={(value) => {
            const column = results.columns.find((each) => columnKey(each) === value);
            if (column !== undefined) results.chooseColumn(column);
          }}
        >
          <SelectTrigger size="sm" className="w-36" aria-label={t("Variant")}>
            <SelectValue>
              {(value: string) => {
                const column = results.columns.find((each) => columnKey(each) === value);
                return column === undefined ? "" : describeColumn(column);
              }}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {results.columns.map((column) => (
              <SelectItem key={columnKey(column)} value={columnKey(column)}>
                {describeColumn(column)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
      {results.run !== null
        ? (
            [
              ["pass", t("Passed")],
              ["cost", t("Cost")],
              ["time", t("Time")],
            ] as const
          ).map(([metric, label]) => (
            <Button
              key={metric}
              size="xs"
              variant={results.metric === metric ? "secondary" : "ghost"}
              aria-pressed={results.metric === metric}
              onClick={() => results.setMetric(metric)}
            >
              {label}
            </Button>
          ))
        : null}
    </div>
  );
}

const TONES = {
  pass: "border-success/30 bg-success/12 text-success-foreground",
  mixed: "border-warning/35 bg-warning/14 text-warning-foreground",
  fail: "border-destructive/30 bg-destructive/12 text-destructive-foreground",
} as const;

export function ResultBubble({
  bubble,
  className,
}: {
  readonly bubble: FlowSpotBubble;
  readonly className?: string;
}) {
  return (
    <span
      className={cn(
        "pointer-events-none rounded-full border px-1.5 py-px text-xs leading-4 font-medium whitespace-nowrap tabular-nums shadow-xs",
        TONES[bubble.tone],
        className,
      )}
    >
      {bubble.text}
    </span>
  );
}

/**
 * The cases shown on the flow, with their verdict when a run is: pointing at one highlights its
 * path, choosing one keeps it highlighted.
 */
export function FlowCaseList({
  results,
  highlighted,
  onHover,
  onPin,
}: {
  readonly results: FlowResults;
  readonly highlighted: { readonly edgeIds: ReadonlyArray<string> } | null;
  readonly onHover: (path: FlowPath | null) => void;
  readonly onPin: (path: FlowPath) => void;
}) {
  const t = useTranslation();
  if (results.shown === null || results.cases.length === 0) return null;
  const isHighlighted = (path: FlowPath) =>
    highlighted !== null && highlighted.edgeIds.join(" ") === path.edgeIds.join(" ");
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="px-2 text-xs font-medium text-muted-foreground">{t("Cases")}</h3>
      <ol
        className="flex max-h-72 flex-col gap-0.5 overflow-y-auto rounded-lg border border-border p-1"
        aria-label={t("Cases")}
        onMouseLeave={() => onHover(null)}
      >
        {results.cases.map(({ id, title, flowPath, attempt, isAwaitingInputs }) => (
          <li key={id}>
            <button
              type="button"
              className={cn(
                "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent",
                isHighlighted(flowPath) && "bg-accent",
              )}
              onMouseEnter={() => onHover(flowPath)}
              onFocus={() => onHover(flowPath)}
              onBlur={() => onHover(null)}
              onClick={() => onPin(flowPath)}
            >
              <span className="flex-1">{title}</span>
              {attempt !== undefined ? (
                <ResultBubble
                  bubble={
                    isPassed(attempt)
                      ? { text: t("Passed"), tone: "pass" }
                      : { text: t("Failed"), tone: "fail" }
                  }
                />
              ) : isAwaitingInputs ? (
                <span className="shrink-0 text-muted-foreground">{t("Inputs needed")}</span>
              ) : null}
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}

// An attempt that didn't finish shows its failure instead.
const describeVerdict = (verdict: ReturnType<typeof getVerdict>, t: Translate) =>
  verdict.kind === "ungraded"
    ? t("Not graded")
    : verdict.kind === "outcome"
      ? t("The step ended otherwise")
      : verdict.kind === "checks"
        ? verdict.failed === 1
          ? t("1 check")
          : t("{0} checks", verdict.failed)
        : t("Passed");

/**
 * What a run did at the chosen node or arrow: how many attempts that took it passed, and for each
 * that failed, its failing checks and a link to its full results and chat.
 */
export function FlowSpotDetails({
  results,
  spot,
}: {
  readonly results: FlowResults;
  readonly spot: FlowSpotResult | undefined;
}) {
  const t = useTranslation();
  const run = results.run;
  if (run === null) return null;
  if (spot === undefined)
    return (
      <p className="text-xs text-muted-foreground">{t("No case of this run goes this way.")}</p>
    );
  const failed = spot.attempts.filter((attempt) => !isPassed(attempt));
  return (
    <section className="flex flex-col gap-2 border-b border-border pb-3">
      <p className="text-xs font-medium text-foreground">
        {t("{0} of {1} attempts through here passed", spot.passed, spot.attempts.length)}
      </p>
      {failed.map((attempt) => (
        <div
          key={attempt.caseId}
          className="flex flex-col gap-1 rounded-md bg-muted/60 p-2 text-xs"
        >
          <div className="flex items-start gap-2">
            <span className="flex-1 font-medium">{attempt.caseTitle}</span>
            <Link
              className="shrink-0 underline underline-offset-2"
              to={benchmarksPath}
              search={{
                taskId: run.taskId,
                runId: run.id,
                case: attempt.caseId,
                variant: getCandidateId(attempt),
                model: attempt.model,
              }}
            >
              {t("Open")}
            </Link>
          </div>
          <span className="text-destructive-foreground">
            {attempt.candidate.failure ?? describeVerdict(getVerdict(attempt), t)}
          </span>
          {attempt.checks
            .filter(({ isCorrect }) => !isCorrect)
            .map(({ label, detail }) => (
              <span key={`${label}\n${detail}`} className="text-muted-foreground">
                <span className="text-foreground">{label}</span>
                {detail === "" ? null : ` · ${detail}`}
              </span>
            ))}
        </div>
      ))}
    </section>
  );
}
