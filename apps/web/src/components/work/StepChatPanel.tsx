import { useTranslation } from "~/i18n/locale";

import { apiQuery } from "../../state/rpc";
import { AssistantChatPanel } from "../chat/AssistantChatPanel";

export const stepChats = apiQuery("chats.getStepChat");

/** A conversation with one of the step's assistants, beside the step. */
export function StepChatPanel({
  ticketId,
  stepId,
  onClose,
}: {
  readonly ticketId: string;
  readonly stepId: string;
  readonly onClose: () => void;
}) {
  const t = useTranslation();
  return (
    <AssistantChatPanel
      source={stepChats({ stepId })}
      heldOn={{ step: { ticketId, stepId } }}
      historyLabel={t("Chats on this step")}
      offers={{
        "step-chat": {
          label: t("Speak with assistant"),
          subtitle: t("Helps you to interact with the current data"),
        },
        "script-assistant": {
          label: t("Speak with programmer"),
          subtitle: t("Helps you to program the calculator and the Excel exporter"),
        },
      }}
      onClose={onClose}
    />
  );
}
