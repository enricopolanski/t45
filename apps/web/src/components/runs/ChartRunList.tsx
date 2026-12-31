import type { ChartAutomationId } from "@t45/contracts/models/ChartAutomation";
import type { ChartRunId } from "@t45/contracts/models/ChartRun";
import { useEffect } from "react";

import { useTranslation } from "~/i18n/locale";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useApiQuery } from "../../state/rpc";
import { formatDurationLabel, formatRelativeTimeLabel } from "../../timestampFormat";
import { ErrorText } from "../ui/error-text";
import { chartRunList } from "./chartRunQueries";
import { RunStatus } from "./RunStatus";

/** The runs of a statechart of its own, newest first. */
export function ChartRunList({
  automationId,
  onOpen,
}: {
  readonly automationId: ChartAutomationId;
  readonly onOpen: (run: ChartRunId) => void;
}) {
  const t = useTranslation();
  const now = useNowMinute();
  const { data: runs, error, refresh } = useApiQuery(chartRunList({ automationId }));
  // Runs go on while people look at others, and at this list.
  useEffect(refresh, [now, refresh]);
  if (error !== null) return <ErrorText text={error} />;
  if (runs === null) return <p className="text-sm text-muted-foreground">{t("Loading…")}</p>;
  if (runs.length === 0)
    return <p className="text-sm text-muted-foreground">{t("No runs yet.")}</p>;
  return (
    <ol aria-label={t("Runs")} className="overflow-hidden rounded-xl border bg-card text-sm">
      {runs.map(({ id, status, startedAt, endedAt }) => (
        <li key={id} className="border-t first:border-t-0">
          <button
            type="button"
            className="flex w-full cursor-pointer items-center gap-4 px-4 py-2.5 text-start hover:bg-accent/60"
            onClick={() => onOpen(id)}
          >
            <span className="w-52">
              <RunStatus status={status} />
            </span>
            <span className="flex-1">{formatRelativeTimeLabel(startedAt, now)}</span>
            <span className="text-muted-foreground">
              {endedAt && formatDurationLabel(startedAt, endedAt)}
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}
