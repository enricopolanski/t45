import { useRowKeys } from "../../hooks/useRowKeys";
import { readMessageData } from "../work/ProgramResult";
import type { AutomationId } from "@t45/contracts/models/Automation";
import type { StepDefinition } from "@t45/contracts/models/Workflow";
import { programsList, stepAutomationList } from "../../state/agents";
import { useApiQuery } from "../../state/rpc";
import { chartProblem, protocolProblem, defaultChart } from "@t45/contracts/models/WorkflowChart";
import {
  automationTriggerOf,
  type AutomationTrigger,
  type WorkflowState,
  WorkflowChart,
  type WorkflowTransition,
} from "@t45/contracts/models/WorkflowDefinition";
import { stepNodes, WorkflowVersion } from "@t45/contracts/models/Workflow";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { ArrowRightIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "~/i18n/locale";

import { Checkbox } from "../ui/checkbox";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import type { DraftStep } from "./workflowLogic";

const read = Schema.decodeUnknownOption(Schema.fromJsonString(WorkflowChart), {
  onExcessProperty: "error",
});
const readViews = Schema.decodeUnknownOption(WorkflowVersion.fields.steps);
export const readChart = (source: string | null) =>
  source === null ? null : Option.getOrUndefined(read(source));

/** Keep authored edges when renaming or reordering views. Never redirect a deleted edge to Finish. */
export const adaptChart = (source: string | null, steps: ReadonlyArray<DraftStep>) => {
  const chart = readChart(source);
  const views = Option.getOrUndefined(readViews(steps));
  if (!chart || !views) return source;
  const skeleton = defaultChart(views);
  if (!skeleton) return null;
  const nodes = stepNodes(views);
  const byId = new Map(nodes.map(({ step }) => [step.id, step]));
  const states = skeleton.states.map((fresh) => {
    const current = chart.states.find((state) => state.viewId === fresh.viewId);
    if (!current) return fresh;
    const view = byId.get(fresh.viewId)!;
    const children = view.subSteps.map((child) => child.id);
    const regions = current.regions?.flatMap((region) => {
      const [first, ...rest] = region.filter((id) => children.includes(id));
      return first ? [[first, ...rest] as const] : [];
    });
    if (regions)
      for (const child of children)
        if (!regions.some((region) => region.includes(child))) regions.push([child]);
    return {
      ...current,
      ...(regions ? { regions } : {}),
      ...(current.automations
        ? {
            automations: current.automations.filter((rule) =>
              view.automationIds.includes(rule.automationId),
            ),
          }
        : {}),
      transitions: current.transitions.filter(
        (edge) =>
          (edge.target == null || byId.has(edge.target)) &&
          (edge.on !== "joined" || children.length > 0),
      ),
    };
  });
  return JSON.stringify(
    {
      ...chart,
      initial: views.some((view) => view.id === chart.initial) ? chart.initial : skeleton.initial,
      states,
    },
    null,
    2,
  );
};

function Destination({
  label,
  views,
  value,
  disabled,
  onChange,
  canFinish = true,
}: {
  readonly label: string;
  readonly canFinish?: boolean;
  readonly views: ReadonlyArray<DraftStep>;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const t = useTranslation();
  return (
    <Select
      disabled={disabled}
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger aria-label={label} size="sm">
        <SelectValue>{views.find((view) => view.id === value)?.name ?? t("Finish")}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {views.map((view) => (
          <SelectItem key={view.id} value={view.id}>
            {view.name}
          </SelectItem>
        ))}
        {canFinish && <SelectItem value="">{t("Finish")}</SelectItem>}
      </SelectPopup>
    </Select>
  );
}

export function WorkflowChartEditor({
  source,
  steps,
  disabled,
  onChange,
}: {
  readonly source: string | null;
  readonly steps: ReadonlyArray<DraftStep>;
  readonly disabled: boolean;
  readonly onChange: (source: string | null) => void;
}) {
  const t = useTranslation();
  const [from, setFrom] = useState("");
  const [programId, setProgramId] = useState("");
  const [input, setInput] = useState("");
  const [slot, setSlot] = useState("");
  const [keep, setKeep] = useState(false);
  const programs = useApiQuery(programsList);
  const [message, setMessage] = useState("");
  const [target, setTarget] = useState("");
  const views = Option.getOrUndefined(readViews(steps));
  const chart = readChart(source);
  const all = views ? stepNodes(views).map(({ step }) => step) : [];
  const state = chart?.states.find(({ viewId }) => viewId === from) ?? chart?.states[0];
  const rows = useRowKeys(state?.transitions.length ?? 0);
  const problem =
    chart && views
      ? (chartProblem(chart, views) ?? (programs.data && protocolProblem(chart, programs.data)))
      : null;
  const setChart = (value: WorkflowChart) => onChange(JSON.stringify(value, null, 2));
  const setState = (changes: Partial<WorkflowState>) => {
    if (!chart || !state) return;
    const [first, ...rest] = chart.states;
    const update = (s: WorkflowState) => (s === state ? { ...s, ...changes } : s);
    setChart({ ...chart, states: [update(first), ...rest.map(update)] });
  };
  const setTransitions = (transitions: ReadonlyArray<WorkflowTransition>) =>
    setState({ transitions });
  const automations = useApiQuery(stepAutomationList);
  const view = all.find((step) => step.id === state?.viewId);
  const setAutomationTrigger = (automationId: AutomationId, trigger: AutomationTrigger) => {
    const others = (state?.automations ?? []).filter((rule) => rule.automationId !== automationId);
    setState({
      automations: trigger === "on_demand" ? others : [...others, { automationId, trigger }],
    });
  };
  const triggerItems = [
    { value: "on_demand", label: t("On demand") },
    { value: "step_entry", label: t("On step entry") },
    { value: "entry_automations_finished", label: t("When the step-entry automations finish") },
    { value: "mention", label: t("When a comment mentions it") },
  ] as const;
  const renderAutomations = (step: StepDefinition, stepPath: string) =>
    step.automationIds.length === 0 ? null : (
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">
          {t("When to run")}
        </legend>
        {automations.error && <ErrorText text={automations.error} />}
        {step.automationIds.map((automationId) => {
          const title =
            automations.data?.find(({ id }) => id === automationId)?.title ??
            t("Unavailable automation");
          return (
            <div key={automationId} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{title}</span>
              <Select
                value={automationTriggerOf(chart ?? undefined, step.id, automationId)}
                items={triggerItems}
                disabled={disabled}
                onValueChange={(trigger) => {
                  if (trigger !== null) void setAutomationTrigger(automationId, trigger);
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-auto shrink-0"
                  aria-label={t("When to run {0} in {1}", title, stepPath)}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {triggerItems.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          );
        })}
      </fieldset>
    );
  return (
    <section
      aria-label={t("Statechart")}
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">{t("Statechart")}</h2>
          <p className="text-xs text-muted-foreground">
            {source === null
              ? t("Steps run in order. Sub-steps run in parallel.")
              : t("The workflow controls transitions and automatic runs in every project.")}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || (source === null && !views?.length)}
          onClick={() => (source === null ? setChart(defaultChart(views!)!) : onChange(null))}
        >
          {source === null ? t("Edit transitions") : t("Use step order")}
        </Button>
      </div>
      {source !== null && (
        <>
          {chart && state && (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                {t("Initial state")}
                <Destination
                  label={t("Initial state")}
                  canFinish={false}
                  views={steps}
                  value={chart.initial}
                  disabled={disabled || Boolean(steps[0]?.providedInputs?.length)}
                  onChange={(initial) => setChart({ ...chart, initial })}
                />
                {t("From state")}
                <Destination
                  canFinish={false}
                  label={t("From state")}
                  views={all}
                  value={state.viewId}
                  disabled={disabled}
                  onChange={setFrom}
                />
              </div>
              {view && renderAutomations(view, view.name)}
              <details className="text-sm">
                <summary className="cursor-pointer">
                  {t("Programs on entry")} · {state.programs?.length ?? 0}
                </summary>
                {state.programs?.map((call) => (
                  <div key={call.slot} className="mt-2 flex items-center gap-2">
                    <span>
                      {call.slot} ·{" "}
                      {programs.data?.find((program) => program.id === call.programId)?.name ??
                        call.programId}
                    </span>
                    <span className="text-muted-foreground">
                      {call.isSpawned ? t("Until the ticket closes") : t("While in this state")}
                    </span>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t("Remove {0}", call.slot)}
                      disabled={disabled}
                      onClick={() =>
                        setState({
                          programs: state.programs?.filter((other) => other !== call) ?? [],
                        })
                      }
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                ))}
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Select
                    value={programId}
                    disabled={disabled}
                    onValueChange={(id) => {
                      setInput("");
                      setProgramId(id ?? "");
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={t("Choose a program")}>
                      <SelectValue>
                        {programs.data?.find((program) => program.id === programId)?.name ??
                          t("Choose a program")}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {programs.data?.map((program) => (
                        <SelectItem key={program.id} value={program.id}>
                          {program.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <Input
                    size="sm"
                    className="w-36"
                    aria-label={t("Slot name")}
                    placeholder={t("Slot name")}
                    disabled={disabled}
                    value={slot}
                    onChange={(e) => setSlot(e.target.value)}
                  />
                  {programs.data?.find((program) => program.id === programId)?.protocol.input && (
                    <Input
                      size="sm"
                      className="w-48"
                      aria-label={t("Program input (JSON or text)")}
                      placeholder={t("Program input (JSON or text)")}
                      disabled={disabled}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                    />
                  )}
                  <label className="flex items-center gap-2">
                    <Checkbox disabled={disabled} checked={keep} onCheckedChange={setKeep} />
                    {t("Until the ticket closes")}
                  </label>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled || !programId || !slot.trim()}
                    onClick={() => {
                      setState({
                        programs: [
                          ...(state.programs ?? []),
                          {
                            slot: slot.trim(),
                            programId,
                            isSpawned: keep,
                            ...(input ? { input: { value: readMessageData(input) } } : {}),
                          },
                        ],
                      });
                      setSlot("");
                    }}
                  >
                    <PlusIcon />
                    {t("Attach program")}
                  </Button>
                </div>
                {programs.error && <ErrorText text={programs.error} />}
              </details>
              {state.transitions.map((edge, index) => {
                const on = edge.on;
                const name =
                  typeof on === "string"
                    ? on
                    : "message" in on
                      ? on.message
                      : on.slot + " · " + ("outcome" in on ? on.outcome : on.emitted);
                return (
                  <div key={rows.keys[index]} className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="min-w-36">{name}</span>
                    {edge.guard && (
                      <code>
                        {("field" in edge.guard ? edge.guard.field : edge.guard.property) +
                          " = " +
                          JSON.stringify(edge.guard.equals)}
                      </code>
                    )}
                    {edge.stop && (
                      <span>
                        {t("Stop")} · {edge.stop}
                      </span>
                    )}
                    {edge.send && (
                      <span>
                        {edge.send.slot} · {edge.send.event}
                      </span>
                    )}
                    <ArrowRightIcon className="size-4 text-muted-foreground" />
                    {edge.target === undefined ? (
                      t("Stay here")
                    ) : (
                      <Destination
                        label={t("Destination for {0}", name)}
                        views={all}
                        value={edge.target ?? ""}
                        disabled={disabled}
                        onChange={(value) =>
                          setTransitions(
                            state.transitions.with(index, {
                              ...edge,
                              target: value || null,
                              history: !!value && edge.history === true,
                            }),
                          )
                        }
                      />
                    )}
                    {edge.target &&
                    all.find((other) => other.id === edge.target)?.subSteps.length ? (
                      <label className="flex items-center gap-2">
                        <Checkbox
                          disabled={disabled}
                          checked={!!edge.history}
                          onCheckedChange={(history) =>
                            setTransitions(state.transitions.with(index, { ...edge, history }))
                          }
                        />
                        {t("Resume previous work")}
                      </label>
                    ) : null}
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t("Remove {0}", name)}
                      disabled={disabled}
                      onClick={() => {
                        rows.remove(index);
                        setTransitions(state.transitions.filter((other) => other !== edge));
                      }}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                );
              })}
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  size="sm"
                  className="w-36"
                  aria-label={t("Event name")}
                  placeholder={t("Event name")}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  disabled={disabled}
                />
                <ArrowRightIcon className="size-4 text-muted-foreground" />
                <Destination
                  label={t("Destination")}
                  views={all}
                  value={target}
                  disabled={disabled}
                  onChange={setTarget}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled || !message.trim()}
                  onClick={() => {
                    setTransitions([
                      ...state.transitions,
                      { on: { message: message.trim() }, target: target || null },
                    ]);
                    setMessage("");
                  }}
                >
                  <PlusIcon />
                  {t("Add transition")}
                </Button>
              </div>
            </div>
          )}
          {problem && <ErrorText text={problem} />}
          {!chart && <ErrorText text={t("Check the chart definition before saving.")} />}
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">
              {t("Chart definition")}
            </summary>
            <p className="my-2 text-xs text-muted-foreground">
              {t(
                "Edit the JSON to set guards, parallel regions, history and program calls. The first matching transition wins.",
              )}
            </p>
            <Textarea
              aria-label={t("Chart definition")}
              spellCheck={false}
              disabled={disabled}
              className="w-full"
              value={source}
              onChange={(e) => onChange(e.target.value)}
            />
          </details>
        </>
      )}
    </section>
  );
}
