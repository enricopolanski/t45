import { useTranslation } from "~/i18n/locale";
import { type Program, ProgramChart, ProgramProtocol } from "@t45/contracts/models/Program";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { PlayIcon, PlusIcon, SquareIcon, WorkflowIcon } from "lucide-react";
import { useState } from "react";

import { api } from "../../rpc/api";
import { programsList } from "../../state/agents";
import { apiWatch, useApiQuery } from "../../state/rpc";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import {
  MessageData,
  ProgramResult,
  programStatuses,
  readMessageData,
} from "../work/ProgramResult";
import { AutomationNavButton, AutomationSettingsLayout } from "./AutomationSettingsLayout";
import { useAutomationAction } from "./useAutomationAction";

const executionQuery = apiWatch("programs.watchExecution", { idleTtlMs: 15_000 });
type Selection = { readonly programId?: string; readonly executionId?: string };

export function ProgramsSettings({
  programId,
  executionId,
  onSelect,
}: Selection & { readonly onSelect: (selection: Selection) => void }) {
  const t = useTranslation();
  const programs = useApiQuery(programsList);
  const selected = programs.data?.find(({ id }) => id === programId);
  return (
    <AutomationSettingsLayout
      label={t("Programs")}
      navigation={
        <>
          <AutomationNavButton isCurrent={!programId} onSelect={() => onSelect({})}>
            <PlusIcon aria-hidden className="size-4 shrink-0" />
            {t("New program")}
          </AutomationNavButton>
          <h2 className="mt-3 px-2 text-xs leading-6 font-medium text-muted-foreground">
            {t("Programs")}
          </h2>
          {programs.data?.map((program) => (
            <AutomationNavButton
              key={program.id}
              isCurrent={program.id === programId}
              onSelect={() => onSelect({ programId: program.id })}
            >
              <WorkflowIcon aria-hidden className="size-4 shrink-0" />
              <span className="min-w-0 wrap-anywhere">{program.name}</span>
            </AutomationNavButton>
          ))}
        </>
      }
    >
      <div className="flex max-w-3xl flex-col gap-5">
        {programs.error && <ErrorText text={programs.error} />}
        {!programId ? (
          <ProgramEditor
            onCreated={(id) => {
              programs.refresh();
              onSelect({ programId: id });
            }}
          />
        ) : selected ? (
          <ProgramRunner
            key={executionId ?? programId}
            program={selected}
            executionId={executionId}
            onSelect={onSelect}
          />
        ) : programs.isPending || !programs.data ? (
          <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
        ) : (
          <ErrorText text={t("That no longer exists.")} />
        )}
      </div>
    </AutomationSettingsLayout>
  );
}

const text = { type: "string" };
const exampleProtocol = {
  input: text,
  incoming: { decision: text },
  outgoing: { submitted: text },
  output: text,
} satisfies ProgramProtocol;
const exampleChart = {
  initial: "reviewing",
  states: {
    reviewing: {
      entry: [{ type: "emit", event: "submitted", data: { from: "input" } }],
      on: { decision: [{ target: "done" }] },
    },
    done: { type: "final" },
  },
  output: { from: "event" },
} satisfies ProgramChart;
const readProtocol = Schema.decodeOption(Schema.fromJsonString(ProgramProtocol), {
  onExcessProperty: "error",
});
const readChart = Schema.decodeOption(Schema.fromJsonString(ProgramChart), {
  onExcessProperty: "error",
});

