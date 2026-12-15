import { useTranslation } from "~/i18n/locale";
import {
  getCandidateId,
  getCandidates,
  getColumns,
  getFailurePoint,
  isComplete,
  type Attempt,
  type BenchmarkAutomation,
  type BenchmarkRun,
} from "@t45/contracts/models/Benchmark";
import * as Arr from "effect/Array";
import {
  ArrowLeftIcon,
  CalendarIcon,
  CircleStopIcon,
  MessageSquareTextIcon,
  RotateCwIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ErrorText } from "../ui/error-text";
import { toastManager } from "../ui/toast";
import { FoldChevron } from "../work/CardFold";
import { Fact } from "../work/RunPage";
import { RUN_STATUSES, RunDetail, stepperStatus } from "../work/StepPage";
import { BenchmarkChecks } from "./BenchmarkChecks";
import {
  BenchmarkGrid,
  formatCost,
  formatElapsed,
  formatMeasurement,
  getOutcomeTone,
  OUTCOME_LABELS,
  type Selection,
} from "./BenchmarkGrid";
import { AttemptChat, BenchmarkPhases, type ChatChoice, getPhaseName } from "./BenchmarkPhases";

const caseDraft = apiQuery("benchmarks.getCase");

/** A completed run with failed attempts starts again as a new run; an interrupted one resumes. */
function getRetrySelection(run: BenchmarkRun) {
  if (run.status !== "completed" || run.attempts.every(isComplete)) return null;
  const agentIds = run.agents.map(({ id }) => id);
  const automationIds = run.automations?.map(({ id }) => id) ?? [];
  const caseIds = run.caseIds ?? [...new Set(run.attempts.map(({ caseId }) => caseId))];
  if (
    agentIds.length + automationIds.length === 0 ||
    // Older runs compared agents and automations together, which a benchmark no longer does.
    (agentIds.length > 0 && automationIds.length > 0) ||
    !Arr.isReadonlyArrayNonEmpty(run.models) ||
    !Arr.isReadonlyArrayNonEmpty(caseIds) ||
    caseIds.length !== run.caseCount
  )
    return null;
  return {
    taskId: run.taskId,
    mode: run.mode,
    agentIds,
    ...(automationIds.length === 0 ? {} : { automationIds }),
    models: run.models,
    caseIds,
  };
}

export function BenchmarkStatus({ run }: { readonly run: BenchmarkRun }) {
  const t = useTranslation();
  const failures = run.attempts.filter((attempt) => !isComplete(attempt)).length;
  const { label, Icon, variant } = (() => {
    if (run.status === "running") return { ...RUN_STATUSES.running, variant: "info" } as const;
    if (run.status === "interrupted")
      return { label: "Interrupted", Icon: CircleStopIcon, variant: "secondary" } as const;
    if (run.status === "stopped")
      return { label: "Stopped", Icon: CircleStopIcon, variant: "secondary" } as const;
    if (failures === 0) return { ...RUN_STATUSES.completed, variant: "success" } as const;
    if (failures === run.attempts.length)
      return { ...RUN_STATUSES.failed, variant: "error" } as const;
    return {
      label: "Completed with failures",
      Icon: RUN_STATUSES.failed.Icon,
      variant: "warning",
    } as const;
  })();
  return (
    <Badge variant={variant}>
      <Icon aria-hidden className={run.status === "running" ? "animate-spin" : undefined} />
      {t(label)}
    </Badge>
  );
}

