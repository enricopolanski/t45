import { useNavigate } from "@tanstack/react-router";
import { BotIcon, type LucideIcon, WorkflowIcon } from "lucide-react";
import { useState } from "react";

import { useTranslation } from "~/i18n/locale";

import { useSubmit } from "../../hooks/useSubmit";
import { api } from "../../rpc/api";
import { chartAutomationList } from "../../state/agents";
import { appAtomRegistry } from "../../state/atomRegistry";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Input } from "../ui/input";

function KindButton({
  Icon,
  title,
  description,
  onClick,
}: {
  readonly Icon: LucideIcon;
  readonly title: string;
  readonly description: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full cursor-pointer items-start gap-3 rounded-xl border bg-card p-4 text-start outline-none hover:border-primary focus-ring"
    >
      <Icon aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-col gap-1">
        <span className="text-sm font-semibold">{title}</span>
        <span className="text-sm text-muted-foreground">{description}</span>
      </span>
    </button>
  );
}

/** Asks which kind of automation to make. A statechart automation is made here, from its name. */
export function NewAutomationDialog({
  onSelectAgent,
  onClose,
}: {
  readonly onSelectAgent: () => void;
  readonly onClose: () => void;
}) {
  const t = useTranslation();
  const navigate = useNavigate();
  const [isStatechart, setIsStatechart] = useState(false);
  const [title, setTitle] = useState("");
  const { error, pending, onSubmit } = useSubmit(async () => {
    const { id } = await api("chartAutomations.create", { title: title.trim() });
    appAtomRegistry.refresh(chartAutomationList);
    await navigate({ to: "/settings/automations/statecharts/$id", params: { id } });
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogPopup>
        {isStatechart ? (
          <form onSubmit={onSubmit}>
            <DialogHeader>
              <DialogTitle>{t("New statechart automation")}</DialogTitle>
              <DialogDescription>
                {t("It starts with a small example drawing for you to change.")}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <Fieldset disabled={pending}>
                <Field label={t("Name")}>
                  <Input
                    autoFocus
                    required
                    maxLength={200}
                    placeholder={t("e.g. Approve an invoice")}
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </Field>
                {error !== null && <ErrorText text={error} />}
              </Fieldset>
            </DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" size="sm" disabled={pending} />}>
                {t("Cancel")}
              </DialogClose>
              <Button type="submit" size="sm" disabled={pending || title.trim() === ""}>
                {t("Create automation")}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t("New automation")}</DialogTitle>
              <DialogDescription>{t("Choose what kind of automation to make.")}</DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <KindButton
                Icon={BotIcon}
                title={t("Agent automation")}
                description={t(
                  "An agent works on a prompt: by hand, by itself on a schedule, or on workflow steps.",
                )}
                onClick={onSelectAgent}
              />
              <KindButton
                Icon={WorkflowIcon}
                title={t("Statechart automation")}
                description={t(
                  "A process you draw step by step, with TypeScript code from programmers. It can't run yet.",
                )}
                onClick={() => setIsStatechart(true)}
              />
            </DialogPanel>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
