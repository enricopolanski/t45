import { useTranslation } from "~/i18n/locale";
import { Chart } from "@t45/contracts/models/Chart";
import { WorkflowEvents } from "@t45/contracts/models/WorkflowChart";
import * as Schema from "effect/Schema";
import { useState } from "react";

import { describeFailure } from "../../lib/failures";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ErrorText } from "../ui/error-text";
import { Textarea } from "../ui/textarea";
import { FoldChevron } from "../work/CardFold";
import { draftProblem, type EditedWorkflow } from "./workflowLogic";

const decodeDefinition = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ chart: Chart, events: WorkflowEvents })),
);

/**
 * The workflow's chart and events as they're stored, to write what the step editors don't offer:
 * other conditions, data the chart keeps, where an event leads under one condition or another.
 */
export function ChartDefinition({
  draft,
  onChange,
  disabled,
}: {
  readonly draft: EditedWorkflow;
  readonly onChange: (draft: EditedWorkflow) => void;
  readonly disabled: boolean;
}) {
  const t = useTranslation();
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = JSON.stringify({ chart: draft.chart, events: draft.events }, null, 2);
  const apply = () => {
    try {
      const next = { ...draft, ...decodeDefinition(typed) };
      const problem = draftProblem(next);
      setError(problem);
      if (problem !== null) return;
      onChange(next);
      setTyped(null);
    } catch (cause) {
      setError(describeFailure(cause));
    }
  };
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <Collapsible>
        <CollapsibleTrigger className="group flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm font-medium">
          <FoldChevron />
          {t("Chart definition")}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="flex flex-col gap-2 border-t border-border px-4 py-3.5">
            <p className="text-xs text-muted-foreground">
              {t(
                "The whole statechart behind the steps, as JSON, for what the steps above don't offer. Each state's view is a step.",
              )}
            </p>
            <Textarea
              aria-label={t("Chart definition")}
              rows={20}
              value={typed ?? current}
              onChange={(event) => setTyped(event.target.value)}
              disabled={disabled}
            />
            {error && <ErrorText text={error} />}
            <div>
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || typed === null}
                onClick={apply}
              >
                {t("Apply")}
              </Button>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
