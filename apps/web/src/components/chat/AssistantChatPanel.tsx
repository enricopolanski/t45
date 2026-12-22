import { useTranslation } from "~/i18n/locale";
import { type ChatId, titleOf } from "@t45/contracts/models/Chat";
import { CheckIcon, HistoryIcon, ListTreeIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { newChatId } from "../../lib/utils";
import { type apiQuery, useApiQuery } from "../../state/rpc";
import { useIsAdmin } from "../../state/session";
import ChatView, { type HeldOn } from "../ChatView";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

interface Conversation {
  readonly chatId: ChatId;
  readonly agentId: string;
}

/**
 * A conversation with one of the assistants of what the page shows, beside it: its latest one, or a
 * new one with the assistant the member chooses.
 */
export function AssistantChatPanel({
  source,
  heldOn,
  historyLabel,
  offers = {},
  prepareSend,
  onClose,
}: {
  /** The assistants, and the conversations with them so far. */
  readonly source: ReturnType<ReturnType<typeof apiQuery<"chats.getStepChat">>>;
  readonly heldOn: HeldOn;
  readonly historyLabel: string;
  /** What assistants offer, by agent, for the member choosing whom to speak with. */
  readonly offers?: Readonly<
    Record<string, { readonly label: string; readonly subtitle: string } | undefined>
  >;
  /** Runs before each message; false keeps the message from being sent. */
  readonly prepareSend?: () => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const t = useTranslation();
  const { data, error, isPending, refresh } = useApiQuery(source);
  // The chat sent to since the panel last opened is the latest, whatever the cache holds.
  useEffect(refresh, [refresh]);
  // The conversation the member opened here, in place of the latest one.
  const [opened, setOpened] = useState<Conversation | null>(null);
  // A new conversation waits for the member to choose whom to speak with.
  const [isChoosing, setIsChoosing] = useState(false);
  const [fallbackId] = useState(newChatId);
  const isAdmin = useIsAdmin();
  // Members see each turn's work as one line; an admin can open every step.
  const [showsWork, setShowsWork] = useState(false);
  const assistants = data?.assistants ?? [];
  const chats = data?.chats ?? [];
  const only = assistants.length === 1 ? assistants[0]! : null;
  const current: Conversation | null = isChoosing
    ? null
    : (opened ??
      chats[0] ??
      (only === null ? null : { chatId: fallbackId, agentId: only.agentId }));
  const nameOf = (agentId: string) =>
    assistants.find((each) => each.agentId === agentId)?.name ?? t("Chat");
  const open = (conversation: Conversation) => {
    setOpened(conversation);
    setIsChoosing(false);
  };
  return (
    <aside
      aria-label={t("Chat")}
      className="flex h-dvh w-[30rem] min-w-0 shrink-0 flex-col border-r bg-background"
    >
      <div className="flex h-(--page-header-height) shrink-0 items-center gap-2 border-b px-4">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {current === null ? t("Chat") : nameOf(current.agentId)}
        </span>
        <Menu
          onOpenChange={(isOpen) => {
            if (!isOpen) return;
            // Keeps the open conversation while the list loads again.
            if (current !== null) setOpened(current);
            refresh();
          }}
        >
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={historyLabel}
                title={historyLabel}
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
                <MenuItem key={chat.chatId} onClick={() => open(chat)}>
                  {chat.chatId === current?.chatId ? <CheckIcon /> : <span className="size-4" />}
                  <span className="max-w-72 truncate">{titleOf(chat)}</span>
                  {assistants.length > 1 ? (
                    <span className="ms-auto ps-3 text-xs text-muted-foreground">
                      {nameOf(chat.agentId)}
                    </span>
                  ) : null}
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
          onClick={() =>
            only === null
              ? setIsChoosing(true)
              : open({ chatId: newChatId(), agentId: only.agentId })
          }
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
      ) : data === null || (opened === null && isPending) ? null : current === null ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
          <p className="text-sm text-muted-foreground">{t("Who do you want to speak with?")}</p>
          {assistants.map((each) => {
            const offer = offers[each.agentId];
            return (
              <button
                key={each.agentId}
                type="button"
                className="flex w-72 flex-col gap-0.5 rounded-lg border px-4 py-2.5 text-left text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                onClick={() => open({ chatId: newChatId(), agentId: each.agentId })}
              >
                <span className="font-medium">
                  {offer === undefined ? t("Speak with {0}", each.name) : offer.label}
                </span>
                {offer === undefined ? null : (
                  <span className="text-xs text-muted-foreground">{offer.subtitle}</span>
                )}
              </button>
            );
          })}
        </div>
      ) : (
        <ChatView
          key={current.chatId}
          chatId={current.chatId}
          sessionId={null}
          newAgentId={current.agentId}
          newProjectId={null}
          heldOn={heldOn}
          foldsWork={!showsWork}
          {...(prepareSend && { prepareSend })}
        />
      )}
    </aside>
  );
}
