import { useTranslation } from "~/i18n/locale";
import { type ChatId, titleOf } from "@t45/contracts/models/Chat";
import { CheckIcon, HistoryIcon, ListTreeIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { newChatId } from "../../lib/utils";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { useIsAdmin } from "../../state/session";
import ChatView from "../ChatView";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

export const stepChats = apiQuery("chats.getStepChat");

/** A conversation with the step's assistant, beside the step: its latest one, or a new one. */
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
  const step = { ticketId, stepId };
  const { data, error, isPending, refresh } = useApiQuery(stepChats(step));
  // The chat sent to since the panel last opened is the latest, whatever the cache holds.
  useEffect(refresh, [refresh]);
  // The conversation the member opened here, in place of the latest one.
  const [picked, setPicked] = useState<ChatId | null>(null);
  const [fallbackId] = useState(newChatId);
  const isAdmin = useIsAdmin();
  // Members see each turn's work as one line; an admin can open every step.
  const [showsWork, setShowsWork] = useState(false);
  const assistant = data?.assistants[0] ?? null;
  const chats = data?.chats ?? [];
  const chatId = picked ?? chats[0]?.chatId ?? fallbackId;
  return (
    <aside
      aria-label={t("Chat")}
      className="flex h-dvh w-[30rem] min-w-0 shrink-0 flex-col border-r bg-background"
    >
      <div className="flex h-(--page-header-height) shrink-0 items-center gap-2 border-b px-4">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {assistant?.name ?? t("Chat")}
        </span>
        <Menu
          onOpenChange={(isOpen) => {
            if (!isOpen) return;
            // Keeps the open conversation while the list loads again.
            setPicked(chatId);
            refresh();
          }}
        >
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t("Chats on this step")}
                title={t("Chats on this step")}
              />
            }
          >
            <HistoryIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {chats.length === 0 ? (
              <MenuItem disabled>{t("No chats yet")}</MenuItem>
            ) : (
              chats.map((chat) => (
                <MenuItem key={chat.chatId} onClick={() => setPicked(chat.chatId)}>
                  {chat.chatId === chatId ? <CheckIcon /> : <span className="size-4" />}
                  <span className="max-w-72 truncate">{titleOf(chat)}</span>
                </MenuItem>
              ))
            )}
          </MenuPopup>
        </Menu>
        {isAdmin ? (
          <Button
            size="icon-sm"
            variant={showsWork ? "secondary" : "ghost"}
            aria-label={t("Show every step")}
            aria-pressed={showsWork}
            title={t("Show every step")}
            onClick={() => setShowsWork(!showsWork)}
          >
            <ListTreeIcon />
          </Button>
        ) : null}
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("New chat")}
          title={t("New chat")}
          onClick={() => setPicked(newChatId())}
        >
          <PlusIcon />
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label={t("Close chat")} onClick={onClose}>
          <XIcon />
        </Button>
      </div>
      {error !== null ? (
        <div className="p-4">
          <ErrorText text={error} />
        </div>
      ) : data === null || assistant === null || (picked === null && isPending) ? null : (
        <ChatView
          key={chatId}
          chatId={chatId}
          sessionId={null}
          newAgentId={assistant.agentId}
          newProjectId={null}
          step={step}
          foldsWork={!showsWork}
        />
      )}
    </aside>
  );
}
