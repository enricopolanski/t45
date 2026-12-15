import { type Message, useTranslation } from "~/i18n/locale";
import { useAtomValue } from "@effect/atom-react";
import { Chart, listChildren, type ProgramRef } from "@t45/contracts/models/Chart";
import type { Principal } from "@t45/contracts/models/Grant";
import {
  type ExecutionStatus,
  findChartProblems,
  findProtocolDialectProblems,
  isChartKind,
  type Program,
  type ProgramKind,
  ProgramProtocol,
  type TaskImplementation,
} from "@t45/contracts/models/Program";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { PencilIcon, PlayIcon, PlusIcon, SquareIcon } from "lucide-react";
import { Fragment, useEffect, useState } from "react";

import { useGuardedAction } from "../../hooks/useGuardedAction";
import { describeFailure } from "../../lib/failures";
import { randomUUID } from "../../lib/utils";
import { type ApiSuccess, api } from "../../rpc/api";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { ChartTree } from "../programs/ChartTree";
import { ExecutionNotice, executionWatch } from "../programs/ExecutionNotice";
import { JsonText } from "../programs/JsonText";
import { readValue, ValueField } from "../programs/ValueField";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { PersonPicker } from "../work/PersonPicker";
import { AutomationNavButton, AutomationSettingsLayout } from "./AutomationSettingsLayout";

type CatalogEntry = ApiSuccess<"programs.list">[number];
export type ProgramsSelection = {
  readonly programId?: string;
  readonly executionId?: string;
  readonly view?: "edit";
};

const catalog = apiQuery("programs.list")(undefined);
/** The catalog as last read: when it can't be read, the page itself says so. */
const lastReadCatalog = Atom.map(catalog, AsyncResult.value);
const programVersion = apiQuery("programs.version");
const programExecutions = apiQuery("programs.executions");
const executionHistory = apiQuery("programs.history");
/**
 * What a program reference of a chart starts, as publishing checks it: the catalog's program with
 * its head's protocol, or with that of another version the reference pins. Null when there is no
 * such program or version.
 */
const childProgram = Atom.family(({ program: programId, version }: ProgramRef) =>
  Atom.make((get) =>
    Effect.gen(function* () {
      const entries = yield* get.some(lastReadCatalog);
      const entry = entries.find(({ program }) => program.id === programId);
      if (entry === undefined) return null;
      if (version === undefined || version === entry.program.headVersion) return entry;
      return yield* get.result(programVersion({ programId, version })).pipe(
        Effect.map(({ protocol }) => ({ program: entry.program, protocol })),
        Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
      );
    }),
  ),
);
/** What each child of a chart starts, each read on its own so that none holds up the others. */
const childPrograms = Atom.family((refs: ReadonlyArray<ProgramRef>) =>
  Atom.make((get) => refs.map((ref) => get(childProgram(ref)))),
);

const KINDS: ReadonlyArray<readonly [ProgramKind, Message]> = [
  ["chart", "Charts"],
  ["task", "Tasks"],
  ["automation", "Automations"],
  ["workflow", "Workflows"],
  ["agent", "Agents"],
  ["script", "Scripts"],
];

const STATUSES = {
  running: { label: "Running", variant: "info" },
  closing: { label: "Stopping", variant: "secondary" },
  done: { label: "Done", variant: "success" },
  failed: { label: "Failed", variant: "error" },
  stopped: { label: "Stopped", variant: "secondary" },
} as const satisfies Record<ExecutionStatus, { readonly label: Message; readonly variant: string }>;

/** Why a ticket takes no event from here: each step command checks who sends it. */
const TICKET_EVENTS: Message =
  "Items take these events only from their steps, which check who sends each.";
/** Why a chart's child takes no event from here: callers would steer it around its chart. */
const CHART_CHILD_EVENTS: Message = "It takes events only from the chart that started it.";