export function BenchmarkResults({
  run,
  caseTitles,
  selection: chosen,
  onSelect,
  onBack,
  onPinned,
  onRetried,
}: {
  readonly run: BenchmarkRun;
  readonly caseTitles: ReadonlyMap<string, string>;
  readonly selection: Selection | null;
  readonly onSelect: (selection: Selection | null) => void;
  readonly onBack: () => void;
  readonly onPinned: () => void;
  readonly onRetried: (id: string) => void;
}) {
  const t = useTranslation();
  const [isRetrying, setIsRetrying] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const retrySelection = getRetrySelection(run);
  const candidates = getCandidates(run);
  const columns = getColumns(run);
  const [onlyColumn] = columns;
  const [onlyAttempt] = run.attempts;
  // With one case in one column, its attempt is all there is to look at.
  const selection =
    chosen ??
    (run.caseCount === 1 && columns.length === 1 && onlyColumn && onlyAttempt
      ? { caseId: onlyAttempt.caseId, ...onlyColumn }
      : null);
  const attempt = run.attempts.find(
    (each) =>
      each.caseId === selection?.caseId &&
      getCandidateId(each) === selection.candidateId &&
      each.model === selection.model,
  );
  const retry = async () => {
    if (isRetrying) return;
    setIsRetrying(true);
    try {
      if (run.status === "interrupted") {
        await api("benchmarks.resume", { runId: run.id });
        setIsRetrying(false);
      } else if (retrySelection !== null) onRetried(await api("benchmarks.start", retrySelection));
    } catch (failure) {
      toastManager.add({
        type: "error",
        title: t("Could not retry benchmark"),
        description: describeFailure(failure),
      });
      setIsRetrying(false);
    }
  };
  const stop = async () => {
    setIsStopping(true);
    try {
      await api("benchmarks.stop", { runId: run.id });
    } catch (failure) {
      toastManager.add({
        type: "error",
        title: t("Could not stop run"),
        description: describeFailure(failure),
      });
    } finally {
      setIsStopping(false);
    }
  };

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <button
        type="button"
        className="flex w-fit cursor-pointer items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        onClick={onBack}
      >
        <ArrowLeftIcon aria-hidden className="size-4 rtl:rotate-180" />
        {t("Benchmarks")}
      </button>
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-2xl font-semibold tracking-tight">{run.taskTitle}</h2>
          <BenchmarkStatus run={run} />
          {run.status === "running" && (
            <Button
              size="sm"
              variant="outline"
              className="ms-auto"
              disabled={isStopping}
              onClick={() => void stop()}
            >
              <CircleStopIcon aria-hidden />
              {t("Stop")}
            </Button>
          )}
          {(retrySelection !== null || run.status === "interrupted") && (
            <Button
              size="sm"
              className="ms-auto"
              disabled={isRetrying}
              onClick={() => void retry()}
            >
              <RotateCwIcon aria-hidden className={isRetrying ? "animate-spin" : undefined} />
              {t(run.status === "interrupted" ? "Resume" : "Retry")}
            </Button>
          )}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <RunDetail Icon={CalendarIcon}>{formatDayAwareTimestamp(run.startedAt)}</RunDetail>
          {run.mode === "graders" && <span>{t("Graders")}</span>}
          {run.models.length === 1 && <span>{run.models[0]}</span>}
          <span>
            {t(
              "{0} of {1} attempts recorded",
              run.attempts.length,
              run.caseCount * candidates.length * run.models.length,
            )}
          </span>
        </div>
      </header>
      <BenchmarkGrid
        run={run}
        caseTitles={caseTitles}
        selection={selection}
        onSelect={onSelect}
        onPinned={onPinned}
      />
      {attempt !== undefined && (
        <AttemptPanel
          key={`${attempt.caseId} ${getCandidateId(attempt)} ${attempt.model}`}
          run={run}
          attempt={attempt}
          variant={candidates.find(({ id }) => id === getCandidateId(attempt))?.name}
          automation={run.automations?.find(({ id }) => id === attempt.automationId)}
        />
      )}
    </section>
  );
}

/**
 * One attempt, failures first: how the step ended and where it went wrong, with that phase's
 * chat a click away, what it cost, the checks that failed, then the phases, and folded away the
 * case's inputs and the run's details.
 */
