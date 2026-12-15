import { useTranslation } from "~/i18n/locale";
import type { Chart, Guard } from "@t45/contracts/models/Chart";
import {
  DONE,
  isCompletedByDone,
  setStepCondition,
  setStepEvents,
  setSubStepOrder,
  stepBehavior,
  stepOfRef,
  stepRef,
  targetableSteps,
  viewKey,
  type WorkflowEvent,
} from "@t45/contracts/models/WorkflowChart";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Choice } from "../fields/LayoutEditor";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import {
  draftSteps,
  type DraftStep,
  type EditedWorkflow,
  eventName,
  inputSourcesFor,
  plainTarget,
  stepPath,
  withoutUnusedEvents,
} from "./workflowLogic";

const NONE = "";

type Routed = {
  readonly draft: EditedWorkflow;
  readonly step: DraftStep;
  readonly onChange: (draft: EditedWorkflow) => void;
  readonly disabled: boolean;
};

/**
 * How a ticket comes to a step and goes on from it: the condition to enter it, the events whoever
 * works on it sends and where each leads, and the order of its sub-steps. What the chart says
 * beyond that is left to its definition.
 */
export function StepRouting({ draft, step, onChange, disabled }: Routed) {
  const t = useTranslation();
  const { chart } = draft;
  const { isSequence } = stepBehavior(chart, step.id);
  const setChart = (next: Chart | null) => {
    if (next !== null) onChange({ ...draft, chart: next });
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <span className="text-xs font-medium text-muted-foreground">{t("Moving on")}</span>
        <p className="text-xs text-muted-foreground">
          {t(
            "Where the ticket goes from this step. Going back to a step opens it again as a new visit, and the earlier one stays in the ticket.",
          )}
        </p>
      </div>
      <StepCondition draft={draft} step={step} onChange={onChange} disabled={disabled} />
      <StepEvents draft={draft} step={step} onChange={onChange} disabled={disabled} />
      {step.subSteps.length > 1 ? (
        <label className="flex w-fit items-center gap-2 text-sm">
          <Switch
            size="sm"
            checked={isSequence}
            onCheckedChange={(checked) => setChart(setSubStepOrder(chart, step.id, checked))}
            disabled={disabled}
          />
          {t("Sub-steps follow one another instead of running side by side")}
        </label>
      ) : null}
    </div>
  );
}

/** The field and value a condition asks for, when that is all it asks. */
const askedOf = (when: Guard | null) => {
  if (when === null || !("equals" in when)) return null;
  const [field, expected] = when.equals;
  return "read" in field && field.read === "data" && "value" in expected
    ? { path: (field.path ?? []).join("."), value: String(expected.value) }
    : null;
};

/** Enters the step only when an earlier step's yes/no or select field has a value. */
function StepCondition({ draft, step, onChange, disabled }: Routed) {
  const t = useTranslation();
  const { when } = stepBehavior(draft.chart, step.id);
  const fields = inputSourcesFor(draftSteps(draft), step.id).flatMap(({ input, label, field }) => {
    const path = ["fields", viewKey(input.stepId), input.fieldId];
    if (field.type === "boolean")
      return [{ path, label, values: { true: t("Yes"), false: t("No") } as const }];
    return field.type === "select"
      ? [{ path, label, values: Object.fromEntries(field.options.map((each) => [each, each])) }]
      : [];
  });
  if (fields.length === 0 && when === null) return null;
  const asked = askedOf(when);
  const field = fields.find(({ path }) => path.join(".") === asked?.path);
  const setCondition = (next: Guard | null) => {
    const chart = setStepCondition(draft.chart, step.id, next);
    if (chart !== null) onChange({ ...draft, chart });
  };
  const ask = ({ path, values }: (typeof fields)[number], value = Object.keys(values)[0]) => {
    if (value === undefined) return;
    const isYesNo = "true" in values && "false" in values;
    setCondition({
      equals: [{ read: "data", path }, { value: isYesNo ? value === "true" : value }],
    });
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span>{t("Enter this step")}</span>
      {when !== null && field === undefined ? (
        <>
          <span className="text-muted-foreground">
            {t("under a condition set in the chart definition")}
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setCondition(null)}
            disabled={disabled}
          >
            {t("Remove")}
          </Button>
        </>
      ) : (
        <Choice
          label={t("When to enter {0}", step.name)}
          value={asked?.path ?? NONE}
          choices={{
            [NONE]: t("always"),
            ...Object.fromEntries(
              fields.map(({ path, label }) => [path.join("."), t("only when {0} is", label)]),
            ),
          }}
          onChange={(path) => {
            const chosen = fields.find((each) => each.path.join(".") === path);
            if (chosen === undefined) setCondition(null);
            else ask(chosen);
          }}
          disabled={disabled}
        />
      )}
      {field === undefined || asked === null ? null : (
        <Choice
          label={t("Value to enter {0}", step.name)}
          value={asked.value}
          choices={field.values as Readonly<Record<string, string>>}
          onChange={(value) => ask(field, value)}
          disabled={disabled}
        />
      )}
    </div>
  );
}

