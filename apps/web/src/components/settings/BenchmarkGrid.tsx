import { useTranslation } from "~/i18n/locale";
import {
  type Attempt,
  type BenchmarkRun,
  getBestColumn,
  getColumnAttempts,
  getColumns,
  getVerdict,
  isComplete,
  isPassed,
  summarize,
} from "@t45/contracts/models/Benchmark";
import { PinIcon } from "lucide-react";
import { useState } from "react";

import { describeFailure } from "../../lib/failures";
import { cn } from "~/lib/utils";
import { api } from "../../rpc/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { FoldChevron } from "../work/CardFold";
import { ComparisonStatus } from "../work/ComparisonCriteriaTable";
import { RUN_STATUSES } from "../work/runStatuses";
import { stepperStatus } from "../work/StepPage";

const cents = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
// Below a cent, two significant digits still tell short runs apart.
const fractionsOfCent = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  maximumSignificantDigits: 2,
});

export const formatCost = (cost: number) =>
  (cost > 0 && cost < 0.01 ? fractionsOfCent : cents).format(cost);

export const formatElapsed = (ms: number) => {
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const minutes = Math.round(ms / 60_000);
  return minutes < 90 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

export const formatMeasurement = ({ cost, elapsedMs }: Attempt["candidate"]) =>
  `${formatCost(cost)} · ${formatElapsed(elapsedMs)}`;

/**
 * How a case's step ended, in the words a benchmark uses: "Completed" rather than the step's
 * "Done", and "Still open" rather than "In progress", since the attempt itself has ended.
 */
export const OUTCOME_LABELS = {
  completed: "Completed",
  working: "Still open",
  blocked: stepperStatus.blocked.label,
} as const;

/** The step's outcome tinted as on the step; a step left open is muted, not live blue. */
export const getOutcomeTone = (outcome: keyof typeof OUTCOME_LABELS) =>
  outcome === "working" ? "text-muted-foreground" : stepperStatus[outcome].text;

/** The attempt a cell of the grid opens: a case, run by a variant on a model. */
export interface Selection {
  readonly caseId: string;
  readonly candidateId: string;
  readonly model: string;
}

type Column = ReturnType<typeof getColumns>[number];

const attemptIn = (run: BenchmarkRun, caseId: string, column: Column) =>
  getColumnAttempts(run, column).find((attempt) => attempt.caseId === caseId);

/**
 * The run's cases as rows, those failing in any column first, then those passing in every
 * column. A case no column has reached yet is a row too, so a partial run never reads as whole.
 */
function getRows(
  run: BenchmarkRun,
  columns: ReadonlyArray<Column>,
  caseTitles: ReadonlyMap<string, string>,
) {
  const titles = new Map(run.attempts.map(({ caseId, caseTitle }) => [caseId, caseTitle]));
  const caseIds = run.caseIds ?? [...titles.keys()];
  const rows = caseIds.map((caseId) => {
    const attempts = columns.map((column) => attemptIn(run, caseId, column));
    return {
      caseId,
      title: titles.get(caseId) ?? caseTitles.get(caseId) ?? caseId,
      attempts,
      isPassingEverywhere: attempts.every((attempt) => attempt !== undefined && isPassed(attempt)),
      isFailingSomewhere: attempts.some((attempt) => attempt !== undefined && !isPassed(attempt)),
    };
  });
  return {
    shown: rows
      .filter(({ isPassingEverywhere }) => !isPassingEverywhere)
      .toSorted((a, b) => Number(b.isFailingSomewhere) - Number(a.isFailingSomewhere)),
    passing: rows.filter(({ isPassingEverywhere }) => isPassingEverywhere),
  };
}

/**
 * The run's cases against each variant and model. Only what failed shows; the cases passing in
 * every column fold into one line.
 */
export function BenchmarkGrid({
  run,
  caseTitles,
  selection,
  onSelect,
  onPinned,
}: {
  readonly run: BenchmarkRun;
  /** The task's case titles, for cases no attempt has reached yet. */
  readonly caseTitles: ReadonlyMap<string, string>;
  readonly selection: Selection | null;
  readonly onSelect: (selection: Selection | null) => void;
  readonly onPinned: () => void;
}) {
  const t = useTranslation();
  const columns = getColumns(run);
  const hasHeader = columns.length > 1;
  // A model every column shares is named once, above the grid.
  const hasOneModel = run.models.length === 1;
  const isRunning = run.status === "running";
  // Named once every column has finished, so it doesn't jump around mid-run.
  const best = isRunning
    ? null
    : getBestColumn(
        columns.map((column) => ({ column, summary: summarize(getColumnAttempts(run, column)) })),
      );
  const { shown, passing } = getRows(run, columns, caseTitles);
  // A selected case that passed everywhere, as from a shared link, stays in sight.
  const [showsPassing, setShowsPassing] = useState(() =>
    passing.some(({ caseId }) => caseId === selection?.caseId),
  );
  const passingLabel =
    shown.length === 0 && !isRunning
      ? passing.length === 1
        ? t("The case passes")
        : t("All {0} cases pass", passing.length)
      : passing.length === 1
        ? t("1 case passes in every column")
        : t("{0} cases pass in every column", passing.length);
  const renderRow = (row: (typeof shown)[number]) => (
    <tr key={row.caseId}>
      <th scope="row" className="min-w-52 px-4 py-2 text-start font-medium wrap-anywhere">
        {row.title}
      </th>
      {columns.map((column, index) => {
        const attempt = row.attempts[index];
        const isSelected =
          selection?.caseId === row.caseId &&
          selection.candidateId === column.candidateId &&
          selection.model === column.model;
        return (
          <td key={`${column.candidateId} ${column.model}`} className="p-1">
            <AttemptCell
              run={run}
              attempt={attempt}
              label={[row.title, column.name, column.model].join(" · ")}
              isSelected={isSelected}
              onSelect={() =>
                onSelect(
                  isSelected
                    ? null
                    : { caseId: row.caseId, candidateId: column.candidateId, model: column.model },
                )
              }
            />
          </td>
        );
      })}
    </tr>
  );
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <table aria-label={t("Benchmark comparison")} className="w-full divide-y text-start text-sm">
        {hasHeader && (
          <thead className="bg-muted/40">
            <tr>
              <td />
              {columns.map((column) => (
                <th
                  scope="col"
                  key={`${column.candidateId} ${column.model}`}
                  className="min-w-44 px-4 py-2.5 text-start text-xs font-medium break-words text-muted-foreground"
                >
                  <span className="flex items-center gap-1.5 text-foreground">
                    {column.name}
                    {column === best && <Badge variant="success">{t("Best")}</Badge>}
                  </span>
                  <span className={hasOneModel ? "sr-only" : undefined}>{column.model}</span>
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody className="divide-y">
          <tr>
            <th
              scope="row"
              className="px-4 py-2 text-start text-xs font-medium text-muted-foreground"
            >
              {t("Passed")}
            </th>
            {columns.map((column) => (
              <td key={`${column.candidateId} ${column.model}`} className="px-4 py-2 align-top">
                <ColumnSummary run={run} column={column} onPinned={onPinned} />
              </td>
            ))}
          </tr>
          {shown.map(renderRow)}
          {passing.length > 0 && (
            <tr>
              <td colSpan={columns.length + 1} className="p-1">
                <button
                  type="button"
                  aria-expanded={showsPassing}
                  className="group flex w-full cursor-pointer items-center gap-1.5 rounded-md px-3 py-2 text-start text-sm text-muted-foreground hover:bg-muted/40"
                  {...(showsPassing ? { "data-panel-open": "" } : {})}
                  onClick={() => setShowsPassing(!showsPassing)}
                >
                  <FoldChevron />
                  {passingLabel}
                </button>
              </td>
            </tr>
          )}
          {showsPassing && passing.map(renderRow)}
        </tbody>
      </table>
    </div>
  );
}

/** A column's cases and checks passed, what it spent in all and per case; graders can be pinned here. */
function ColumnSummary({
  run,
  column,
  onPinned,
}: {
  readonly run: BenchmarkRun;
  readonly column: Column;
  readonly onPinned: () => void;
}) {
  const t = useTranslation();
  const [isPinning, setIsPinning] = useState(false);
  const attempts = getColumnAttempts(run, column);
  const summary = summarize(attempts);
  const canPin =
    run.mode === "graders" &&
    run.status === "completed" &&
    attempts.length === run.caseCount &&
    attempts.every(isComplete);
  const pin = async () => {
    if (isPinning) return;
    setIsPinning(true);
    try {
      await api("benchmarks.pinGrader", {
        runId: run.id,
        agentId: column.candidateId,
        model: column.model,
      });
      onPinned();
      toastManager.add({ type: "success", title: t("Grader pinned") });
    } catch (failure) {
      toastManager.add({
        type: "error",
        title: t("Could not pin grader"),
        description: describeFailure(failure),
      });
    } finally {
      setIsPinning(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="flex flex-col">
        <span className="font-semibold tabular-nums">
          {run.status === "running"
            ? t("{0}/{1} so far", summary.passed, run.caseCount)
            : `${summary.passed}/${run.caseCount}`}
          {summary.checks > 0 && (
            <span className="font-normal text-muted-foreground">
              {" · "}
              {t("{0}% of checks", Math.round((summary.checksPassed / summary.checks) * 100))}
            </span>
          )}
        </span>
        {/* Per case first: that is the figure to compare across columns. */}
        {summary.medianCost !== null && summary.medianElapsedMs !== null && (
          <span className="text-xs tabular-nums">
            {t(
              "{0} · {1} per case",
              formatCost(summary.medianCost),
              formatElapsed(summary.medianElapsedMs),
            )}
          </span>
        )}
        {summary.cases > 0 && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {t(
              "{0} spent · {1} in all",
              formatCost(summary.totalCost),
              formatElapsed(summary.totalElapsedMs),
            )}
          </span>
        )}
      </span>
      {canPin && (
        <Button size="xs" variant="outline" disabled={isPinning} onClick={() => void pin()}>
          <PinIcon aria-hidden />
          {t("Pin this grader")}
        </Button>
      )}
    </div>
  );
}

function AttemptCell({
  run,
  attempt,
  label,
  isSelected,
  onSelect,
}: {
  readonly run: BenchmarkRun;
  readonly attempt: Attempt | undefined;
  readonly label: string;
  readonly isSelected: boolean;
  readonly onSelect: () => void;
}) {
  const t = useTranslation();
  if (attempt === undefined) {
    if (run.status !== "running")
      return <span className="block px-3 py-2 text-muted-foreground">–</span>;
    const { Icon, label: running } = RUN_STATUSES.running;
    return (
      <span role="img" aria-label={t(running)} className="flex px-3 py-2">
        <Icon aria-hidden className="size-4 animate-spin text-muted-foreground" />
      </span>
    );
  }
  const verdict = getVerdict(attempt);
  const failed = verdict.kind === "checks" ? verdict.failed : 0;
  const failedLabel =
    run.mode === "graders"
      ? failed === 1
        ? t("1 verdict")
        : t("{0} verdicts", failed)
      : failed === 1
        ? t("1 check")
        : t("{0} checks", failed);
  // The step's outcome is tinted as on the step, never red: only an execution failure is.
  const outcome =
    verdict.kind === "passed" || verdict.kind === "outcome" ? verdict.outcome : undefined;
  const text =
    verdict.kind === "unfinished"
      ? t("Didn't finish")
      : verdict.kind === "ungraded"
        ? t("Not graded")
        : verdict.kind === "checks"
          ? failedLabel
          : outcome === undefined
            ? null
            : t(OUTCOME_LABELS[outcome]);
  const measurement = formatMeasurement(attempt.candidate);
  return (
    <Button
      type="button"
      variant={isSelected ? "secondary" : "ghost"}
      className="h-auto min-h-9 w-full justify-start text-start whitespace-normal sm:h-auto"
      aria-pressed={isSelected}
      aria-label={[label, text ?? t("Passed"), measurement].join(" · ")}
      onClick={onSelect}
    >
      {verdict.kind === "unfinished" ? (
        <RUN_STATUSES.failed.Icon
          aria-hidden
          className={cn("size-5 shrink-0", RUN_STATUSES.failed.tone)}
        />
      ) : verdict.kind === "ungraded" ? (
        <RUN_STATUSES.failed.Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
      ) : (
        <ComparisonStatus status={verdict.kind === "passed" ? "equal" : "different"} />
      )}
      <span className="flex min-w-0 flex-col">
        {text !== null && (
          <span
            className={cn(
              "font-medium",
              verdict.kind === "unfinished" && "text-destructive-foreground",
              verdict.kind === "ungraded" && "text-muted-foreground",
              outcome !== undefined && getOutcomeTone(outcome),
            )}
          >
            {text}
          </span>
        )}
        <span className="text-xs text-muted-foreground tabular-nums">{measurement}</span>
      </span>
    </Button>
  );
}
