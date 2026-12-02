import { useTranslation } from "~/i18n/locale";
import { canUse } from "@t45/contracts/models/Agent";
import {
  BenchmarkTask,
  isComplete,
  summarize,
  type Attempt,
  type BenchmarkRun,
  type Mode,
} from "@t45/contracts/models/Benchmark";
import { BenchmarkTranscript } from "@t45/contracts/resources/Benchmarks";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useState } from "react";

import { describeFailure, errorMessage } from "../lib/failures";
import { api } from "../rpc/api";
import { agentsList } from "../state/agents";
import { appAtomRegistry } from "../state/atomRegistry";
import { apiQuery, apiWatch, useApiQuery } from "../state/rpc";
import { useSession } from "../state/session";
import { SettingsEmpty, SettingsPageContainer } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Field } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { ErrorText } from "../components/ui/error-text";

const inventoryQuery = apiQuery("benchmarks.inventory")(undefined);
const modelsQuery = apiQuery("agents.listModels")(undefined);
const transcriptQuery = apiQuery("benchmarks.transcript");
const decodeTranscript = Schema.decodeOption(BenchmarkTranscript);
const runsQuery = apiWatch("benchmarks.watchRuns", { idleTtlMs: 0 })(undefined);
const readTask = Schema.decodeUnknownSync(Schema.fromJsonString(BenchmarkTask));
const money = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