/** The step's own events, each with where it leads; without one that completes it, Mark done does. */
function StepEvents({ draft, step, onChange, disabled }: Routed) {
  const t = useTranslation();
  const [label, setLabel] = useState("");
  const { chart, events } = draft;
  const { on } = stepBehavior(chart, step.id);
  const steps = draftSteps(draft);
  const targets = targetableSteps(chart, step.id);
  const destinations = Object.fromEntries(
    targets.map((id) => [
      id,
      (stepPath(steps, id) ?? []).map(({ name }) => name || t("Untitled step")).join(" › "),
    ]),
  );
  const unused = Object.keys(events).filter((event) => on[event] === undefined);
  const setEvents = (next: typeof on, workflowEvents = events) => {
    const changed = setStepEvents(chart, step.id, next);
    if (changed !== null) onChange({ ...draft, chart: changed, events: workflowEvents });
  };
  const leadTo = (event: string, target: string, workflowEvents = events) =>
    setEvents({ ...on, [event]: { target: stepRef(chart, target)! } }, workflowEvents);
  const change = (event: string, settings: Partial<WorkflowEvent>) =>
    onChange({ ...draft, events: { ...events, [event]: { ...events[event]!, ...settings } } });
  const remove = (event: string) => {
    const { [event]: _, ...rest } = on;
    const changed = setStepEvents(chart, step.id, rest);
    if (changed !== null) onChange(withoutUnusedEvents({ ...draft, chart: changed }));
  };
  const add = () => {
    const event = eventName(label, events);
    leadTo(event, targets[0]!, { ...events, [event]: { label: label.trim() } });
    setLabel("");
  };
  return (
    <>
      {isCompletedByDone(events, { on }) && on[DONE] === undefined ? (
        <p className="text-sm">{t("Marking it done goes on to the step after it.")}</p>
      ) : null}
      {Object.entries(on).map(([event, transitions]) => {
        const settings = events[event];
        const name = event === DONE ? t("Mark done") : (settings?.label ?? event);
        const ref = plainTarget(transitions);
        const target = ref === undefined ? null : stepOfRef(chart, step.id, ref);
        return (
          <div key={event} className="flex flex-col gap-2 rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {settings === undefined ? (
                <span className="font-medium">{name}</span>
              ) : (
                <Input
                  size="sm"
                  className="w-44"
                  aria-label={t("Name of the event {0}", name)}
                  value={settings.label}
                  onChange={({ target: { value } }) => change(event, { label: value })}
                  disabled={disabled}
                />
              )}
              <span className="text-muted-foreground">{t("goes to")}</span>
              {target === null ? (
                <span className="text-muted-foreground">{t("what the chart definition says")}</span>
              ) : (
                <Choice
                  label={t("Where {0} goes from {1}", name, step.name)}
                  value={target}
                  choices={destinations}
                  onChange={(id) => leadTo(event, id)}
                  disabled={disabled}
                />
              )}
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="ml-auto"
                aria-label={t("Remove {0}", name)}
                onClick={() => remove(event)}
                disabled={disabled}
              >
                <XIcon />
              </Button>
            </div>
            {settings === undefined ? null : (
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                <label className="flex items-center gap-2 text-sm">
                  <Switch
                    size="sm"
                    checked={settings.isCompletion ?? false}
                    onCheckedChange={(isCompletion) => change(event, { isCompletion })}
                    disabled={disabled}
                  />
                  {t("Completes the step")}
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <Switch
                    size="sm"
                    checked={settings.isReasonRequired ?? false}
                    onCheckedChange={(isReasonRequired) => change(event, { isReasonRequired })}
                    disabled={disabled}
                  />
                  {t("Asks why")}
                </label>
              </div>
            )}
          </div>
        );
      })}
      {targets.length === 0 ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            size="sm"
            className="w-52"
            aria-label={t("New event")}
            placeholder={t("e.g. Approve, Send back")}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            disabled={disabled}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || label.trim() === ""}
            onClick={add}
          >
            <PlusIcon />
            {t("Add event")}
          </Button>
          {unused.length === 0 ? null : (
            <Choice
              label={t("Add an event of another step")}
              value={NONE}
              choices={{
                [NONE]: t("Or one of another step"),
                ...Object.fromEntries(unused.map((event) => [event, events[event]!.label])),
              }}
              onChange={(event) => {
                if (event !== NONE) leadTo(event, targets[0]!);
              }}
              disabled={disabled}
            />
          )}
        </div>
      )}
    </>
  );
}