function ProgramEditor({ onCreated }: { readonly onCreated: (id: string) => void }) {
  const t = useTranslation();
  const { busy, act } = useAutomationAction();
  const [name, setName] = useState("");
  const [protocolText, setProtocol] = useState(JSON.stringify(exampleProtocol, null, 2));
  const [chartText, setChart] = useState(JSON.stringify(exampleChart, null, 2));
  const protocol = Option.getOrUndefined(readProtocol(protocolText));
  const chart = Option.getOrUndefined(readChart(chartText));
  return (
    <Fieldset disabled={busy}>
      <header>
        <h2 className="text-2xl font-semibold tracking-tight">{t("New program")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t(
            "Edit the example or try it as written. It sends the input for review and returns the decision you send back.",
          )}
        </p>
      </header>
      <Field label={t("Name")}>
        <Input maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field
        label={t("Protocol")}
        description={t("Use JSON Schema to describe the input, events and output.")}
      >
        <Textarea
          spellCheck={false}
          value={protocolText}
          onChange={(e) => setProtocol(e.target.value)}
        />
        {!protocol && <ErrorText text={t("Check the protocol before saving.")} />}
      </Field>
      <Field label={t("Chart definition")}>
        <Textarea spellCheck={false} value={chartText} onChange={(e) => setChart(e.target.value)} />
        {!chart && <ErrorText text={t("Check the chart definition before saving.")} />}
      </Field>
      <Button
        className="self-start"
        disabled={!name.trim() || !protocol || !chart}
        onClick={() => {
          if (protocol && chart)
            void act(t("Could not create program"), async () => {
              const program = await api("programs.create", { name, protocol, chart });
              onCreated(program.id);
            });
        }}
      >
        {t("Create program")}
      </Button>
    </Fieldset>
  );
}

function ProgramRunner({
  program,
  executionId,
  onSelect,
}: {
  readonly program: Program;
  readonly executionId: string | undefined;
  readonly onSelect: (selection: Selection) => void;
}) {
  const t = useTranslation();
  const { busy, act } = useAutomationAction();
  const query = useApiQuery(executionId ? executionQuery({ executionId }) : null);
  const execution = query.data;
  const [data, setData] = useState("");
  const events = Object.keys(program.protocol.incoming);
  const [type, setType] = useState(events[0]);
  const programId = program.id;
  const start = () =>
    act(t("Could not start program"), async () => {
      const run = await api("programs.start", { programId, input: readMessageData(data) });
      onSelect({ programId, executionId: run.id });
    });
  const running = execution?.status === "running";
  return (
    <>
      <header>
        <h2 className="text-2xl font-semibold tracking-tight">{program.name}</h2>
        <code className="text-xs text-muted-foreground wrap-anywhere">{programId}</code>
      </header>
      <details className="rounded-lg border p-3 text-sm">
        <summary className="cursor-pointer font-medium">{t("Protocol")}</summary>
        <MessageData data={program.protocol} />
      </details>
      {query.error && <ErrorText text={query.error} />}
      {!executionId ? (
        <Fieldset disabled={busy}>
          {program.protocol.input && (
            <Field label={t("Input (JSON or text)")}>
              <Textarea value={data} onChange={(e) => setData(e.target.value)} />
            </Field>
          )}
          <Button className="self-start" onClick={() => void start()}>
            <PlayIcon />
            {t("Start")}
          </Button>
        </Fieldset>
      ) : !execution ? (
        query.isPending && <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : execution.programId !== programId ? (
        <ErrorText text={t("That no longer exists.")} />
      ) : (
        <>
          <section aria-live="polite" className="rounded-xl border bg-card p-4 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant={running ? "info" : execution.status === "failed" ? "error" : "secondary"}
              >
                {t(programStatuses[execution.status])}
              </Badge>
              <code className="me-auto text-xs text-muted-foreground wrap-anywhere">
                {execution.id}
              </code>
              {running && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void act(t("Could not stop run"), async () => {
                      await api("programs.stop", { executionId });
                    })
                  }
                >
                  <SquareIcon />
                  {t("Stop")}
                </Button>
              )}
            </div>
            <ProgramResult execution={execution} />
          </section>
          {running && type && (
            <Fieldset disabled={busy}>
              <Select
                value={type}
                onValueChange={(event) => {
                  if (event) setType(event);
                }}
              >
                <SelectTrigger aria-label={t("Event name")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {events.map((event) => (
                    <SelectItem key={event} value={event}>
                      {event}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Field label={t("Event data (JSON or text)")}>
                <Textarea value={data} onChange={(e) => setData(e.target.value)} />
              </Field>
              <Button
                className="self-start"
                onClick={() =>
                  void act(t("Couldn't send the message"), async () => {
                    await api("programs.send", {
                      executionId,
                      event: { type, data: readMessageData(data) },
                    });
                    setData("");
                  })
                }
              >
                {t("Send")}
              </Button>
            </Fieldset>
          )}
          {!running && (
            <Button
              className="self-start"
              variant="outline"
              onClick={() => onSelect({ programId })}
            >
              <PlusIcon />
              {t("New run")}
            </Button>
          )}
        </>
      )}
    </>
  );
}