function AutomationBenchmarks() {
  const t = useTranslation();
  const inventory = useApiQuery(inventoryQuery);
  const runs = useApiQuery(runsQuery);
  const agents = useApiQuery(agentsList).data ?? [];
  const models = useApiQuery(modelsQuery).data;
  const session = useSession();
  const [taskId, setTaskId] = useState("");
  const [mode, setMode] = useState<Mode>("candidates");
  const [caseId, setCaseId] = useState("");
  const [agentIds, setAgentIds] = useState<ReadonlyArray<string>>([]);
  const [selectedModels, setSelectedModels] = useState<ReadonlyArray<string>>([]);
  const [runId, setRunId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const task = inventory.data?.tasks.find(({ id }) => id === taskId) ?? inventory.data?.tasks[0];
  const run = runs.data?.find(({ id }) => id === runId) ?? runs.data?.[0];
  const selectedMode = task?.samples.length ? mode : "candidates";
  const ready = task?.cases.filter(({ isReady }) => isReady) ?? [];
  const caseCount =
    selectedMode === "graders" ? (task?.samples.length ?? 0) : caseId === "" ? ready.length : 1;
  const planned = caseCount * agentIds.length * selectedModels.length;
  const needsGrader = selectedMode === "candidates" && Boolean(task?.samples.length);
  const perform = async (action: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await action();
    } catch (failure) {
      setError(describeFailure(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsPageContainer>
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-5">
        <h1 className="text-xl font-semibold">{t("Benchmarks")}</h1>
        {inventory.error ? <ErrorText text={inventory.error} /> : null}
        {runs.error ? <ErrorText text={runs.error} /> : null}
        {error === null ? null : <ErrorText text={error} />}
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (task === undefined || !agentIds.length || !selectedModels.length) return;
            void perform(async () => {
              const id = await api("benchmarks.start", {
                taskId: task.id,
                mode: selectedMode,
                caseIds: selectedMode === "graders" || caseId === "" ? null : [caseId],
                agentIds: [agentIds[0]!, ...agentIds.slice(1)],
                models: [selectedModels[0]!, ...selectedModels.slice(1)],
              });
              setRunId(id);
            });
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t("Benchmark task")}>
              <select
                className="rounded-md border bg-background p-2"
                aria-label={t("Benchmark task")}
                value={task?.id ?? ""}
                onChange={(event) => {
                  setTaskId(event.target.value);
                  setCaseId("");
                  setMode("candidates");
                }}
              >
                {inventory.data?.tasks.map(({ id, title }) => (
                  <option key={id} value={id}>
                    {title}
                  </option>
                ))}
              </select>
            </Field>
            {task?.samples.length ? (
              <Field label={t("Comparison")}>
                <select
                  className="rounded-md border bg-background p-2"
                  aria-label={t("Comparison")}
                  value={selectedMode}
                  onChange={(event) =>
                    setMode(event.target.value === "graders" ? "graders" : "candidates")
                  }
                >
                  <option value="candidates">{t("Candidates")}</option>
                  <option value="graders">{t("Graders")}</option>
                </select>
              </Field>
            ) : null}
            {selectedMode === "candidates" ? (
              <Field label={t("Benchmark cases")}>
                <select
                  className="rounded-md border bg-background p-2"
                  aria-label={t("Benchmark cases")}
                  value={caseId}
                  onChange={(event) => setCaseId(event.target.value)}
                >
                  <option value="">{t("All ready cases")}</option>
                  {task?.cases.map(({ id, title, isReady }) => (
                    <option key={id} value={id} disabled={!isReady}>
                      {isReady ? title : t("{0} (reference needed)", title)}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}
            <Field label={t("Agents")}>
              <select
                multiple
                size={5}
                className="rounded-md border bg-background p-2"
                aria-label={t("Agents")}
                value={agentIds}
                onChange={(event) =>
                  setAgentIds(Array.from(event.target.selectedOptions, ({ value }) => value))
                }
              >
                {agents
                  .filter(
                    (agent) =>
                      agent.status === "active" &&
                      session !== null &&
                      canUse(agent, session.userId),
                  )
                  .map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label={t("Models and efforts")}>
              <select
                multiple
                size={5}
                className="rounded-md border bg-background p-2"
                aria-label={t("Models and efforts")}
                value={selectedModels}
                onChange={(event) =>
                  setSelectedModels(Array.from(event.target.selectedOptions, ({ value }) => value))
                }
              >
                {models?.models.map((model) => (
                  <optgroup key={model.slug} label={model.name}>
                    <option value={model.slug}>{t("Model's default")}</option>
                    {model.efforts.map((effort) => (
                      <option key={effort} value={`${model.slug}#${effort}`}>
                        {effort}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </Field>
          </div>
          {models?.reason ? <ErrorText text={models.reason} /> : null}
          {needsGrader &&
            (task?.pinnedGrader ? (
              <p>{t("Grader: {0} · {1}", task.pinnedGrader.name, task.pinnedGrader.model)}</p>
            ) : (
              <p>{t("Benchmark the graders and pin one before scoring candidates.")}</p>
            ))}
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              disabled={busy || planned === 0 || (needsGrader && task?.pinnedGrader === null)}
            >
              {t("Run benchmark")}
            </Button>
            <span className="text-sm text-muted-foreground">
              {t("{0} runs · {1} grading runs", planned, needsGrader ? planned : 0)}
            </span>
          </div>
        </form>

        {run === undefined ? (
          <SettingsEmpty>{t("No benchmarks yet.")}</SettingsEmpty>
        ) : (
          <section className="flex flex-col gap-3">
            <Field label={t("Benchmark comparison")}>
              <select
                className="rounded-md border bg-background p-2"
                aria-label={t("Benchmark comparison")}
                value={run.id}
                onChange={(event) => setRunId(event.target.value)}
              >
                {runs.data?.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.taskTitle} · {row.startedAt.toString()} ·{" "}
                    {t(row.mode === "graders" ? "Graders" : "Candidates")}
                  </option>
                ))}
              </select>
            </Field>
            <p className="text-sm">
              {t(
                "{0} of {1} attempts recorded",
                run.attempts.length,
                run.caseCount * run.agents.length * run.models.length,
              )}{" "}
              ·{" "}
              {t(
                run.status === "completed"
                  ? "Completed"
                  : run.status === "running"
                    ? "Running"
                    : "Interrupted",
              )}
            </p>
            <Matrix
              key={run.id}
              run={run}
              onPin={(agentId, model) => {
                void perform(async () => {
                  await api("benchmarks.pinGrader", { runId: run.id, agentId, model });
                  appAtomRegistry.refresh(inventoryQuery);
                  setTaskId(run.taskId);
                });
              }}
              busy={busy}
            />
          </section>
        )}

        <section className="grid gap-3">
          <h2 className="font-semibold">{t("Import a benchmark task")}</h2>
          <Field label={t("Task definition (JSON)")}>
            <Input
              type="file"
              accept=".json,application/json"
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file === undefined) return;
                void perform(async () => {
                  const contents = await file.text();
                  let definition;
                  try {
                    definition = readTask(contents);
                  } catch (failure) {
                    setError(errorMessage(failure, t("Invalid benchmark task.")));
                    return;
                  }
                  await api("benchmarks.saveTask", definition);
                  appAtomRegistry.refresh(inventoryQuery);
                  setTaskId(definition.id);
                  setMode("candidates");
                  setCaseId("");
                });
              }}
            />
          </Field>
        </section>

        {inventory.data?.historicalRuns.length ? (
          <details className="rounded-md border p-3">
            <summary className="cursor-pointer font-medium">
              {t("Historical automation runs")}
            </summary>
            <ul className="mt-2 divide-y">
              {inventory.data.historicalRuns.map((row) => (
                <li key={row.chatId} className="flex flex-wrap justify-between gap-2 py-2 text-sm">
                  <Link
                    to="/settings/automations/runs/$chatId"
                    params={{ chatId: row.chatId }}
                    className="underline"
                  >
                    {row.name} · {row.chatId}
                  </Link>
                  <span>{row.caseTitle ?? t("Reference needed")}</span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>
    </SettingsPageContainer>
  );
}

function Matrix({
  run,
  onPin,
  busy,
}: {
  readonly run: BenchmarkRun;
  readonly onPin: (agentId: string, model: string) => void;
  readonly busy: boolean;
}) {
  const t = useTranslation();
  const [cell, setCell] = useState<{ agentId: string; model: string } | null>(null);
  const attempts = run.attempts.filter(
    ({ agentId, model }) => agentId === cell?.agentId && model === cell.model,
  );
  return (
    <>
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full divide-y text-sm">
          <thead className="bg-muted/40">
            <tr>
              <th scope="col" className="p-3 text-start">
                {t("Agent")}
              </th>
              {run.models.map((model) => (
                <th scope="col" className="p-3 text-start" key={model}>
                  {model}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {run.agents.map((agent) => (
              <tr key={agent.id}>
                <th scope="row" className="p-3 text-start">
                  {agent.name}
                </th>
                {run.models.map((model) => {
                  const cellAttempts = run.attempts.filter(
                    (attempt) => attempt.agentId === agent.id && attempt.model === model,
                  );
                  const result = summarize(cellAttempts);
                  return (
                    <td key={model} className="p-2">
                      <Button
                        variant="ghost"
                        type="button"
                        className="h-auto min-w-48 flex-col items-start text-start"
                        onClick={() => setCell({ agentId: agent.id, model })}
                      >
                        <span>
                          {t("{0} correct / {1} incorrect", result.correct, result.incorrect)}
                        </span>
                        <span className="text-muted-foreground">
                          {t(
                            "{0} entirely correct · {1} failed",
                            result.entirelyCorrect,
                            result.failures,
                          )}
                        </span>
                        <span>
                          {money.format(result.cost)} · {(result.elapsedMs / 1000).toFixed(2)} s
                        </span>
                      </Button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {cell === null ? null : (
        <section className="grid gap-3">
          <h3 className="font-semibold">
            {run.agents.find(({ id }) => id === cell.agentId)?.name} · {cell.model}
          </h3>
          {run.mode === "graders" &&
          run.status === "completed" &&
          attempts.length === run.caseCount &&
          attempts.every(isComplete) ? (
            <Button
              className="w-fit"
              type="button"
              disabled={busy}
              onClick={() => onPin(cell.agentId, cell.model)}
            >
              {t("Pin this grader")}
            </Button>
          ) : null}
          {attempts.map((attempt) => (
            <AttemptDetails key={attempt.caseId} runId={run.id} attempt={attempt} />
          ))}
        </section>
      )}
    </>
  );
}

function AttemptDetails({ runId, attempt }: { readonly runId: string; readonly attempt: Attempt }) {
  const t = useTranslation();
  return (
    <article className="grid gap-2 rounded-md border p-3 text-sm">
      <h4 className="font-medium">{attempt.caseTitle}</h4>
      <p>
        {attempt.candidate.model ?? "—"} · {money.format(attempt.candidate.cost)} ·{" "}
        {(attempt.candidate.elapsedMs / 1000).toFixed(2)} s
      </p>
      {attempt.candidate.failure === null ? null : <ErrorText text={attempt.candidate.failure} />}
      {attempt.grader ? (
        <>
          <p>
            {t("Grading cost and time")} · {money.format(attempt.grader.cost)} ·{" "}
            {(attempt.grader.elapsedMs / 1000).toFixed(2)} s
          </p>
          {attempt.grader.failure === null ? null : <ErrorText text={attempt.grader.failure} />}
        </>
      ) : null}
      <ul className="space-y-2">
        {attempt.checks.map((check) => (
          <li key={check.label}>
            <strong>
              {check.isCorrect ? t("Correct") : t("Incorrect")} · {check.label}
            </strong>
            <p className="whitespace-pre-wrap break-words text-muted-foreground">{check.detail}</p>
          </li>
        ))}
      </ul>
      <Transcript runId={runId} attempt={attempt} kind="candidate" />
      {attempt.grader ? <Transcript runId={runId} attempt={attempt} kind="grader" /> : null}
    </article>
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
  const [isOpen, setOpen] = useState(false);
  const data = useApiQuery(
    isOpen
      ? transcriptQuery({
          runId,
          caseId: attempt.caseId,
          agentId: attempt.agentId,
          model: attempt.model,
          kind,
        })
      : null,
  );
  const transcript = data.data === null ? null : decodeTranscript(data.data);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer">
        {t(kind === "candidate" ? "Transcript" : "Grader transcript")}
      </summary>
      {data.error === null ? null : <ErrorText text={data.error} />}
      {data.isPending ? <p>{t("Loading…")}</p> : null}
      {transcript?._tag === "Some" ? (
        <ol className="max-h-96 space-y-3 overflow-auto rounded-md border p-3">
          {transcript.value.map(({ sessionId, message }) => {
            if (message.type === "user")
              return (
                <li className="whitespace-pre-wrap wrap-break-word" key={sessionId + message.id}>
                  {message.text}
                </li>
              );
            if (message.type !== "assistant") return null;
            return (
              <li className="border-t pt-2" key={sessionId + message.id}>
                {message.content.map((part, index) => {
                  if (part.type === "tool")
                    return (
                      <details key={part.id}>
                        <summary className="cursor-pointer">
                          {part.name} · {part.state.status}
                        </summary>
                        <pre className="overflow-auto whitespace-pre-wrap">
                          {JSON.stringify(part.state, null, 2)}
                        </pre>
                      </details>
                    );
                  if (part.type !== "text") return null;
                  // oxlint-disable react/no-array-index-key -- The stored transcript cannot change.
                  return (
                    <p
                      className="whitespace-pre-wrap wrap-break-word"
                      key={`${message.id}-${index}`}
                    >
                      {part.text}
                    </p>
                  );
                  // oxlint-enable react/no-array-index-key
                })}
                {message.error === undefined ? null : <ErrorText text={message.error.message} />}
              </li>
            );
          })}
        </ol>
      ) : null}
    </details>
  );
}

export const Route = createFileRoute("/settings/automations/benchmarks")({
  component: AutomationBenchmarks,
});