/** The kinds admins write in the catalog itself; the others publish from their own settings. */
const NEW_PROGRAMS = [
  ["chart", "New chart program"],
  ["task", "New task program"],
] as const satisfies ReadonlyArray<readonly [ProgramKind, Message]>;
type AuthoredKind = (typeof NEW_PROGRAMS)[number][0];
const isAuthored = (kind: ProgramKind) => NEW_PROGRAMS.some(([authored]) => authored === kind);

/**
 * Every program an admin may run, by kind: publish and edit chart and task programs, start what
 * they may start, and follow, steer, stop and settle executions.
 */
export function ProgramsSettings({
  programId,
  executionId,
  view,
  onSelect,
}: ProgramsSelection & { readonly onSelect: (selection: ProgramsSelection) => void }) {
  const t = useTranslation();
  const entries = useApiQuery(catalog);
  const [newKind, setNewKind] = useState<AuthoredKind>("chart");
  const selected = entries.data?.find((entry) => entry.program.id === programId);
  const published = (program: Program) => {
    entries.refresh();
    onSelect({ programId: program.id });
  };
  return (
    <AutomationSettingsLayout
      label={t("Programs")}
      navigation={
        <>
          {NEW_PROGRAMS.map(([kind, label]) => (
            <AutomationNavButton
              key={kind}
              isCurrent={programId === undefined && executionId === undefined && kind === newKind}
              onSelect={() => {
                setNewKind(kind);
                onSelect({});
              }}
            >
              <PlusIcon aria-hidden className="size-4 shrink-0" />
              {t(label)}
            </AutomationNavButton>
          ))}
          {KINDS.map(([kind, label]) => {
            const ofKind = entries.data?.filter((entry) => entry.program.kind === kind) ?? [];
            return ofKind.length === 0 ? null : (
              <Fragment key={kind}>
                <h2 className="mt-3 px-2 text-xs leading-6 font-medium text-muted-foreground">
                  {t(label)}
                </h2>
                {ofKind.map(({ program }) => (
                  <AutomationNavButton
                    key={program.id}
                    isCurrent={program.id === programId}
                    onSelect={() => onSelect({ programId: program.id })}
                  >
                    <span className="min-w-0 wrap-anywhere">{program.name}</span>
                  </AutomationNavButton>
                ))}
              </Fragment>
            );
          })}
        </>
      }
    >
      <div className="flex max-w-3xl flex-col gap-5">
        {entries.error !== null && <ErrorText text={entries.error} />}
        {executionId !== undefined ? (
          <ExecutionPage key={executionId} executionId={executionId} onSelect={onSelect} />
        ) : programId === undefined ? (
          newKind === "task" ? (
            <TaskEditor key="new" initial={null} onPublished={published} />
          ) : (
            <ChartEditor key="new" initial={null} onPublished={published} />
          )
        ) : selected === undefined ? (
          // A program just published shows once the catalog is read again.
          entries.data === null || entries.isPending ? (
            <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
          ) : (
            <ErrorText text={t("That no longer exists.")} />
          )
        ) : view === "edit" && isAuthored(selected.program.kind) ? (
          <EditProgram
            key={programId}
            program={selected.program}
            onPublished={published}
            onCancel={() => onSelect({ programId })}
          />
        ) : (
          <ProgramPage key={programId} entry={selected} onSelect={onSelect} />
        )}
      </div>
    </AutomationSettingsLayout>
  );
}

const text = { type: "string" };
const EXAMPLE = {
  name: "",
  protocol: {
    input: text,
    events: { decide: text },
    emits: { submitted: text },
    output: text,
  } satisfies ProgramProtocol,
  chart: {
    initial: "reviewing",
    states: {
      reviewing: {
        entry: [{ type: "emit", event: "submitted", payload: { read: "input" } }],
        on: {
          decide: {
            target: "decided",
            actions: [
              { type: "assign", path: ["decision"], value: { read: "event", path: ["payload"] } },
            ],
          },
        },
      },
      decided: { type: "final" },
    },
    output: { read: "data", path: ["decision"] },
  } satisfies Chart,
};

