import { useTranslation } from "~/i18n/locale";
import {
  isComplete,
  summarize,
  type Attempt,
  type BenchmarkRun,
} from "@t45/contracts/models/Benchmark";
import { BenchmarkTranscript } from "@t45/contracts/resources/Benchmarks";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";
import { ArrowLeftIcon, CalendarIcon, CircleStopIcon, PinIcon, RotateCwIcon } from "lucide-react";
import { useState } from "react";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ErrorText } from "../ui/error-text";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../ui/tabs";
import { toastManager } from "../ui/toast";
import { FoldChevron } from "../work/CardFold";
import { RUN_STATUSES, RunDetail } from "../work/StepPage";
import { BenchmarkChecks } from "./BenchmarkChecks";

const transcriptQuery = apiQuery("benchmarks.transcript");
const decodeTranscript = Schema.decodeOption(BenchmarkTranscript);
const money = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

const metrics = (cost: number, elapsedMs: number) =>
  `${money.format(cost)} · ${(elapsedMs / 1000).toFixed(2)} s`;

function getRetrySelection(run: BenchmarkRun) {
  if (run.status === "running" || (run.status === "completed" && run.attempts.every(isComplete)))
    return null;
  const agentIds = run.agents.map(({ id }) => id);
  const caseIds = run.caseIds ?? [...new Set(run.attempts.map(({ caseId }) => caseId))];
  if (
    !Arr.isArrayNonEmpty(agentIds) ||
    !Arr.isReadonlyArrayNonEmpty(run.models) ||
    !Arr.isReadonlyArrayNonEmpty(caseIds) ||
    caseIds.length !== run.caseCount
  )
    return null;
  return { taskId: run.taskId, mode: run.mode, agentIds, models: run.models, caseIds };
}

