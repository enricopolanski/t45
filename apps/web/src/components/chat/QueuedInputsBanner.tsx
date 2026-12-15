import { useTranslation } from "~/i18n/locale";
import type { PendingInput } from "@t45/contracts/resources/Chats";
import { replaceComposerContextReferences } from "@t45/core/composerContextReferences";
import { ListOrderedIcon, RotateCcwIcon } from "lucide-react";
import { useState, useTransition } from "react";

import { keepComposerFocus } from "~/components/chat/composerLayout";
import { attachmentUrl } from "~/lib/attachmentUrl";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerBanner } from "./ComposerBanner";

type InputAction = (input: PendingInput) => Promise<unknown>;

/**
 * Messages the agent doesn't have, above the composer. A queued one can be cancelled until the
 * agent takes it up, then it leaves this list and shows in the conversation. One a stopped or lost
 * turn had taken may have been acted on, so it waits here, interrupted, until it is sent again or
 * discarded.
 */
export function QueuedInputsBanner(props: {
  readonly inputs: ReadonlyArray<PendingInput>;
  readonly onCancel: InputAction;
  readonly onResend: InputAction;
}) {
  const t = useTranslation();
  const [expanded, setExpanded] = useState(true);
  const { inputs } = props;
  return (
    <ComposerBanner.Root
      role="region"
      aria-label={t(
        inputs.length === 1 ? "{0} queued message" : "{0} queued messages",
        inputs.length,
      )}
      aria-live="polite"
      data-chat-composer-collapsed-controls="true"
    >
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <CollapsibleTrigger
          render={<ComposerBanner.Row render={<button type="button" />} />}
          aria-label={expanded ? t("Collapse queued messages") : t("Expand queued messages")}
          onPointerDown={keepComposerFocus}
        >
          <ComposerBanner.Icon>
            <ListOrderedIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content className="text-muted-foreground">
            {inputs.some((input) => input.state === "queued") ? t("Queued") : t("Interrupted")}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <ComposerBanner.Count>{inputs.length}</ComposerBanner.Count>
            <ComposerBanner.ToggleIcon expanded={expanded} />
          </ComposerBanner.Actions>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <ComposerBanner.Scroll className="max-h-32">
            <ComposerBanner.Children render={<ol />}>
              {inputs.map((input) => (
                <QueuedInputRow
                  key={input.inputId}
                  input={input}
                  onCancel={props.onCancel}
                  onResend={props.onResend}
                />
              ))}
            </ComposerBanner.Children>
          </ComposerBanner.Scroll>
        </CollapsiblePanel>
      </Collapsible>
    </ComposerBanner.Root>
  );
}

function QueuedInputRow({
  input,
  onCancel,
  onResend,
}: {
  input: PendingInput;
  onCancel: InputAction;
  onResend: InputAction;
}) {
  const t = useTranslation();
  const [isActing, startAction] = useTransition();
  const isInterrupted = input.state === "interrupted";
  const images = input.attachments.filter((attachment) => attachment.type === "image");
  const previewText = replaceComposerContextReferences(input.text, (reference) =>
    reference.kind === "image" && images.length > 0 ? "" : reference.label,
  ).trim();
  return (
    <ComposerBanner.Row render={<li />} className="relative rounded-sm">
      <ComposerBanner.Icon />
      <ComposerBanner.Content className="text-foreground/80">
        {isInterrupted ? (
          <span className="shrink-0 font-medium text-muted-foreground">{t("Interrupted")}</span>
        ) : null}
        {images.length > 0 ? (
          <span className="flex shrink-0 items-center gap-0.5">
            {images.map((image) => (
              <span
                key={image.id}
                className="size-4 overflow-hidden rounded border border-border/70 bg-background"
              >
                <img
                  src={attachmentUrl(image)}
                  alt={image.name}
                  className="size-full object-cover"
                />
              </span>
            ))}
          </span>
        ) : null}
        <Tooltip>
          <TooltipTrigger render={<span className="min-w-0 flex-1 truncate" />}>
            {previewText}
          </TooltipTrigger>
          <TooltipPopup side="top" className="max-w-96 break-words">
            {previewText}
          </TooltipPopup>
        </Tooltip>
      </ComposerBanner.Content>
      <ComposerBanner.Actions>
        {isInterrupted ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("Try again")}
                  disabled={isActing}
                  onClick={() =>
                    startAction(async () => {
                      await onResend(input);
                    })
                  }
                >
                  <RotateCcwIcon className="size-3.5" />
                </Button>
              }
            />
            <TooltipPopup>{t("Try again")}</TooltipPopup>
          </Tooltip>
        ) : null}
        <Tooltip>
          <TooltipTrigger
            render={
              <ComposerBanner.Dismiss
                aria-label={isInterrupted ? t("Discard") : t("Cancel queued message")}
                disabled={isActing}
                onClick={() =>
                  startAction(async () => {
                    await onCancel(input);
                  })
                }
              />
            }
          />
          <TooltipPopup>{isInterrupted ? t("Discard") : t("Cancel")}</TooltipPopup>
        </Tooltip>
      </ComposerBanner.Actions>
    </ComposerBanner.Row>
  );
}