const decodeProtocol = Schema.decodeUnknownResult(Schema.fromJsonString(ProgramProtocol), {
  onExcessProperty: "error",
});
const decodeChart = Schema.decodeUnknownResult(Schema.fromJsonString(Chart), {
  onExcessProperty: "error",
});
const readProtocol = (written: string) =>
  Result.mapError(decodeProtocol(written), (issue) => issue.toString());
const readChart = (written: string) =>
  Result.mapError(decodeChart(written), (issue) => issue.toString());

/** A chart or task program's head version, in its editor. */
function EditProgram({
  program,
  onPublished,
  onCancel,
}: {
  readonly program: Program;
  readonly onPublished: (program: Program) => void;
  readonly onCancel: () => void;
}) {
  const t = useTranslation();
  const head = useApiQuery(programVersion({ programId: program.id }));
  if (head.error !== null) return <ErrorText text={head.error} />;
  if (head.data === null) return <p className="text-sm text-muted-foreground">{t("Loading…")}</p>;
  const { protocol, implementation } = head.data;
  const editing = { programId: program.id, onPublished, onCancel };
  if (implementation.kind === "chart")
    return (
      <ChartEditor
        {...editing}
        initial={{ name: program.name, protocol, chart: implementation.chart }}
      />
    );
  if (implementation.kind === "task")
    return <TaskEditor {...editing} initial={{ name: program.name, protocol, implementation }} />;
  return <ErrorText text={t("That no longer exists.")} />;
}

/** A chart program's name, protocol and chart, checked as the server checks them on publish. */
function ChartEditor({
  programId,
  initial,
  onPublished,
  onCancel,
}: {
  readonly programId?: string;
  /** Null starts from an example. */
  readonly initial: {
    readonly name: string;
    readonly protocol: ProgramProtocol;
    readonly chart: Chart;
  } | null;
  readonly onPublished: (program: Program) => void;
  readonly onCancel?: () => void;
}) {
  const t = useTranslation();
  const { isBusy, act } = useGuardedAction();
  const start = initial ?? EXAMPLE;
  const [name, setName] = useState(start.name);
  const [protocolText, setProtocolText] = useState(JSON.stringify(start.protocol, null, 2));
  const [chartText, setChartText] = useState(JSON.stringify(start.chart, null, 2));
  const protocol = readProtocol(protocolText);
  const chart = readChart(chartText);
  const childRefs = Result.isSuccess(chart)
    ? listChildren(chart.success).map(({ child }) => child.program)
    : [];
  const childReads = useAtomValue(childPrograms(childRefs));
  // What each reference starts; undefined while that loads or can't be read, so it never reads as
  // missing.
  const started = childReads.map((read) => AsyncResult.getOrElse(read, () => undefined));
  const failedRead = childReads.find(AsyncResult.isFailure);
  const problems =
    Result.isSuccess(protocol) && Result.isSuccess(chart)
      ? findChartProblems(
          chart.success,
          protocol.success,
          (ref) => started[childRefs.findIndex(Equal.equals(ref))],
        )
      : [];
  return (
    <Fieldset disabled={isBusy}>
      <header>
        <h2 className="text-2xl font-semibold tracking-tight">
          {initial === null ? t("New chart program") : initial.name}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t(
            "Each start runs the chart with what its caller passes. Publishing makes a new version: running executions keep theirs.",
          )}
        </p>
      </header>
      <Field label={t("Name")}>
        <Input maxLength={200} value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Field
        label={t("Protocol")}
        description={t(
          "What callers pass to start it, send and hear while it runs, and get back, as JSON Schema.",
        )}
      >
        <Textarea
          spellCheck={false}
          value={protocolText}
          onChange={(event) => setProtocolText(event.target.value)}
        />
        {Result.isFailure(protocol) && <ErrorText text={protocol.failure} />}
      </Field>
      <Field label={t("Chart")}>
        <Textarea
          spellCheck={false}
          value={chartText}
          onChange={(event) => setChartText(event.target.value)}
        />
        {Result.isFailure(chart) && <ErrorText text={chart.failure} />}
      </Field>
      {failedRead !== undefined && <ErrorText text={describeFailure(failedRead.cause)} />}
      {problems.length > 0 && (
        <ErrorText text={problems.map(({ path, problem }) => `${path}: ${problem}`).join("\n")} />
      )}
      {Result.isSuccess(chart) && problems.length === 0 && (
        <ChartTree chart={chart.success} value={null} />
      )}
      <div className="flex gap-2">
        <Button
          disabled={
            name.trim() === "" ||
            Result.isFailure(protocol) ||
            Result.isFailure(chart) ||
            started.includes(undefined) ||
            problems.length > 0
          }
          onClick={() => {
            if (Result.isFailure(protocol) || Result.isFailure(chart)) return;
            void act(t("Couldn't publish the program"), async () =>
              onPublished(
                await api("programs.publish", {
                  ...(programId === undefined ? {} : { programId }),
                  name: name.trim(),
                  protocol: protocol.success,
                  implementation: { kind: "chart", chart: chart.success },
                }),
              ),
            );
          }}
        >
          {t("Publish")}
        </Button>
        {onCancel !== undefined && (
          <Button variant="outline" onClick={onCancel}>
            {t("Cancel")}
          </Button>
        )}
      </div>
    </Fieldset>
  );
}