export function BenchmarkStatus({ run }: { readonly run: BenchmarkRun }) {
  const t = useTranslation();
  const failures = run.attempts.filter((attempt) => !isComplete(attempt)).length;
  const { label, Icon, variant } = (() => {
    if (run.status === "running") return { ...RUN_STATUSES.running, variant: "info" } as const;
    if (run.status === "interrupted")
      return { label: "Interrupted", Icon: CircleStopIcon, variant: "secondary" } as const;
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
  onBack,
  onPinned,
  onRetried,
}: {
  readonly run: BenchmarkRun;
  readonly onBack: () => void;
  readonly onPinned: () => void;
  readonly onRetried: (id: string) => void;
}) {
  const t = useTranslation();
  const [cell, setCell] = useState<{ agentId: string; model: string } | null>(null);
  const [pinning, setPinning] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const retrySelection = getRetrySelection(run);
  const attempts = run.attempts.filter(
    ({ agentId, model }) => agentId === cell?.agentId && model === cell.model,
  );
  const canPin =
    run.mode === "graders" &&
    run.status === "completed" &&
    attempts.length === run.caseCount &&
    attempts.every(isComplete);
  const retry = async () => {
    if (retrySelection === null || isRetrying) return;
    setIsRetrying(true);
    try {
      onRetried(await api("benchmarks.start", retrySelection));
    } catch (failure) {
      toastManager.add({
        type: "error",
        title: t("Could not retry benchmark"),
        description: describeFailure(failure),
      });
      setIsRetrying(false);
    }
  };
  const pin = async () => {
    if (cell === null || pinning) return;
    setPinning(true);
    try {
      await api("benchmarks.pinGrader", { runId: run.id, ...cell });
      onPinned();
      toastManager.add({ type: "success", title: t("Grader pinned") });
    } catch (failure) {
      toastManager.add({
        type: "error",
        title: t("Could not pin grader"),
        description: describeFailure(failure),
      });
    } finally {
      setPinning(false);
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
          {retrySelection !== null && (
            <Button
              size="sm"
              className="ms-auto"
              disabled={isRetrying}
              onClick={() => void retry()}
            >
              <RotateCwIcon aria-hidden className={isRetrying ? "animate-spin" : undefined} />
              {t("Retry")}
            </Button>
          )}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <RunDetail Icon={CalendarIcon}>{formatDayAwareTimestamp(run.startedAt)}</RunDetail>
          <span>{t(run.mode === "graders" ? "Graders" : "Candidates")}</span>
          <span>
            {t(
              "{0} of {1} attempts recorded",
              run.attempts.length,
              run.caseCount * run.agents.length * run.models.length,
            )}
          </span>
        </div>
      </header>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table
          aria-label={t("Benchmark comparison")}
          className="w-full divide-y text-start text-sm"
        >
          <thead className="bg-muted/40">
            <tr>
              <th
                scope="col"
                className="px-4 py-2.5 text-start text-xs font-medium text-muted-foreground"
              >
                {t("Agent")}
              </th>
              {run.models.map((model) => (
                <th
                  scope="col"
                  key={model}
                  className="min-w-44 break-words px-4 py-2.5 text-start text-xs font-medium text-muted-foreground"
                >
                  {model}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {run.agents.map((agent) => (
              <tr key={agent.id}>
                <th scope="row" className="min-w-36 px-4 py-3 text-start font-semibold">
                  {agent.name}
                </th>
                {run.models.map((model) => {
                  const results = run.attempts.filter(
                    (attempt) => attempt.agentId === agent.id && attempt.model === model,
                  );
                  const score = summarize(results);
                  const selected = cell?.agentId === agent.id && cell.model === model;
                  const scoreLabel = t(
                    "{0} correct / {1} incorrect",
                    score.correct,
                    score.incorrect,
                  );
                  const caseLabel = t("{0} entirely correct", score.entirelyCorrect);
                  const failureLabel = t("{0} failed", score.failures);
                  const measured = metrics(score.cost, score.elapsedMs);
                  const hasScore =
                    results.length > score.failures || score.correct + score.incorrect > 0;
                  return (
                    <td key={model} className="p-1">
                      <Button
                        type="button"
                        variant={selected ? "secondary" : "ghost"}
                        className="h-auto min-h-9 w-full justify-start text-start whitespace-normal sm:h-auto"
                        aria-pressed={selected}
                        aria-label={[
                          agent.name,
                          model,
                          ...(hasScore ? [scoreLabel, caseLabel] : []),
                          ...(score.failures > 0 ? [failureLabel] : []),
                          ...(results.length > 0 ? [measured] : []),
                        ].join(" · ")}
                        onClick={() => setCell({ agentId: agent.id, model })}
                      >
                        {results.length === 0 ? (
                          <span className="text-sm text-muted-foreground">–</span>
                        ) : (
                          <span className="flex flex-col items-start gap-1 py-2">
                            {hasScore && (
                              <>
                                <span>{scoreLabel}</span>
                                <span className="text-xs font-normal text-muted-foreground">
                                  {caseLabel}
                                </span>
                              </>
                            )}
                            {score.failures > 0 && <Badge variant="error">{failureLabel}</Badge>}
                            <span className="text-xs font-normal text-muted-foreground tabular-nums">
                              {measured}
                            </span>
                          </span>
                        )}
                      </Button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {cell !== null && (
        <section key={`${cell.agentId} ${cell.model}`} className="flex flex-col gap-3">
          <header className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <h3 className="font-semibold">
                {run.agents.find(({ id }) => id === cell.agentId)?.name}
              </h3>
              <p className="text-xs text-muted-foreground wrap-anywhere">{cell.model}</p>
            </div>
            {canPin && (
              <Button size="sm" variant="outline" disabled={pinning} onClick={() => void pin()}>
                <PinIcon aria-hidden />
                {t("Pin this grader")}
              </Button>
            )}
          </header>
          {attempts.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("No results recorded yet.")}</p>
          ) : (
            <div className="divide-y overflow-hidden rounded-xl border bg-card">
              {attempts.map((attempt) => (
                <AttemptDetails
                  key={attempt.caseId}
                  runId={run.id}
                  taskId={run.taskId}
                  attempt={attempt}
                  defaultOpen={run.caseCount === 1}
                />
              ))}
            </div>
          )}
        </section>
      )}
    </section>
  );
}

function AttemptDetails({
  runId,
  taskId,
  attempt,
  defaultOpen,
}: {
  readonly runId: string;
  readonly taskId: string;
  readonly attempt: Attempt;
  readonly defaultOpen: boolean;
}) {
  const t = useTranslation();
  const passing = attempt.checks.filter(({ isCorrect }) => isCorrect).length;
  const hasFailed = !isComplete(attempt);
  return (
    <Collapsible defaultOpen={defaultOpen}>
      <CollapsibleTrigger className="group flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-start hover:bg-muted/40">
        <span className="min-w-0 grow basis-40 text-sm font-semibold wrap-anywhere">
          {attempt.caseTitle}
        </span>
        <span className="text-xs text-muted-foreground">
          {metrics(attempt.candidate.cost, attempt.candidate.elapsedMs)}
        </span>
        <Badge size="sm" variant={hasFailed ? "error" : "secondary"}>
          {hasFailed
            ? t("Failed")
            : t("{0} correct / {1} incorrect", passing, attempt.checks.length - passing)}
        </Badge>
        <FoldChevron />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-3 border-t px-4 py-3">
          {attempt.candidate.failure !== null ? (
            <AttemptFailure
              title={t("Candidate failed")}
              measurement={attempt.candidate}
              requestedModel={attempt.model}
            />
          ) : (
            attempt.candidate.model && (
              <p className="text-xs text-muted-foreground wrap-anywhere">
                {attempt.candidate.model}
              </p>
            )
          )}
          {attempt.grader &&
            (attempt.grader.failure !== null ? (
              <AttemptFailure title={t("Grader failed")} measurement={attempt.grader} />
            ) : (
              <p className="text-xs text-muted-foreground">
                {t("Grading cost and time")} ·{" "}
                {metrics(attempt.grader.cost, attempt.grader.elapsedMs)}
              </p>
            ))}
          <Tabs defaultValue="checks">
            <TabsList className="self-start">
              <TabsTab className="flex-none" value="checks">
                {t("Checks")}
              </TabsTab>
              <TabsTab className="flex-none" value="candidate">
                {t("Transcript")}
              </TabsTab>
              {attempt.grader && (
                <TabsTab className="flex-none" value="grader">
                  {t("Grader transcript")}
                </TabsTab>
              )}
            </TabsList>
            <TabsPanel value="checks">
              {attempt.resultDescription && (
                <p className="mb-3 whitespace-pre-wrap text-sm">{attempt.resultDescription}</p>
              )}
              {attempt.checks.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t(
                    hasFailed
                      ? "No checks were recorded for this attempt."
                      : "No results recorded yet.",
                  )}
                </p>
              ) : (
                <BenchmarkChecks taskId={taskId} caseId={attempt.caseId} checks={attempt.checks} />
              )}
            </TabsPanel>
            <TabsPanel value="candidate">
              <Transcript runId={runId} attempt={attempt} kind="candidate" />
            </TabsPanel>
            {attempt.grader && (
              <TabsPanel value="grader">
                <Transcript runId={runId} attempt={attempt} kind="grader" />
              </TabsPanel>
            )}
          </Tabs>
        </div>
      </CollapsiblePanel>
    </Collapsible>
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
        {" · "}
        {metrics(measurement.cost, measurement.elapsedMs)}
      </p>
      {measurement.rootSessionId !== undefined && (
        <p className="text-xs text-muted-foreground wrap-anywhere">
          {t("Runner log reference: {0}", measurement.rootSessionId)}
        </p>
      )}
    </div>
  );
}

function Transcript({
  runId,
  attempt,
  kind,
}: {
  readonly runId: string;
  readonly attempt: Attempt;
  readonly kind: "candidate" | "grader";
}) {
  const t = useTranslation();
  const query = useApiQuery(
    transcriptQuery({
      runId,
      caseId: attempt.caseId,
      agentId: attempt.agentId,
      model: attempt.model,
      kind,
    }),
  );
  const transcript = query.data === null ? null : decodeTranscript(query.data);
  if (query.error) return <ErrorText text={query.error} />;
  if (query.isPending) return <p className="text-sm text-muted-foreground">{t("Loading…")}</p>;
  if (transcript?._tag !== "Some" || transcript.value.length === 0)
    return <p className="text-sm text-muted-foreground">{t("No transcript was recorded.")}</p>;
  return (
    <ol className="max-h-96 divide-y overflow-auto rounded-xl border bg-card text-sm">
      {transcript.value.map(({ sessionId, message }) => {
        if (message.type === "user")
          return (
            <li
              className="whitespace-pre-wrap wrap-break-word px-4 py-3"
              key={sessionId + message.id}
            >
              {message.text}
            </li>
          );
        if (message.type !== "assistant") return null;
        return (
          <li className="space-y-2 px-4 py-3" key={sessionId + message.id}>
            {message.content.map((part, index) => {
              if (part.type === "tool")
                return (
                  <div key={part.id} className="rounded-md border">
                    <Collapsible>
                      <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2 text-start text-xs">
                        <FoldChevron />
                        <span className="font-medium">{part.name}</span>
                        <span className="text-muted-foreground">{part.state.status}</span>
                      </CollapsibleTrigger>
                      <CollapsiblePanel>
                        <pre className="overflow-auto border-t px-3 py-2 text-xs whitespace-pre-wrap">
                          {JSON.stringify(part.state, null, 2)}
                        </pre>
                      </CollapsiblePanel>
                    </Collapsible>
                  </div>
                );
              if (part.type !== "text") return null;
              // oxlint-disable react/no-array-index-key -- The stored transcript cannot change.
              return (
                <p className="whitespace-pre-wrap wrap-break-word" key={`${message.id}-${index}`}>
                  {part.text}
                </p>
              );
              // oxlint-enable react/no-array-index-key
            })}
            {message.error && <ErrorText text={message.error.message} />}
          </li>
        );
      })}
    </ol>
  );
}