function AttemptPanel({
  run,
  attempt,
  variant,
  automation,
}: {
  readonly run: BenchmarkRun;
  readonly attempt: Attempt;
  readonly variant: string | undefined;
  readonly automation: BenchmarkAutomation | undefined;
}) {
  const t = useTranslation();
  const passing = attempt.checks.filter(({ isCorrect }) => isCorrect).length;
  const { outcome } = attempt;
  const look = outcome && stepperStatus[outcome.status];
  const point = getFailurePoint(attempt);
  const hasPhases = (attempt.phases?.length ?? 0) > 0 || (automation?.phases.length ?? 0) > 0;
  const [chat, setChat] = useState<ChatChoice | null>(null);
  const panel = useRef<HTMLElement | null>(null);
  // A cell opens its attempt under a long grid, so the panel comes into view.
  useEffect(() => {
    void panel.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, []);
  const describeChat = ({ kind, phase }: ChatChoice) =>
    [
      attempt.caseTitle,
      kind === "grader"
        ? t("Grader")
        : phase === undefined
          ? variant
          : `${phase} ${getPhaseName(automation, phase, t)}`,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <section
      ref={panel}
      aria-label={t("Attempt")}
      className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4"
    >
      <h3 className="font-semibold wrap-anywhere">
        {attempt.caseTitle}
        <span className="text-sm font-normal text-muted-foreground">
          {[variant, attempt.model]
            .filter(Boolean)
            .map((part) => ` · ${part}`)
            .join("")}
        </span>
      </h3>
      {/* How the step ended, where it went wrong, and that phase's chat, on one line. */}
      {((outcome && look) || point !== null || !hasPhases) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          {outcome && look && (
            <span className={`flex min-w-0 items-start gap-2 ${getOutcomeTone(outcome.status)}`}>
              <look.Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 wrap-anywhere">
                <span className="font-medium">{t(OUTCOME_LABELS[outcome.status])}</span>
                {outcome.reason !== undefined && `: ${outcome.reason}`}
              </span>
            </span>
          )}
          {point?.at != null && point.phase !== undefined && (
            <span
              className={
                point.at === "failed" ? "text-destructive-foreground" : "text-warning-foreground"
              }
            >
              {t(
                point.at === "failed" ? "Failed in phase {0}: {1}" : "Ended in phase {0}: {1}",
                point.phase,
                getPhaseName(automation, point.phase, t),
              )}
            </span>
          )}
          {(point !== null || !hasPhases) && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => setChat({ kind: "candidate", phase: point?.phase })}
            >
              <MessageSquareTextIcon aria-hidden />
              {/* Unless the line names the phase, the button does. */}
              {point?.at == null && point?.phase !== undefined
                ? t("Show chat of phase {0}", point.phase)
                : t("Show chat")}
            </Button>
          )}
        </div>
      )}
      {attempt.candidate.failure !== null && (
        <AttemptFailure
          title={t("Candidate failed")}
          measurement={attempt.candidate}
          requestedModel={attempt.model}
        />
      )}
      {attempt.grader !== null && attempt.grader.failure !== null && (
        <AttemptFailure title={t("Grader failed")} measurement={attempt.grader} />
      )}
      <div className="flex flex-wrap gap-x-10 gap-y-2 text-sm">
        <Fact label={t("Cost")}>{formatCost(attempt.candidate.cost)}</Fact>
        <Fact label={t("Time")}>{formatElapsed(attempt.candidate.elapsedMs)}</Fact>
        <Fact label={t("Checks")}>
          {attempt.checks.length === 0 ? "–" : `${passing}/${attempt.checks.length}`}
        </Fact>
      </div>
      {attempt.checks.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t(
            isComplete(attempt)
              ? "No results recorded yet."
              : "No checks were recorded for this attempt.",
          )}
        </p>
      ) : (
        <BenchmarkChecks
          taskId={run.taskId}
          caseId={attempt.caseId}
          checks={attempt.checks}
          outcome={attempt.outcome}
        />
      )}
      {hasPhases && (
        <BenchmarkPhases
          attempt={attempt}
          automation={automation}
          failurePoint={point}
          onShowChat={setChat}
        />
      )}
      {run.mode === "candidates" && (
        <Fold title={t("Inputs")}>
          <AttemptInputs taskId={run.taskId} attempt={attempt} />
        </Fold>
      )}
      <Fold title={t("Details")}>
        <div className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-3">
          <Fact label={t("Requested model")}>{attempt.model}</Fact>
          <Fact label={t("Reported model")}>
            {attempt.candidate.model ?? t("No model reported")}
          </Fact>
          {attempt.candidate.rootSessionId !== undefined && (
            <Fact label={t("Runner log reference")}>{attempt.candidate.rootSessionId}</Fact>
          )}
          {attempt.grader && (
            <>
              <Fact label={t("Grader model")}>
                {attempt.grader.model ?? t("No model reported")}
              </Fact>
              <Fact label={t("Grading cost and time")}>{formatMeasurement(attempt.grader)}</Fact>
              {attempt.grader.rootSessionId !== undefined && (
                <Fact label={t("Grader runner log reference")}>{attempt.grader.rootSessionId}</Fact>
              )}
            </>
          )}
        </div>
        {attempt.grader && (
          <Button
            size="xs"
            variant="outline"
            className="self-start"
            onClick={() => setChat({ kind: "grader" })}
          >
            <MessageSquareTextIcon aria-hidden />
            {t("Grader chat")}
          </Button>
        )}
      </Fold>
      {chat !== null && (
        <AttemptChat
          runId={run.id}
          attempt={attempt}
          chat={chat}
          title={describeChat(chat)}
          onClose={() => setChat(null)}
        />
      )}
    </section>
  );
}

