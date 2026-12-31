import type { ChartRunId, RunDrawing } from "@t45/contracts/models/ChartRun";
import { isRunOver } from "@t45/contracts/models/ChartRun";
import type { ChartRunView } from "@t45/contracts/resources/ChartRuns";
import { readRun } from "@t45/dynamic-renderer/model/readRun";
import { ChevronRightIcon } from "lucide-react";
import { lazy, type ReactNode, Suspense, useMemo, useState } from "react";

import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { useApiQuery } from "../../state/rpc";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { RunHistory } from "../work/RunPage";
import { chartRunDrawing, watchChartRun } from "./chartRunQueries";
import { RunDataSlots } from "./RunDataSlots";
import { RunStatus } from "./RunStatus";

// It lays out drawings, which only a run's own view needs.
const RunView = lazy(() =>
  import("@t45/dynamic-renderer/RunView").then(({ RunView }) => ({ default: RunView })),
);

type Props = {
  readonly runId: ChartRunId;
  /** The way back from the run, in front of its title. */
  readonly trail?: ReactNode;
};

/** A run of a statechart, live on its drawing. It fills its parent, which gives it a height. */
export const ChartRun = (props: Props) => <LoadedChartRun key={props.runId} {...props} />;

function LoadedChartRun({ runId, trail }: Props) {
  const t = useTranslation();
  const { data: latest, error: drawingError } = useApiQuery(chartRunDrawing({ runId }));
  // It never changes, and the same object keeps the view from laying it out again.
  const [drawing, setDrawing] = useState(latest);
  if (drawing === null && latest !== null) setDrawing(latest);
  const { data: view, error: viewError } = useApiQuery(watchChartRun({ runId }));
  const error = drawingError ?? viewError;
  if (drawing && view) return <OpenChartRun drawing={drawing} view={view} trail={trail} />;
  return (
    <div className="grid content-start gap-3 p-4">
      {trail}
      {error === null ? (
        <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
      ) : (
        <ErrorText text={error} />
      )}
    </div>
  );
}

function OpenChartRun({
  drawing,
  view: { run, actors, files },
  trail,
}: {
  readonly drawing: RunDrawing;
  readonly view: ChartRunView;
  readonly trail: ReactNode;
}) {
  const t = useTranslation();
  const [shown, setShown] = useState<string>(run.id);
  const [isStopping, setIsStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const charts = useMemo(() => readRun(drawing, actors), [drawing, actors]);
  /** The drawings from the run's own to the one people look into. */
  const path = [...charts].filter(([id]) => shown === id || shown.startsWith(`${id}/`));
  const stop = async () => {
    setIsStopping(true);
    setError(null);
    try {
      await api("chartRuns.stop", { runId: run.id });
    } catch (cause) {
      setError(describeFailure(cause));
    } finally {
      setIsStopping(false);
    }
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-1 border-b px-4 py-1.5 text-sm">
        <nav aria-label={t("Run")} className="flex min-w-0 flex-wrap items-center gap-1.5">
          {trail}
          {path.map(([id, { drawing }], index) => (
            <span key={id} className="flex min-w-0 items-center gap-1.5">
              {index > 0 && (
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
              )}
              {id === shown ? (
                <span aria-current="page" className="truncate font-medium">
                  {drawing.title}
                </span>
              ) : (
                <button
                  type="button"
                  className="cursor-pointer truncate text-muted-foreground hover:text-foreground hover:underline"
                  onClick={() => setShown(id)}
                >
                  {drawing.title}
                </button>
              )}
            </span>
          ))}
        </nav>
        <div className="ms-auto flex items-center gap-3">
          <RunStatus status={run.status} />
          {!isRunOver(run) && (
            <Button size="xs" variant="outline" disabled={isStopping} onClick={() => void stop()}>
              {t("Stop")}
            </Button>
          )}
        </div>
        {error !== null && <ErrorText text={error} />}
      </div>
      <div className="min-h-0 flex-1">
        <RunDataSlots files={files}>
          <Suspense fallback={<p className="p-4 text-sm text-muted-foreground">{t("Loading…")}</p>}>
            <RunView
              charts={charts}
              actor={shown}
              onShowChart={setShown}
              onSend={(actor, message, payload) =>
                api("chartRuns.send", { runId: run.id, actor, message, payload }).then(
                  () => undefined,
                  describeFailure,
                )
              }
              renderAgent={({ chatId }) =>
                chatId && (
                  <div className="flex flex-col gap-2">
                    <RunHistory chatId={chatId} />
                  </div>
                )
              }
            />
          </Suspense>
        </RunDataSlots>
      </div>
    </div>
  );
}
