import { useTranslation } from "~/i18n/locale";
import type { Task } from "@t45/contracts/resources/Programs";
import * as Result from "effect/Result";
import { useState } from "react";

import { useGuardedAction } from "../../hooks/useGuardedAction";
import { randomUUID } from "../../lib/utils";
import { api } from "../../rpc/api";
import { apiWatch, useApiQuery } from "../../state/rpc";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { JsonText } from "../programs/JsonText";
import { readValue, ValueField } from "../programs/ValueField";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Fieldset } from "../ui/field";
import { WorkFrame } from "../work/WorkFrame";

/** The signed-in person's open tasks, again each time one starts or ends. */
const openTasks = apiWatch("programs.tasks", { idleTtlMs: 15_000 })(undefined);

/** The tasks that wait for the signed-in person, each completed with the output it asks for. */
export function TasksPage() {
  const t = useTranslation();
  const tasks = useApiQuery(openTasks);
  return (
    <WorkFrame title={t("Tasks")}>
      {tasks.error !== null && <ErrorText text={tasks.error} />}
      {tasks.data?.length === 0 && (
        <p className="text-sm text-muted-foreground">{t("No tasks wait for you.")}</p>
      )}
      {tasks.data?.map((task) => (
        <TaskCard key={task.executionId} task={task} />
      ))}
    </WorkFrame>
  );
}

/** One task: what it asks, what it was given, and its output, written as its schema asks. */
function TaskCard({ task }: { readonly task: Task }) {
  const t = useTranslation();
  const { isBusy, act } = useGuardedAction();
  const [outputText, setOutputText] = useState("");
  const schema = task.outputSchema ?? undefined;
  const output = readValue(schema, outputText);
  return (
    <section aria-label={task.programName} className="flex flex-col gap-3 rounded-lg border p-4">
      <header className="flex flex-wrap items-baseline gap-2">
        <h2 className="me-auto font-medium wrap-anywhere">{task.programName}</h2>
        <span className="text-xs text-muted-foreground">
          {formatDayAwareTimestamp(task.startedAt)}
        </span>
      </header>
      {task.instructions !== "" && (
        <p className="text-sm whitespace-pre-wrap wrap-anywhere">{task.instructions}</p>
      )}
      {task.input !== null && (
        <section aria-label={t("Input")} className="text-sm">
          <h3 className="font-medium">{t("Input")}</h3>
          <JsonText value={task.input} />
        </section>
      )}
      <Fieldset disabled={isBusy}>
        <ValueField label={t("Output")} schema={schema} text={outputText} onText={setOutputText} />
        <Button
          className="self-start"
          disabled={Result.isFailure(output)}
          onClick={() => {
            if (Result.isFailure(output)) return;
            void act(t("Couldn't complete the task"), () =>
              api("programs.completeTask", {
                executionId: task.executionId,
                output: output.success,
                commandId: randomUUID(),
              }),
            );
          }}
        >
          {t("Complete")}
        </Button>
      </Fieldset>
    </section>
  );
}
