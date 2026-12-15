import { useTranslation } from "~/i18n/locale";
import type { Hold } from "@t45/contracts/models/Program";
import { CircleAlertIcon, HourglassIcon } from "lucide-react";

import { useGuardedAction } from "../../hooks/useGuardedAction";
import { randomUUID } from "../../lib/utils";
import { api } from "../../rpc/api";
import { apiWatch, useApiQuery } from "../../state/rpc";
import { Button } from "../ui/button";

/** An execution as its viewer may see it, after each change in its tree, until it ends. */
export const executionWatch = apiWatch("programs.watch", { idleTtlMs: 15_000 });

/**
 * What a running execution waits for, if anything: a place in its queue, or someone with control
 * over what holds it up in its tree.
 */
export function ExecutionNotice({ executionId }: { readonly executionId: string }) {
  const t = useTranslation();
  const { data } = useApiQuery(executionWatch({ executionId }));
  if (data === null) return null;
  if (data.heldBy !== null) return <HoldNotice hold={data.heldBy} />;
  const { queued } = data.execution;
  if (queued === null) return null;
  return (
    <p className="flex items-center gap-2 text-sm text-muted-foreground">
      <HourglassIcon aria-hidden className="size-4 shrink-0" />
      {t('Waiting in the queue "{0}", which runs {1} at a time.', queued.name, queued.limit)}
    </p>
  );
}

/** A run that may have acted, or an event that couldn't be applied, and how to go on. */
function HoldNotice({ hold }: { readonly hold: Hold }) {
  const t = useTranslation();
  const { isBusy, act } = useGuardedAction();
  // Its viewer may not see the execution that holds it: then only what holds it shows.
  const { data } = useApiQuery(executionWatch({ executionId: hold.executionId }));
  const executionId = hold.executionId;
  const parked = data?.execution.parked ?? null;
  const reconcile = (reconciliation: { type: "retry" } | { type: "fail"; message: string }) =>
    act(t("Couldn't settle the run"), () =>
      api("programs.reconcile", { executionId, reconciliation, commandId: randomUUID() }),
    );
  const resolve = (action: "retry" | "discard") =>
    act(t("Couldn't settle the event"), () =>
      api("programs.resolveParked", { executionId, action, commandId: randomUUID() }),
    );
  return (
    <section
      role="status"
      className="flex flex-col gap-3 rounded-xl border border-warning/40 bg-warning/8 p-4 text-sm"
    >
      <p className="flex items-start gap-2">
        <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
        {hold.reason === "uncertain"
          ? t(
              "A run was interrupted before it finished, and it may have acted. Someone who controls it decides whether it runs again.",
            )
          : t(
              "An event could not be applied, so nothing after it is. Someone who controls it retries or discards it.",
            )}
      </p>
      {parked !== null && (
        <pre className="whitespace-pre-wrap wrap-anywhere text-xs text-muted-foreground">
          {`${parked.type}: ${parked.error}`}
        </pre>
      )}
      {data?.mayControl === true && (
        <div className="flex flex-wrap gap-2">
          {hold.reason === "uncertain" ? (
            <>
              <Button size="sm" disabled={isBusy} onClick={() => void reconcile({ type: "retry" })}>
                {t("Run again")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={isBusy}
                onClick={() =>
                  void reconcile({ type: "fail", message: "Failed after it was interrupted." })
                }
              >
                {t("Mark failed")}
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" disabled={isBusy} onClick={() => void resolve("retry")}>
                {t("Retry")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={isBusy}
                onClick={() => void resolve("discard")}
              >
                {t("Discard")}
              </Button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
