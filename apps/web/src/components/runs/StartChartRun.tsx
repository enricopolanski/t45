import type { ChartAutomation } from "@t45/contracts/models/ChartAutomation";
import type { ChartRunId } from "@t45/contracts/models/ChartRun";
import { EntryForm } from "@t45/dynamic-renderer/EntryForm";
import { readContract } from "@t45/dynamic-renderer/model/programs";
import type * as Schema from "effect/Schema";

import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { appAtomRegistry } from "../../state/atomRegistry";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { chartRunList } from "./chartRunQueries";
import { RunDataSlots } from "./RunDataSlots";

/** Asks for the data that sets a statechart off, and starts it. */
export function StartChartRun({
  automation: { id: automationId, title, blueprint },
  onStarted,
  onClose,
}: {
  readonly automation: ChartAutomation;
  readonly onStarted: (run: ChartRunId) => void;
  readonly onClose: () => void;
}) {
  const t = useTranslation();
  const start = async (input: unknown) => {
    try {
      const { runId } = await api("chartRuns.start", {
        automationId,
        input: (input ?? {}) as Schema.Json,
      });
      appAtomRegistry.refresh(chartRunList({ automationId }));
      onStarted(runId);
      return undefined;
    } catch (cause) {
      return describeFailure(cause);
    }
  };
  return (
    <Dialog open onOpenChange={(isOpen) => (isOpen ? undefined : onClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("Run {0}", title)}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="text-sm">
            <RunDataSlots>
              <EntryForm
                message={{ name: "RUN", payload: readContract(blueprint).input }}
                text={t("Run now")}
                tone={{ background: "#2458b8", color: "#fff" }}
                onSend={start}
              />
            </RunDataSlots>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
