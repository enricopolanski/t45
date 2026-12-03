import { useTranslation } from "~/i18n/locale";
import {
  isComplete,
  summarize,
  type Attempt,
  type BenchmarkRun,
} from "@t45/contracts/models/Benchmark";
import { BenchmarkTranscript } from "@t45/contracts/resources/Benchmarks";
import * as Schema from "effect/Schema";
import { ArrowLeftIcon, CalendarIcon, CircleStopIcon, PinIcon } from "lucide-react";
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

export function BenchmarkStatus({
  status,
  large = false,
}: {
  readonly status: BenchmarkRun["status"];
  readonly large?: boolean;
}) {
  const t = useTranslation();
  const { label, Icon, tone } =
    status === "interrupted"
      ? ({ label: "Interrupted", Icon: CircleStopIcon, tone: "text-muted-foreground" } as const)
      : RUN_STATUSES[status];
  return (
    <span role="img" aria-label={t(label)} className="flex shrink-0">
      <Icon aria-hidden className={`${large ? "size-6" : "size-4"} ${tone}`} />
    </span>
  );
}

export function BenchmarkResults({
  run,
  onBack,
  onPinned,
}: {
  readonly run: BenchmarkRun;
  readonly onBack: () => void;
  readonly onPinned: () => void;
}) {
  const t = useTranslation();
  const [cell, setCell] = useState<{ agentId: string; model: string } | null>(null);
  const [pinning, setPinning] = useState(false);
  const attempts = run.attempts.filter(
    ({ agentId, model }) => agentId === cell?.agentId && model === cell.model,
  );
  const canPin =
    run.mode === "graders" &&
    run.status === "completed" &&
    attempts.length === run.caseCount &&
    attempts.every(isComplete);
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
        <h2 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
          <BenchmarkStatus status={run.status} large />
          {run.taskTitle}
        </h2>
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
                  const caseLabel = t(
                    "{0} entirely correct · {1} failed",
                    score.entirelyCorrect,
                    score.failures,
                  );
                  const measured = metrics(score.cost, score.elapsedMs);
                  return (
                    <td key={model} className="p-1">
                      <Button
                        type="button"
                        variant={selected ? "secondary" : "ghost"}
                        className="h-auto w-full justify-start whitespace-normal text-start"
                        aria-pressed={selected}
                        aria-label={
                          results.length === 0
                            ? `${agent.name} · ${model}`
                            : `${agent.name} · ${model} · ${scoreLabel} · ${caseLabel} · ${measured}`
                        }
                        onClick={() => setCell({ agentId: agent.id, model })}
                      >
                        {results.length === 0 ? (
                          <span className="text-sm text-muted-foreground">–</span>
                        ) : (
                          <span className="flex flex-col gap-0.5 py-2">
                            <span>{scoreLabel}</span>
                            <span className="text-xs font-normal text-muted-foreground">
                              {caseLabel}
                            </span>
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
  attempt,
  defaultOpen,
}: {
  readonly runId: string;
  readonly attempt: Attempt;
  readonly defaultOpen: boolean;
}) {
  const t = useTranslation();
  const passing = attempt.checks.filter(({ isCorrect }) => isCorrect).length;
  return (
    <Collapsible defaultOpen={defaultOpen}>
      <CollapsibleTrigger className="group flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-start hover:bg-muted/40">
        <span className="min-w-0 grow basis-40 text-sm font-semibold wrap-anywhere">
          {attempt.caseTitle}
        </span>
        <span className="text-xs text-muted-foreground">
          {metrics(attempt.candidate.cost, attempt.candidate.elapsedMs)}
        </span>
        <Badge size="sm" variant={isComplete(attempt) ? "secondary" : "error"}>
          {isComplete(attempt)
            ? t("{0} correct / {1} incorrect", passing, attempt.checks.length - passing)
            : t("Failed")}
        </Badge>
        <FoldChevron />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-3 border-t px-4 py-3">
          {attempt.candidate.model && (
            <p className="text-xs text-muted-foreground">{attempt.candidate.model}</p>
          )}
          {attempt.candidate.failure && <ErrorText text={attempt.candidate.failure} />}
          {attempt.grader && (
            <>
              <p className="text-xs text-muted-foreground">
                {t("Grading cost and time")} ·{" "}
                {metrics(attempt.grader.cost, attempt.grader.elapsedMs)}
              </p>
              {attempt.grader.failure && <ErrorText text={attempt.grader.failure} />}
            </>
          )}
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
                <p className="text-sm text-muted-foreground">{t("No results recorded yet.")}</p>
              ) : (
                <ol className="divide-y rounded-xl border bg-card">
                  {attempt.checks.map((check) => (
                    <li key={check.label} className="flex flex-col gap-1 px-4 py-3 text-sm">
                      <p className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{check.label}</span>
                        <Badge size="sm" variant={check.isCorrect ? "success" : "error"}>
                          {t(check.isCorrect ? "Correct" : "Incorrect")}
                        </Badge>
                      </p>
                      <p className="whitespace-pre-wrap text-xs text-muted-foreground wrap-anywhere">
                        {check.detail}
                      </p>
                    </li>
                  ))}
                </ol>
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
    return <p className="text-sm text-muted-foreground">{t("No messages.")}</p>;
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