/** A folded section whose content, such as a transcript to load, mounts only once opened. */
function Fold({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex items-center gap-1.5 text-sm font-semibold">
        <FoldChevron />
        {title}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-3 pt-2">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/** What the case gave the variant: the same in every column of the case. */
function AttemptInputs({
  taskId,
  attempt,
}: {
  readonly taskId: string;
  readonly attempt: Attempt;
}) {
  const t = useTranslation();
  const { handoff } = attempt;
  return (
    <div className="flex flex-col gap-3">
      {attempt.input === undefined ? (
        <CurrentInput taskId={taskId} caseId={attempt.caseId} />
      ) : (
        <p className="text-sm whitespace-pre-wrap wrap-break-word">{attempt.input}</p>
      )}
      {handoff !== undefined && (
        <div className="flex flex-col gap-1 text-sm">
          <h4 className="text-xs font-medium text-muted-foreground">
            {t("Previous phase answer · phase {0} · {1}", handoff.phase, handoff.title)}
          </h4>
          <p className="whitespace-pre-wrap wrap-break-word">{handoff.answer}</p>
        </div>
      )}
      {attempt.resultDescription && (
        <div className="flex flex-col gap-1 text-sm">
          <h4 className="text-xs font-medium text-muted-foreground">{t("Result description")}</h4>
          <p className="whitespace-pre-wrap">{attempt.resultDescription}</p>
        </div>
      )}
    </div>
  );
}

/** Attempts recorded before they kept their input show the case's input as it is now. */
function CurrentInput({ taskId, caseId }: { readonly taskId: string; readonly caseId: string }) {
  const t = useTranslation();
  const draft = useApiQuery(caseDraft({ taskId, caseId }));
  if (draft.error) return <ErrorText text={draft.error} />;
  return (
    <div className="flex flex-col gap-1 text-sm">
      <h4 className="text-xs font-medium text-muted-foreground">{t("Current input")}</h4>
      <p className="whitespace-pre-wrap wrap-break-word">{draft.data?.input ?? t("Loading…")}</p>
    </div>
  );
}

function AttemptFailure({
  title,
  measurement,
  requestedModel,
}: {
  readonly title: string;
  readonly measurement: Attempt["candidate"];
  readonly requestedModel?: string;
}) {
  const t = useTranslation();
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-destructive/20 bg-destructive/5 p-3">
      <h4 className="text-sm font-semibold text-destructive-foreground">{title}</h4>
      {measurement.failure !== null && <ErrorText text={measurement.failure} />}
      <p className="text-xs text-muted-foreground wrap-anywhere">
        {requestedModel !== undefined && `${t("Requested model: {0}", requestedModel)} · `}
        {measurement.model === null
          ? t("No model reported")
          : t("Reported model: {0}", measurement.model)}
      </p>
    </div>
  );
}
