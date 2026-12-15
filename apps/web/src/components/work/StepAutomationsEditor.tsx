import { useTranslation } from "~/i18n/locale";
import type { AutomationTrigger } from "@t45/contracts/models/Workflow";
import { Link } from "@tanstack/react-router";
import * as Struct from "effect/Struct";

import { stepAutomationList } from "../../state/agents";
import { useApiQuery } from "../../state/rpc";
import { useIsAdmin } from "../../state/session";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ErrorText } from "../ui/error-text";
import { Choice } from "../fields/LayoutEditor";
import type { DraftStep } from "../workflows/workflowLogic";

type StepAutomations = Pick<DraftStep, "name" | "automationIds" | "automationTriggers">;

/** A workflow step's automations and when each runs, set in the workflow's step editor. */
export function StepAutomationsEditor({
  step,
  disabled = false,
  onChange,
}: {
  readonly step: StepAutomations;
  readonly disabled?: boolean;
  readonly onChange: (automations: Omit<StepAutomations, "name">) => void;
}) {
  const t = useTranslation();
  const query = useApiQuery(stepAutomationList);
  const isAdmin = useIsAdmin();
  const { automationIds = [], automationTriggers = {} } = step;
  const triggers = {
    on_demand: t("On demand"),
    step_entry: t("On step entry"),
    entry_automations_finished: t("When the step-entry automations finish"),
    mention: t("When a comment mentions it"),
  } as const satisfies Record<AutomationTrigger, string>;
  const available = (query.data ?? []).filter(
    (automation) => !automationIds.includes(automation.id),
  );
  return (
    <div className="flex flex-col gap-3">
      {query.error && <ErrorText text={query.error} />}
      {automationIds.map((id) => {
        const automation = query.data?.find((automation) => automation.id === id);
        const title = automation?.title ?? t("Unavailable automation");
        return (
          <div key={id} className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
            <p className="font-medium">{title}</p>
            <p className="whitespace-pre-wrap text-muted-foreground">{automation?.prompt}</p>
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">{t("When to run")}</span>
              <Choice
                label={t("When to run {0} in {1}", title, step.name)}
                value={automationTriggers[id] ?? "on_demand"}
                choices={triggers}
                onChange={(trigger) =>
                  onChange({
                    automationIds,
                    automationTriggers: { ...automationTriggers, [id]: trigger },
                  })
                }
                disabled={disabled}
              />
            </div>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={() =>
                onChange({
                  automationIds: automationIds.filter((other) => other !== id),
                  automationTriggers: Struct.omit(automationTriggers, [id]),
                })
              }
            >
              {t("Remove")}
            </Button>
          </div>
        );
      })}
      <Select
        value={null}
        disabled={disabled || available.length === 0}
        onValueChange={(value) => {
          if (typeof value === "string")
            onChange({ automationIds: [...automationIds, value], automationTriggers });
        }}
      >
        <SelectTrigger aria-label={t("Add automation")}>
          <SelectValue placeholder={t("Add automation")} />
        </SelectTrigger>
        <SelectPopup>
          {available.map((automation) => (
            <SelectItem key={automation.id} value={automation.id}>
              {automation.title}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {isAdmin && (
        <Link to="/settings/automations/runs" className="text-sm text-muted-foreground underline">
          {t("Manage automations")}
        </Link>
      )}
    </div>
  );
}