const TASK_PROTOCOL = {
  input: text,
  events: {},
  emits: {},
  output: text,
} satisfies ProgramProtocol;

/**
 * A person's task program: who does it, what they're asked, and what its callers pass and its
 * assignee returns, checked as the server checks them on publish.
 */
function TaskEditor({
  programId,
  initial,
  onPublished,
  onCancel,
}: {
  readonly programId?: string;
  /** Null starts from an example. */
  readonly initial: {
    readonly name: string;
    readonly protocol: ProgramProtocol;
    readonly implementation: TaskImplementation;
  } | null;
  readonly onPublished: (program: Program) => void;
  readonly onCancel?: () => void;
}) {
  const t = useTranslation();
  const { isBusy, act } = useGuardedAction();
  const [name, setName] = useState(initial?.name ?? "");
  const [assigneeUserId, setAssigneeUserId] = useState(
    initial?.implementation.assigneeUserId ?? null,
  );
  const [instructions, setInstructions] = useState(initial?.implementation.instructions ?? "");
  const [protocolText, setProtocolText] = useState(
    JSON.stringify(initial?.protocol ?? TASK_PROTOCOL, null, 2),
  );
  const protocol = readProtocol(protocolText);
  const problems = Result.isSuccess(protocol) ? findProtocolDialectProblems(protocol.success) : [];
  return (
    <Fieldset disabled={isBusy}>
      <header>
        <h2 className="text-2xl font-semibold tracking-tight">
          {initial === null ? t("New task program") : initial.name}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t(
            "Each start waits among its assignee's tasks until they complete it with its output. Publishing makes a new version: running tasks keep theirs.",
          )}
        </p>
      </header>
      <Field label={t("Name")}>
        <Input maxLength={200} value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Field label={t("Assignee")}>
        <PersonPicker
          aria-label={t("Assignee")}
          value={assigneeUserId}
          onChange={setAssigneeUserId}
          placeholder={t("Choose an assignee")}
        />
      </Field>
      <Field label={t("Instructions for the assignee")}>
        <Textarea value={instructions} onChange={(event) => setInstructions(event.target.value)} />
      </Field>
      <Field
        label={t("Protocol")}
        description={t(
          "What callers pass to start it and what its assignee returns, as JSON Schema.",
        )}
      >
        <Textarea
          spellCheck={false}
          value={protocolText}
          onChange={(event) => setProtocolText(event.target.value)}
        />
        {Result.isFailure(protocol) && <ErrorText text={protocol.failure} />}
      </Field>
      {problems.length > 0 && (
        <ErrorText text={problems.map(({ path, problem }) => `${path}: ${problem}`).join("\n")} />
      )}
      <div className="flex gap-2">
        <Button
          disabled={
            name.trim() === "" ||
            assigneeUserId === null ||
            Result.isFailure(protocol) ||
            problems.length > 0
          }
          onClick={() => {
            if (assigneeUserId === null || Result.isFailure(protocol)) return;
            void act(t("Couldn't publish the program"), async () =>
              onPublished(
                await api("programs.publish", {
                  ...(programId === undefined ? {} : { programId }),
                  name: name.trim(),
                  protocol: protocol.success,
                  implementation: {
                    kind: "task",
                    assigneeUserId,
                    instructions: instructions.trim(),
                  },
                }),
              ),
            );
          }}
        >
          {t("Publish")}
        </Button>
        {onCancel !== undefined && (
          <Button variant="outline" onClick={onCancel}>
            {t("Cancel")}
          </Button>
        )}
      </div>
    </Fieldset>
  );
}

