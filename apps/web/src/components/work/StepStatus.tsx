import { useTranslation } from "~/i18n/locale";
import type { StepView } from "@t45/contracts/resources/Workflows";
import { ChevronDownIcon } from "lucide-react";
import { Fragment, useState } from "react";

import { randomUUID } from "../../lib/utils";
import { api } from "../../rpc/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { ReasonDialog } from "./ReasonDialog";
import { type StepAct, type StepActions, type StepMove, stepStatus } from "./workLogic";

const REASONS = {
  block: {
    title: "Block this step",
    placeholder: "What it's waiting for",
    confirmLabel: "Block",
    send: (view: StepView, reason: string) =>
      api("workflows.blockStep", { stepId: view.step.id, commandId: randomUUID(), reason }),
  },
  cancel: {
    title: "Cancel this item",
    placeholder: "Why it stops here",
    confirmLabel: "Cancel item",
    send: (view: StepView, reason: string) =>
      api("workflows.cancelTicket", { ticketId: view.ticket.id, commandId: randomUUID(), reason }),
  },
} as const;

type StepEvent = StepView["events"][number];

/**
 * The open step's status, like a ticket's: a button naming where it stands that opens the moves
 * the viewer can make from there. Those who oversee the project also cancel the item there, for
 * good. Without a move to make, the status shows as a badge.
 */
export function StepStatus({
  view,
  actions,
  busy,
  act,
  moveOn,
  checkComplete,
}: {
  readonly view: StepView;
  readonly actions: StepActions;
  readonly busy: boolean;
  readonly act: StepAct;
  readonly moveOn: StepMove;
  readonly checkComplete: () => boolean;
}) {
  const t = useTranslation();
  const stepId = view.step.id;
  const { ticket: item } = view;
  const status =
    item.status.type === "cancelled"
      ? ({ label: "Cancelled", variant: "error" } as const)
      : item.status.type === "done"
        ? ({ label: "Done", variant: "success" } as const)
        : stepStatus(view.step);
  const [asking, setAsking] = useState<{
    readonly reason: keyof typeof REASONS | StepEvent;
    readonly open: boolean;
  }>({ reason: "block", open: false });
  const ask = (reason: keyof typeof REASONS | StepEvent) => setAsking({ reason, open: true });
  const markDone = () => {
    if (checkComplete())
      void moveOn(() => api("workflows.markStepDone", { stepId, commandId: randomUUID() }));
  };
  const sendEvent = ({ event, isCompletion = false }: StepEvent, reason?: string) =>
    moveOn(
      () =>
        api("workflows.sendStepEvent", {
          stepId,
          commandId: randomUUID(),
          event,
          ...(reason === undefined ? {} : { reason }),
        }),
      { isLeaving: !isCompletion, isQuiet: reason !== undefined },
    );
  const groups = [
    [
      actions.canMarkDone && view.isCompletedByDone && (
        <MenuItem key="done" onClick={markDone}>
          {t("Mark done")}
        </MenuItem>
      ),
      ...(actions.canMarkDone ? view.events : []).map((event) => (
        <MenuItem
          key={`event-${event.event}`}
          onClick={() => {
            if (event.isCompletion === true && !checkComplete()) return;
            if (event.isReasonRequired === true) ask(event);
            else void sendEvent(event);
          }}
        >
          {event.label}
        </MenuItem>
      )),
    ],
    [
      actions.canBlock && (
        <MenuItem key="block" onClick={() => ask("block")}>
          {t("Block")}
        </MenuItem>
      ),
      actions.canUnblock && (
        <MenuItem
          key="unblock"
          onClick={() =>
            void act(() => api("workflows.unblockStep", { stepId, commandId: randomUUID() }))
          }
        >
          {t("Unblock")}
        </MenuItem>
      ),
    ],
    [
      actions.canCancelTicket && (
        <MenuItem key="cancel" variant="destructive" onClick={() => ask("cancel")}>
          {t("Cancel item")}
        </MenuItem>
      ),
    ],
  ]
    .map((group) => group.filter((entry) => entry !== false))
    .filter((group) => group.length > 0);
  if (groups.length === 0) {
    return (
      <div>
        <Badge variant={status.variant}>{t(status.label)}</Badge>
      </div>
    );
  }
  const { reason } = asking;
  const asked =
    typeof reason === "string"
      ? {
          title: t(REASONS[reason].title),
          placeholder: t(REASONS[reason].placeholder),
          confirmLabel: t(REASONS[reason].confirmLabel),
          confirm: (text: string) => act(() => REASONS[reason].send(view, text), true),
        }
      : {
          title: reason.label,
          placeholder: t("What whoever gets it next should know"),
          confirmLabel: reason.label,
          confirm: (text: string) => sendEvent(reason, text),
        };
  return (
    <div>
      <Menu>
        <MenuTrigger
          disabled={busy}
          aria-label={t("Status: {0}. Change", t(status.label))}
          render={<Button size="sm" />}
        >
          {t(status.label)}
          <ChevronDownIcon />
        </MenuTrigger>
        <MenuPopup align="start">
          {groups.map((group) => (
            <Fragment key={group[0]?.key}>
              {group === groups[0] ? null : <MenuSeparator />}
              {group}
            </Fragment>
          ))}
        </MenuPopup>
      </Menu>
      <ReasonDialog
        key={typeof reason === "string" ? reason : reason.event}
        open={asking.open}
        onOpenChange={(open) => setAsking({ ...asking, open })}
        title={asked.title}
        placeholder={asked.placeholder}
        confirmLabel={asked.confirmLabel}
        isReasonOptional={reason === "cancel"}
        onConfirm={asked.confirm}
      />
    </div>
  );
}
