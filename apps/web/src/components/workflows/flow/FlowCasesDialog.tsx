import { getCoveringPaths, getFlowPaths, StepFlow } from "@t45/contracts/models/StepFlow";
import { findStep } from "@t45/contracts/models/Workflow";
import { Link } from "@tanstack/react-router";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FlaskConicalIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../../lib/failures";
import { api } from "../../../rpc/api";
import { apiQuery, useApiQuery } from "../../../state/rpc";
import { useIsAdmin } from "../../../state/session";
import { benchmarkInventory, benchmarksPath } from "../../settings/BenchmarkEditor";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../../ui/dialog";
import { ErrorText } from "../../ui/error-text";
import { Field } from "../../ui/field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { decodeFlow, type FlowDraft } from "./flowDraft";

const workflowView = apiQuery("workflows.getWorkflow");
const encodeFlow = Schema.encodeSync(StepFlow);
/** Above this many paths, running every one is rarely worth what it costs. */
const MANY_PATHS = 50;

/**
 * Adds a benchmark case for each path through the step's saved flow, or for the fewest paths that
 * take every arrow, to a benchmark. The cases wait for their inputs before they can run.
 */
export function FlowCasesDialog({
  workflowId,
  stepId,
  draft,
}: {
  readonly workflowId: string;
  readonly stepId: string;
  /** The flow as drawn, which must be saved before its paths become cases. */
  readonly draft: FlowDraft;
}) {
  const t = useTranslation();
  const isAdmin = useIsAdmin();
  const [isOpen, setIsOpen] = useState(false);
  const inventory = useApiQuery(isAdmin && isOpen ? benchmarkInventory : null);
  const saved = useApiQuery(isAdmin && isOpen ? workflowView({ workflowId }) : null);
  const tasks = inventory.data?.tasks ?? [];
  const [taskId, setTaskId] = useState<string | null>(null);
  const [paths, setPaths] = useState<"covering" | "all">("covering");
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<{ readonly taskId: string; readonly count: number } | null>(
    null,
  );
  const savedFlow =
    saved.data === null ? undefined : findStep(saved.data.version.steps, stepId)?.step.flow;
  const counts = useMemo(() => {
    if (savedFlow === undefined) return null;
    const all = getFlowPaths(savedFlow);
    return { all: all.length, covering: getCoveringPaths(all).length };
  }, [savedFlow]);
  const isSaved = useMemo(
    () =>
      savedFlow !== undefined &&
      Option.match(decodeFlow(draft), {
        onNone: () => false,
        onSome: (flow) => Equal.equals(encodeFlow(flow), encodeFlow(savedFlow)),
      }),
    [draft, savedFlow],
  );
  const chosenTaskId = taskId ?? tasks[0]?.id ?? null;
  if (!isAdmin) return null;
  const create = async () => {
    if (chosenTaskId === null) return;
    setIsBusy(true);
    setError(null);
    try {
      const count = await api("benchmarks.addFlowCases", {
        taskId: chosenTaskId,
        workflowId,
        stepId,
        paths,
      });
      setAdded({ taskId: chosenTaskId, count });
      inventory.refresh();
    } catch (failure) {
      setError(describeFailure(failure));
    } finally {
      setIsBusy(false);
    }
  };
  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        setIsOpen(open);
        if (!open) setAdded(null);
      }}
    >
      <DialogTrigger render={<Button size="sm" variant="outline" className="w-fit" />}>
        <FlaskConicalIcon />
        {t("Create benchmark cases from paths")}
      </DialogTrigger>
      <DialogPopup className="sm:max-w-lg" aria-label={t("Create benchmark cases from paths")}>
        <DialogHeader>
          <DialogTitle>{t("Create benchmark cases from paths")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">
              {t(
                "Each path through the saved flow becomes a case named by its arrows, expecting the step to stop or complete as the path does. Cases wait for their inputs before they run.",
              )}
            </p>
            {saved.data !== null && !isSaved ? (
              <p className="text-sm text-warning-foreground">
                {t("Save the workflow first: cases are made from the saved flow.")}
              </p>
            ) : null}
            <Field label={t("Benchmark")} size="xs">
              <Select
                value={chosenTaskId ?? ""}
                onValueChange={(id) => setTaskId(id)}
                disabled={tasks.length === 0}
              >
                <SelectTrigger aria-label={t("Benchmark")}>
                  <SelectValue>
                    {(id: string) =>
                      tasks.find((task) => task.id === id)?.title ??
                      (inventory.isPending ? t("Loading…") : t("No benchmarks yet."))
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {tasks.map((task) => (
                    <SelectItem key={task.id} value={task.id}>
                      {task.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {!inventory.isPending && tasks.length === 0 ? (
                <Link className="text-xs underline underline-offset-2" to={benchmarksPath}>
                  {t("Create a benchmark in settings")}
                </Link>
              ) : null}
            </Field>
            <fieldset className="flex flex-col gap-1.5">
              <legend className="mb-1.5 text-xs font-medium text-muted-foreground">
                {t("Paths")}
              </legend>
              {(
                [
                  ["covering", t("{0} paths that take every arrow", counts?.covering ?? 0)],
                  ["all", t("All {0} paths", counts?.all ?? 0)],
                ] as const
              ).map(([value, label]) => (
                <label key={value} className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="flow-paths"
                    className="accent-primary"
                    checked={paths === value}
                    onChange={() => setPaths(value)}
                  />
                  {label}
                </label>
              ))}
            </fieldset>
            {paths === "all" && (counts?.all ?? 0) > MANY_PATHS ? (
              <p className="text-xs text-warning-foreground">
                {t(
                  "Every case is a run for each variant and model compared: {0} cases make a long, costly benchmark.",
                  counts?.all ?? 0,
                )}
              </p>
            ) : null}
            {added !== null ? (
              <p className="text-sm text-success-foreground">
                {added.count === 0
                  ? t("Every chosen path already has a case.")
                  : t(added.count === 1 ? "Added 1 case." : "Added {0} cases.", added.count)}{" "}
                <Link
                  className="underline underline-offset-2"
                  to={benchmarksPath}
                  search={{ view: "edit", taskId: added.taskId }}
                >
                  {t("Open the benchmark")}
                </Link>
              </p>
            ) : null}
            {inventory.error !== null ? <ErrorText text={inventory.error} /> : null}
            {saved.error !== null ? <ErrorText text={saved.error} /> : null}
            {error !== null ? <ErrorText text={error} /> : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            onClick={() => void create()}
            disabled={isBusy || chosenTaskId === null || !isSaved}
          >
            {t("Create cases")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