/** A program: its protocol, a start when the admin may start it, and its latest executions. */
function ProgramPage({
  entry,
  onSelect,
}: {
  readonly entry: CatalogEntry;
  readonly onSelect: (selection: ProgramsSelection) => void;
}) {
  const t = useTranslation();
  const { isBusy, act } = useGuardedAction();
  const { program, protocol, mayStart } = entry;
  const programId = program.id;
  const executions = useApiQuery(programExecutions({ programId }));
  const refreshExecutions = executions.refresh;
  // Executions start and end while the page is away: it reads them again whenever it opens.
  useEffect(refreshExecutions, [refreshExecutions]);
  const [inputText, setInputText] = useState("");
  const input = readValue(protocol.input, inputText);
  return (
    <>
      <header className="flex flex-wrap items-start gap-3">
        <div className="me-auto min-w-0">
          <h2 className="text-2xl font-semibold tracking-tight wrap-anywhere">{program.name}</h2>
          <code className="text-xs text-muted-foreground wrap-anywhere">
            {`${programId} · v${program.headVersion}`}
          </code>
        </div>
        {isAuthored(program.kind) && (
          <Button variant="outline" onClick={() => onSelect({ programId, view: "edit" })}>
            <PencilIcon />
            {t("Edit")}
          </Button>
        )}
      </header>
      <details className="rounded-lg border p-3 text-sm">
        <summary className="cursor-pointer font-medium">{t("Protocol")}</summary>
        <JsonText value={protocol} />
      </details>
      {program.kind === "workflow" && (
        <p className="text-sm text-muted-foreground">{t(TICKET_EVENTS)}</p>
      )}
      {mayStart ? (
        <Fieldset disabled={isBusy}>
          <ValueField
            label={t("Input")}
            schema={protocol.input}
            text={inputText}
            onText={setInputText}
          />
          <Button
            className="self-start"
            disabled={Result.isFailure(input)}
            onClick={() => {
              if (Result.isFailure(input)) return;
              void act(t("Couldn't start the program"), async () => {
                const { executionId } = await api("programs.start", {
                  programId,
                  input: input.success,
                  commandId: randomUUID(),
                });
                onSelect({ programId, executionId });
              });
            }}
          >
            <PlayIcon />
            {t("Start")}
          </Button>
        </Fieldset>
      ) : (
        <p className="text-sm text-muted-foreground">
          {t("It starts from where it's used, not from here.")}
        </p>
      )}
      <section aria-label={t("Executions")} className="flex flex-col gap-2">
        <h3 className="font-medium">{t("Executions")}</h3>
        {executions.error !== null && <ErrorText text={executions.error} />}
        {executions.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">{t("No executions yet.")}</p>
        )}
        <ul className="flex flex-col divide-y rounded-lg border">
          {executions.data?.map((execution) => (
            <li key={execution.id}>
              <button
                type="button"
                className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-start text-sm hover:bg-accent/60"
                onClick={() => onSelect({ programId, executionId: execution.id })}
              >
                <StatusBadge status={execution.status} />
                <span className="text-muted-foreground">
                  {formatDayAwareTimestamp(execution.createdAt)}
                </span>
                <code className="ms-auto text-xs text-muted-foreground wrap-anywhere">
                  {execution.id}
                </code>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/** One execution as it runs: where its chart stands, what it said and heard, and its controls. */
function ExecutionPage({
  executionId,
  onSelect,
}: {
  readonly executionId: string;
  readonly onSelect: (selection: ProgramsSelection) => void;
}) {
  const t = useTranslation();
  const { isBusy, act } = useGuardedAction();
  const watched = useApiQuery(executionWatch({ executionId }));
  const view = watched.data;
  const version = useApiQuery(
    view === null
      ? null
      : programVersion({ programId: view.execution.programId, version: view.execution.version }),
  );
  const history = useApiQuery(executionHistory({ executionId, afterSeq: 0 }));
  const refreshHistory = history.refresh;
  // Each change to the execution may have added to its history.
  useEffect(refreshHistory, [view, refreshHistory]);
  if (watched.error !== null) return <ErrorText text={watched.error} />;
  if (view === null) return <p className="text-sm text-muted-foreground">{t("Loading…")}</p>;
  const { execution, mayControl, hasChartParent } = view;
  const { parentId } = execution;
  const isRunning = execution.status === "running";
  const implementation = version.data?.implementation;
  return (
    <>
      <header className="flex flex-wrap items-start gap-3">
        <div className="me-auto min-w-0">
          <h2 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <StatusBadge status={execution.status} />
            <button
              type="button"
              className="wrap-anywhere hover:underline"
              onClick={() => onSelect({ programId: execution.programId })}
            >
              {execution.programId}
            </button>
          </h2>
          <code className="text-xs text-muted-foreground wrap-anywhere">
            {`${execution.id} · v${execution.version} · ${formatDayAwareTimestamp(execution.createdAt)}`}
          </code>
        </div>
        {/* Stopping a ticket cancels it, which only its project's admins do, on the ticket itself. */}
        {isRunning && mayControl && parentId === null && execution.kind !== "workflow" && (
          <Button
            variant="outline"
            disabled={isBusy}
            onClick={() =>
              void act(t("Couldn't stop it"), () =>
                api("programs.stop", { executionId, commandId: randomUUID() }),
              )
            }
          >
            <SquareIcon />
            {t("Stop")}
          </Button>
        )}
      </header>
      <ExecutionNotice executionId={executionId} />
      {parentId !== null && (
        <Button
          variant="link"
          className="self-start"
          onClick={() => onSelect({ executionId: parentId })}
        >
          {t("Started by {0}", parentId)}
        </Button>
      )}
      {execution.failure !== null && <ErrorText text={execution.failure.message} />}
      {execution.output !== null && (
        <section aria-label={t("Output")} className="flex flex-col gap-1 text-sm">
          <h3 className="font-medium">{t("Output")}</h3>
          <JsonText value={execution.output} />
        </section>
      )}
      {implementation?.kind === "automation" ||
      implementation?.kind === "chart" ||
      implementation?.kind === "workflow" ? (
        <ChartTree chart={implementation.chart} value={execution.value} />
      ) : null}
      {Object.keys(execution.children).length > 0 && (
        <section aria-label={t("Running children")} className="flex flex-col gap-1 text-sm">
          <h3 className="font-medium">{t("Running children")}</h3>
          {Object.entries(execution.children).map(([slot, childId]) => (
            <Button
              key={slot}
              variant="link"
              className="self-start"
              onClick={() => onSelect({ executionId: childId })}
            >
              {`${slot}: ${childId}`}
            </Button>
          ))}
        </section>
      )}
      {isRunning &&
        version.data !== null &&
        (execution.kind === "workflow" ? (
          <p className="text-sm text-muted-foreground">{t(TICKET_EVENTS)}</p>
        ) : isChartKind(execution.kind) && hasChartParent ? (
          <p className="text-sm text-muted-foreground">{t(CHART_CHILD_EVENTS)}</p>
        ) : (
          <SendEvent
            executionId={executionId}
            events={version.data.protocol.events}
            isBusy={isBusy}
            act={act}
          />
        ))}
      <details className="rounded-lg border p-3 text-sm">
        <summary className="cursor-pointer font-medium">{t("Input")}</summary>
        <JsonText value={execution.input} />
      </details>
      <section aria-label={t("History")} className="flex flex-col gap-2">
        <h3 className="font-medium">{t("History")}</h3>
        {history.error !== null && <ErrorText text={history.error} />}
        <ol className="flex flex-col divide-y rounded-lg border text-sm">
          {history.data?.map((entry) => (
            <li key={entry.seq} className="flex flex-col gap-1 px-3 py-2">
              <span className="flex flex-wrap items-center gap-2">
                <Badge size="sm" variant="outline">
                  {entry.type}
                </Badge>
                <span className="font-medium wrap-anywhere">{entry.name}</span>
                {entry.sender != null && (
                  <code className="font-mono text-xs text-muted-foreground wrap-anywhere">
                    {senderText(entry.sender)}
                  </code>
                )}
                <span className="ms-auto text-xs text-muted-foreground">
                  {formatDayAwareTimestamp(entry.at)}
                </span>
              </span>
              {entry.payload !== null && <JsonText value={entry.payload} />}
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}

/** An event its protocol takes, written as its schema asks. */
function SendEvent({
  executionId,
  events,
  isBusy,
  act,
}: {
  readonly executionId: string;
  readonly events: ProgramProtocol["events"];
  readonly isBusy: boolean;
  readonly act: (title: string, work: () => Promise<unknown>) => Promise<void>;
}) {
  const t = useTranslation();
  const names = Object.keys(events);
  const [type, setType] = useState(names[0]);
  const [payloadText, setPayloadText] = useState("");
  const [unhandled, setUnhandled] = useState<string | null>(null);
  if (type === undefined) return null;
  const payload = readValue(events[type], payloadText);
  return (
    <Fieldset disabled={isBusy}>
      <Field label={t("Event")}>
        <Select
          value={type}
          onValueChange={(name) => {
            if (name !== null) setType(name);
          }}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {names.map((name) => (
              <SelectItem key={name} value={name}>
                {name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </Field>
      <ValueField
        label={t("Payload")}
        schema={events[type]}
        text={payloadText}
        onText={setPayloadText}
      />
      <Button
        className="self-start"
        disabled={Result.isFailure(payload)}
        onClick={() => {
          if (Result.isFailure(payload)) return;
          void act(t("Couldn't send the event"), async () => {
            const disposition = await api("programs.send", {
              executionId,
              event: { type, payload: payload.success },
              commandId: randomUUID(),
            });
            setUnhandled(disposition === "unhandled" ? type : null);
            if (disposition === "applied") setPayloadText("");
          });
        }}
      >
        {t("Send")}
      </Button>
      {unhandled !== null && (
        <ErrorText text={t("It takes no {0} event in the state it is in.", unhandled)} />
      )}
    </Fieldset>
  );
}

function StatusBadge({ status }: { readonly status: ExecutionStatus }) {
  const t = useTranslation();
  const { label, variant } = STATUSES[status];
  return <Badge variant={variant}>{t(label)}</Badge>;
}

/** Who sent what a history entry records, initiator first, by the ids they act under. */
const senderText = (sender: ReadonlyArray<Principal>) =>
  sender
    .map((principal) =>
      principal.kind === "program"
        ? `program:${principal.id} v${principal.version}`
        : `${principal.kind}:${principal.id}`,
    )
    .join(" → ");
