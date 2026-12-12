import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "~/i18n/locale";
import type { StepView } from "@t45/contracts/resources/Workflows";
import { ChevronDownIcon } from "lucide-react";
import { Fragment, useState } from "react";

import { api } from "../../rpc/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { readMessageData } from "./ProgramResult";
import { ReasonDialog } from "./ReasonDialog";
import { type StepAct, type StepActions, stepStatus } from "./workLogic";

const REASONS = {
  block: {
    title: "Block this step",
    placeholder: "What it's waiting for",
    confirmLabel: "Block",
    send: (view: StepView, reason: string) =>
      api("workflows.blockStep", { stepId: view.step.id, reason }),
  },
  cancel: {
    title: "Cancel this item",
    placeholder: "Why it stops here",
    confirmLabel: "Cancel item",
    send: (view: StepView, reason: string) =>
      api("workflows.cancelTicket", { ticketId: view.ticket.id, reason }),
  },
} as const;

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
  onMarkDone,
}: {
  readonly view: StepView;
  readonly actions: StepActions;
  readonly busy: boolean;
  readonly act: StepAct;
  readonly onMarkDone: () => void;
}) {
  const t = useTranslation();
  const navigate = useNavigate();
  const stepId = view.step.id;
  const { ticket: item } = view;
  const status =
    item.status.type === "cancelled"
      ? ({ label: "Cancelled", variant: "error" } as const)
      : item.status.type === "done"
        ? ({ label: "Done", variant: "success" } as const)
        : stepStatus(view.step);
  const [message, setMessage] = useState<string | null>(null);
  const [asking, setAsking] = useState({ reason: "block" as keyof typeof REASONS, open: false });
  const ask = (reason: keyof typeof REASONS) => setAsking({ reason, open: true });
  const groups = [
    view.messages.map((name) => (
      <MenuItem key={name} onClick={() => setMessage(name)}>
        {name}
      </MenuItem>
    )),
    [
      actions.canMarkDone && (
        <MenuItem key="done" onClick={onMarkDone}>
          {t("Mark done")}
        </MenuItem>
      ),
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
          onClick={() => void act(() => api("workflows.unblockStep", { stepId }))}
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
  const reason = REASONS[asking.reason];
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
      {message !== null && (
        <ReasonDialog
          open
          onOpenChange={(open) => {
            if (!open) setMessage(null);
          }}
          title={message}
          placeholder={t("Event data (JSON or text)")}
          confirmLabel={t("Send")}
          isReasonOptional
          onConfirm={(text) =>
            act(async () => {
              const data = readMessageData(text);
              const { nextStepId } = await api("workflows.sendEvent", {
                stepId,
                event: { type: message, data },
              });
              if (nextStepId === null) await navigate({ to: "/my-work" });
              else if (nextStepId !== stepId)
                await navigate({ to: "/my-work/$stepId", params: { stepId: nextStepId } });
            }, true)
          }
        />
      )}
      <ReasonDialog
        key={asking.reason}
        open={asking.open}
        onOpenChange={(open) => setAsking({ ...asking, open })}
        title={t(reason.title)}
        placeholder={t(reason.placeholder)}
        confirmLabel={t(reason.confirmLabel)}
        isReasonOptional={asking.reason === "cancel"}
        onConfirm={(text) => act(() => reason.send(view, text), true)}
      />
    </div>
  );
}
