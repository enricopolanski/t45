import { Link } from "@tanstack/react-router";
import { FlaskConicalIcon } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../../lib/failures";
import { api } from "../../../rpc/api";
import { useApiQuery } from "../../../state/rpc";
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

/**
 * Adds a benchmark case for each way a phase of the benchmark's agent or automation can leave the
 * step, as the saved workflow runs it. The cases wait for their inputs before they can run.
 */
export function StepCasesDialog({
  workflowId,
  stepId,
}: {
  readonly workflowId: string;
  readonly stepId: string;
}) {
  const t = useTranslation();
  const isAdmin = useIsAdmin();
  const [isOpen, setIsOpen] = useState(false);
  const inventory = useApiQuery(isAdmin && isOpen ? benchmarkInventory : null);
  const tasks = inventory.data?.tasks ?? [];
  const [taskId, setTaskId] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<{ readonly taskId: string; readonly count: number } | null>(
    null,
  );
  const chosenTaskId = taskId ?? tasks[0]?.id ?? null;
  if (!isAdmin) return null;
  const create = async () => {
    if (chosenTaskId === null) return;
    setIsBusy(true);
    setError(null);
    try {
      const count = await api("benchmarks.addStepCases", {
        taskId: chosenTaskId,
        workflowId,
        stepId,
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
        {t("Create benchmark cases from the step's automations")}
      </DialogTrigger>
      <DialogPopup
        className="sm:max-w-lg"
        aria-label={t("Create benchmark cases from the step's automations")}
      >
        <DialogHeader>
          <DialogTitle>{t("Create benchmark cases from the step's automations")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">
              {t(
                "Each way a phase of the benchmark's agent or automation can leave the saved step becomes a case, expecting the step done, blocked or still to do. Cases wait for their inputs before they run.",
              )}
            </p>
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
            {added !== null ? (
              <p className="text-sm text-success-foreground">
                {added.count === 0
                  ? t("The benchmark already has these cases.")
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
            {error !== null ? <ErrorText text={error} /> : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button onClick={() => void create()} disabled={isBusy || chosenTaskId === null}>
            {t("Create cases")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
