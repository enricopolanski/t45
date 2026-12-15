import { useTranslation } from "~/i18n/locale";
import { type ChatId } from "@t45/contracts/models/Chat";
import type { ChatAttachment } from "@t45/contracts/models/Attachment";
import type { ChatMessage, ChatSession, PendingInput } from "@t45/contracts/resources/Chats";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import type { Session } from "@opencode/schema/session";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t45/core/composerContextReferences";
import * as DateTime from "effect/DateTime";
import {
  BotIcon,
  BrainIcon,
  CircleStopIcon,
  DownloadIcon,
  FileIcon,
  Minimize2Icon,
  SparklesIcon,
  TerminalIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import {
  createContext,
  memo,
  use,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { formatAttachmentSize } from "~/lib/attachmentFiles";
import { attachmentUrl } from "~/lib/attachmentUrl";
import { inlineContextReferencesToLabels } from "~/lib/composerContextReferences";
import { cn } from "~/lib/utils";
import {
  chats,
  type ChatSessionKey,
  type NativeAssistantPart,
  type NativeToolPart,
  useChatSessionView,
} from "../../state/chats";
import { useApiQuery } from "../../state/rpc";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { Markdown, type MarkdownContextReference } from "../markdown/Markdown";
import { FileChip, ImageChipButton, UnresolvedChip } from "../ContextChip";
import { CopyButton } from "../CopyButton";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "../ui/tooltip";
import {
  assistantText,
  boundText,
  firstLine,
  isShownMessage,
  subagentSessionId,
  toolLabel,
  isWorkflowDraftCall,
  toolOutputText,
  userMessageContent,
  workflowDraftOf,
  type UserMessageContent,
} from "./chatMessages.logic";
import { useRegisterTimeline } from "./ChatCanvas";
import type { ImageGallery } from "./ExpandedImageDialog";
import { ShellCommandBlock } from "./ShellCommandBlock";
import { resolveTimelineIsAtEnd, timelineContentOverflowsViewport } from "./timelineScroll";
import { WorkflowDraftCard } from "./WorkflowDraftCard";
import { WorkLogRow } from "./WorkLog";

interface TimelineShared {
  /** Null for a chat kept as a record, whose messages are whole and whose files are gone. */
  readonly chatId: ChatId | null;
  readonly sessions: ReadonlyArray<ChatSession>;
  readonly onImageExpand: (gallery: ImageGallery) => void;
  readonly onOpenSession: (sessionId: Session.ID) => void;
  /** Folded, each turn's agent messages by the first one's id: their work shows as one line. */
  readonly workRuns: ReadonlyMap<string, ReadonlyArray<ChatMessage>> | null;
}

const TimelineCtx = createContext<TimelineShared>(null!);

export interface ChatTimelineHistory {
  readonly hasEarlier: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onLoadEarlier: () => void;
}

const TIMELINE_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  // Composer inset changes must not move visible messages; new rows and row growth still follow.
  on: { dataChange: true, footerLayout: false, itemLayout: true, layout: true },
} as const;

// Screen readers skim a transcript by heading; the chat title is an <h2>.
function MessageAuthorHeading({ children }: { children: string }) {
  return <h3 className="sr-only select-none">{children}</h3>;
}

const keyExtractor = (message: ChatMessage) => message.message.id;
const getItemType = (message: ChatMessage) => message.message.type;

const NO_MESSAGES: ReadonlyArray<ChatMessage> = [];

/** Each turn's agent messages, by the first one's id. */
function workRunsOf(messages: ReadonlyArray<ChatMessage>) {
  const runs = new Map<string, Array<ChatMessage>>();
  let run: Array<ChatMessage> | null = null;
  for (const message of messages) {
    if (message.message.type === "user") run = null;
    if (message.message.type !== "assistant") continue;
    if (run === null) {
      run = [];
      runs.set(message.message.id, run);
    }
    run.push(message);
  }
  return runs;
}

const isWorkPart = (part: NativeAssistantPart) =>
  part.type === "reasoning" ? part.text.trim() !== "" : part.type !== "text";

/**
 * The open session's messages as OpenCode keeps them, oldest first, virtualized. It is the one
 * part of the chat that reads them, so streamed words re-render it alone, and each row is
 * memoized on its message, so a streamed delta re-renders only the message it lands in.
 */
export const ChatTimeline = memo(function ChatTimeline(props: {
  readonly chatId: ChatId;
  readonly sessionKey: ChatSessionKey;
  readonly sessions: ReadonlyArray<ChatSession>;
  /** The agent is at work and no streaming message shows it yet. */
  readonly working: boolean;
  /** Messages on their way into the conversation, shown at its end until they are there. */
  readonly sending: ReadonlyArray<PendingInput>;
  readonly listRef: React.RefObject<LegendListRef | null>;
  readonly history: ChatTimelineHistory | null;
  readonly onImageExpand: (gallery: ImageGallery) => void;
  readonly onOpenSession: (sessionId: Session.ID) => void;
  readonly composerInset: number;
  readonly liveFollowEnabled: boolean;
  readonly onIsAtEndChange: (isAtEnd: boolean) => void;
  readonly onContentOverflowChange: (overflows: boolean) => void;
  readonly emptyPlaceholder: "prompt" | "blank";
  readonly topFadeEnabled: boolean;
  /** Each turn's thinking and tool calls fold into one line. */
  readonly foldsWork?: boolean;
}) {
  const t = useTranslation();
  const { listRef, history, onIsAtEndChange, onContentOverflowChange, composerInset } = props;
  const view = useChatSessionView(props.sessionKey);
  const sessionMessages = view.status === "ready" ? view.messages : NO_MESSAGES;
  const messages = sessionMessages.filter(isShownMessage);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const measureOverflow = () =>
    timelineContentOverflowsViewport(listRef.current?.getState(), composerInset);
  // LegendList lays rows out from layout effects; the next frame reads settled positions.
  const overflowFrame = useRef<number | null>(null);
  const reportOverflow = () => {
    if (overflowFrame.current !== null) return;
    overflowFrame.current = requestAnimationFrame(() => {
      overflowFrame.current = null;
      onContentOverflowChange(measureOverflow());
    });
  };
  useEffect(
    () => () => {
      if (overflowFrame.current !== null) cancelAnimationFrame(overflowFrame.current);
    },
    [],
  );
  useLayoutEffect(() => {
    onContentOverflowChange(messages.length > 0 && measureOverflow());
  }, [measureOverflow, messages.length, onContentOverflowChange]);

  // Only the member leaves the live end: content growing under a following list can read as
  // "not at the end" for a frame, which must not stop the follow.
  const memberScrolledRef = useRef(false);
  useEffect(() => {
    if (!viewport) return;
    const scrolled = () => {
      memberScrolledRef.current = true;
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) scrolled();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (["PageUp", "ArrowUp", "Home"].includes(event.key)) scrolled();
    };
    viewport.addEventListener("wheel", onWheel, { passive: true });
    viewport.addEventListener("touchmove", scrolled, { passive: true });
    viewport.addEventListener("pointerdown", scrolled, { passive: true });
    viewport.addEventListener("keydown", onKeyDown);
    return () => {
      viewport.removeEventListener("wheel", onWheel);
      viewport.removeEventListener("touchmove", scrolled);
      viewport.removeEventListener("pointerdown", scrolled);
      viewport.removeEventListener("keydown", onKeyDown);
    };
  }, [viewport]);
  const handleScroll = () => {
    const isAtEnd = resolveTimelineIsAtEnd(listRef.current?.getState());
    if (isAtEnd === true) memberScrolledRef.current = false;
    if (
      isAtEnd !== undefined &&
      (isAtEnd || memberScrolledRef.current || !props.liveFollowEnabled)
    ) {
      onIsAtEndChange(isAtEnd);
    }
    reportOverflow();
  };

  const workRuns = props.foldsWork === true ? workRunsOf(messages) : null;
  const shared = useMemo<TimelineShared>(
    () => ({
      chatId: props.chatId,
      sessions: props.sessions,
      onImageExpand: props.onImageExpand,
      onOpenSession: props.onOpenSession,
      workRuns,
    }),
    [props.chatId, props.onImageExpand, props.onOpenSession, props.sessions, workRuns],
  );
  const header = (
    <>
      <div className={props.topFadeEnabled ? "h-(--chat-scroll-fade-height)" : "h-3 sm:h-4"} />
      {history ? <TimelineHistoryControl {...history} /> : null}
    </>
  );
  const footer = (
    <>
      {props.sending.map((input) => (
        <SendingRow key={input.inputId} input={input} />
      ))}
      <div aria-hidden={!props.working}>
        {props.working ? <WorkingRow /> : null}
        <div style={{ height: composerInset }} />
        <div className="h-3 sm:h-4" />
      </div>
    </>
  );
  const registerTimeline = useRegisterTimeline();
  const setList = (list: LegendListRef | null) => {
    listRef.current = list;
    registerTimeline(list?.getScrollableNode() ?? null);
  };
  const renderItem = ({ item }: { item: ChatMessage }) => (
    <div className="chat-content-lane overflow-x-clip">
      <ChatMessageRow message={item} />
    </div>
  );

  if (messages.length === 0 && !props.working && history === null) {
    return props.emptyPlaceholder === "blank" ? (
      // The theme surface keeps a loading chat from showing the window behind it.
      <div className="h-full min-h-0 bg-background" />
    ) : (
      <div className="flex h-full items-center justify-center">
        <p className="text-sm text-muted-foreground/30">
          {t("Send a message to start the conversation.")}
        </p>
      </div>
    );
  }

  return (
    <TimelineCtx value={shared}>
      <TooltipScrollDismissArea ref={setViewport} className="relative h-full min-h-0">
        <LegendList<ChatMessage>
          ref={setList}
          data={messages}
          keyExtractor={keyExtractor}
          getItemType={getItemType}
          renderItem={renderItem}
          estimatedItemSize={90}
          initialScrollAtEnd
          maintainScrollAtEnd={props.liveFollowEnabled ? TIMELINE_MAINTAIN_SCROLL_AT_END : false}
          maintainVisibleContentPosition
          maintainScrollAtEndThreshold={1}
          onScroll={handleScroll}
          onItemSizeChanged={reportOverflow}
          className={cn(
            "messages-timeline-scroll scrollbar-gutter-both h-full min-h-0 overflow-x-hidden overscroll-y-contain [overflow-anchor:none]",
            props.topFadeEnabled && "topbar-scroll-fade",
          )}
          ListHeaderComponent={header}
          ListFooterComponent={footer}
        />
      </TooltipScrollDismissArea>
    </TimelineCtx>
  );
});

const RECORDED: TimelineShared = {
  chatId: null,
  sessions: [],
  onImageExpand: () => {},
  onOpenSession: () => {},
  workRuns: null,
};

/**
 * A chat kept as a record, such as a benchmark attempt's, read as its chat shows it: the shown
 * messages, whole, with their tool calls' inputs and outputs. It opens at its end, as a chat does;
 * `focusId` scrolls its message into view and marks it.
 */
export function ChatTranscript({
  messages,
  focusId,
}: {
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly focusId?: string | undefined;
}) {
  const focused = useRef<HTMLDivElement | null>(null);
  const end = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (focusId === undefined) end.current?.scrollIntoView({ block: "end" });
    else focused.current?.scrollIntoView({ block: "center" });
  }, [focusId]);
  return (
    <TimelineCtx value={RECORDED}>
      {messages.map((message) => {
        const isFocused = message.message.id === focusId;
        return (
          <div
            key={message.message.id}
            ref={isFocused ? focused : undefined}
            className={cn(
              "chat-content-lane overflow-x-clip rounded-lg",
              isFocused && "ring-2 ring-warning/60 ring-offset-4 ring-offset-background",
            )}
          >
            <ChatMessageRow message={message} />
          </div>
        );
      })}
      <div ref={end} />
    </TimelineCtx>
  );
}

function TimelineHistoryControl(props: ChatTimelineHistory) {
  const t = useTranslation();
  return (
    <div className="chat-content-lane flex flex-col items-center gap-1.5 pb-2">
      {props.hasEarlier ? (
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={props.loading}
          onClick={props.onLoadEarlier}
        >
          {props.loading ? t("Loading earlier messages…") : t("Load earlier messages")}
        </Button>
      ) : null}
      {props.error && <ErrorText text={props.error} />}
    </div>
  );
}

function WorkingRow() {
  const t = useTranslation();
  return (
    <div className="chat-content-lane">
      <div role="status" className="flex h-6 items-center px-1 pb-2 text-sm text-muted-foreground">
        {t("Working…")}
      </div>
    </div>
  );
}

function MessageTime({ at }: { at: DateTime.Utc }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<p className="text-muted-foreground text-xs tabular-nums" />}>
        {formatDayAwareTimestamp(at)}
      </TooltipTrigger>
      <TooltipPopup>{formatChatTimestampTooltip(at)}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * A message read cut short loads whole on demand, through `chats.getMessage`. Only a finished one
 * does: a whole copy of a live message would stop following it.
 */
function useWholeMessage(message: ChatMessage) {
  const { chatId } = use(TimelineCtx);
  const [wanted, setWanted] = useState(false);
  const loadable = message.isTruncated && message.state !== "live";
  const query = useApiQuery(
    wanted && loadable && chatId !== null
      ? chats.message({ chatId, sessionId: message.sessionId, messageId: message.message.id })
      : null,
  );
  const whole = loadable && query.data?.message.id === message.message.id ? query.data : null;
  return {
    message: whole ?? message,
    cut: message.isTruncated && whole === null,
    /** Whether loading it is held back until the message finishes, or under way. */
    waiting: query.isPending || (message.isTruncated && !loadable),
    error: query.error,
    loadWhole: () => setWanted(true),
  };
}

type WholeMessage = ReturnType<typeof useWholeMessage>;

const ChatMessageRow = memo(function ChatMessageRow({ message }: { message: ChatMessage }) {
  const { workRuns } = use(TimelineCtx);
  const native = message.message;
  // Folded, an agent message with only work shows in its turn's line.
  if (
    workRuns !== null &&
    native.type === "assistant" &&
    !workRuns.has(native.id) &&
    !native.content.some((part) => part.type === "text")
  )
    return null;
  return (
    <div data-message-row className="pb-4">
      <MessageBody message={message} />
    </div>
  );
});

function MessageBody({ message }: { message: ChatMessage }) {
  const t = useTranslation();
  const native = message.message;
  switch (native.type) {
    case "user":
      return <UserMessageRow message={message} />;
    case "assistant":
      return <AssistantMessageRow message={message} />;
    case "shell":
      return <ShellMessageRow message={message} />;
    case "compaction":
      if (native.status === "failed")
        return (
          <ErrorText
            className="mx-1 my-0.5"
            text={t("Compacting failed: {0}", native.error.message)}
          />
        );
      return (
        <TimelineDivider
          icon={Minimize2Icon}
          label={
            native.status === "running"
              ? t("Compacting the conversation…")
              : t("Conversation compacted")
          }
        />
      );
    case "idle":
      return native.outcome === "failed" ? (
        <ErrorText className="mx-1 my-0.5" text={t("The agent stopped on an error")} />
      ) : (
        <TimelineDivider icon={CircleStopIcon} label={t("Interrupted")} />
      );
    case "synthetic":
    case "system":
      return <NoteRow text={native.description ?? native.text} />;
    case "skill":
      return <NoteRow text={t("Loaded the {0} skill", native.name)} />;
    case "agent-switched":
      return <NoteRow text={t("Switched to the {0} agent", native.agent)} />;
    case "model-switched":
      return <NoteRow text={t("Switched to {0}", native.model.id)} />;
    case "location-switched":
      return null;
  }
}

function TimelineDivider({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <div
      role="separator"
      aria-label={label}
      className="flex w-full items-center gap-3 py-1 text-muted-foreground text-xs"
    >
      <span className="h-px flex-1 bg-border/70" />
      <span className="flex shrink-0 items-center gap-1.5">
        <Icon aria-hidden="true" className="size-3" />
        {label}
      </span>
      <span className="h-px flex-1 bg-border/70" />
    </div>
  );
}

/** A line T45 or OpenCode added to the conversation: a refused message, a skill, a switch. */
function NoteRow({ text }: { text: string }) {
  const ctx = use(TimelineCtx);
  const first = firstLine(text);
  return (
    <div className="pb-2">
      <WorkLogRow
        icon={<SparklesIcon className="size-3.5 text-icon-muted" aria-hidden />}
        label={<span className="text-muted-foreground">{first}</span>}
        details={
          first.length < text.trim().length ? (
            <Markdown
              text={text}
              className="text-muted-foreground"
              lineBreaks
              onImageExpand={ctx.onImageExpand}
            />
          ) : undefined
        }
      />
    </div>
  );
}

const toolOutputClassName =
  "cursor-text whitespace-pre-wrap break-words font-mono text-secondary-label text-(length:--font-size-code) leading-relaxed select-text";

/** What a command or tool call ran and printed, cut to a preview it can show whole. */
function ToolOutput({
  command,
  output,
  whole,
}: {
  command: string | null;
  output: string;
  whole: WholeMessage;
}) {
  const t = useTranslation();
  const [full, setFull] = useState(false);
  const preview = full ? { text: output, cut: false } : boundText(output);
  return (
    <>
      {command !== null ? (
        <div className={toolOutputClassName}>
          <ShellCommandBlock command={command} />
        </div>
      ) : null}
      <pre className={toolOutputClassName}>{preview.text || t("No output")}</pre>
      {preview.cut || whole.cut ? (
        <LoadWholeButton
          whole={whole}
          label={full && whole.waiting ? t("Loading the full output…") : t("Show the full output")}
          onClick={() => {
            setFull(true);
            whole.loadWhole();
          }}
        />
      ) : null}
    </>
  );
}

function ShellMessageRow({ message }: { message: ChatMessage }) {
  const whole = useWholeMessage(message);
  const native = whole.message.message;
  if (native.type !== "shell") return null;
  return (
    <div className="pb-2">
      <WorkLogRow
        icon={<TerminalIcon className="size-3.5 text-icon-muted" aria-hidden />}
        label={<span className="font-mono">{native.command}</span>}
        details={
          <ToolOutput command={native.command} output={native.output?.output ?? ""} whole={whole} />
        }
      />
    </div>
  );
}

function LoadWholeButton({
  whole,
  label,
  onClick,
}: {
  whole: WholeMessage;
  label: string;
  onClick?: () => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={whole.waiting}
        onClick={onClick ?? whole.loadWhole}
      >
        {label}
      </Button>
      {whole.error && <ErrorText text={whole.error} />}
    </div>
  );
}

function UserMessageRow({ message }: { message: ChatMessage }) {
  const whole = useWholeMessage(message);
  const native = whole.message.message;
  if (native.type !== "user") return null;
  return (
    <UserBubble
      content={userMessageContent(native)}
      at={native.time.created}
      onExpand={whole.loadWhole}
    />
  );
}

/** A message on its way into the conversation, as the member's until the agent has it. */
function SendingRow({ input }: { input: PendingInput }) {
  // Pending inputs show attachment references as labels until the agent takes the message.
  const content = {
    text: inlineContextReferencesToLabels(input.text),
    attachments: input.attachments,
  };
  return (
    <div className="chat-content-lane overflow-x-clip">
      <div data-message-row className="pb-4">
        <UserBubble content={content} at={input.createdAt} />
      </div>
    </div>
  );
}

/** A message the member sent: its pictures, its files, and its text with chips. */
function UserBubble({
  content,
  at,
  onExpand,
}: {
  content: UserMessageContent;
  at: DateTime.Utc;
  onExpand?: () => void;
}) {
  const t = useTranslation();
  const { chatId, onImageExpand } = use(TimelineCtx);
  // A recorded chat's files are gone, so they show by name only.
  const isServed = chatId !== null;
  const images = content.attachments.flatMap((attachment) =>
    attachment.type === "image" && isServed ? [attachment] : [],
  );
  const files = content.attachments.flatMap((attachment) =>
    attachment.type === "file" || !isServed ? [attachment] : [],
  );
  const gallery = images.map((image) => ({ src: attachmentUrl(image), name: image.name }));
  const openImage = (index: number) => onImageExpand({ images: gallery, index });
  const attachmentsById = new Map<string | undefined, ChatAttachment>(
    content.attachments.map((attachment) => [attachment.contextId, attachment]),
  );
  const renderContextReference = (reference: MarkdownContextReference) => {
    const attachment = attachmentsById.get(reference.contextId);
    const imageIndex =
      reference.kind === "image" && attachment?.type === "image" ? images.indexOf(attachment) : -1;
    if (attachment && imageIndex >= 0) {
      return (
        <ImageChipButton
          name={attachment.name}
          previewUrl={gallery[imageIndex]?.src}
          size={formatAttachmentSize(attachment.sizeBytes)}
          onClick={() => openImage(imageIndex)}
        />
      );
    }
    if (reference.kind === "file" && attachment?.type === "file") {
      const size = formatAttachmentSize(attachment.sizeBytes);
      return (
        <FileChip
          name={attachment.name}
          size={size}
          {...(isServed ? { href: attachmentUrl(attachment) } : {})}
          tooltip={`${attachment.name}\n${size}`}
        />
      );
    }
    return (
      <UnresolvedChip label={reference.label} tooltip={t("This context is no longer available.")} />
    );
  };
  // A file with a chip in the prose needs no row of its own; pictures always show.
  const chipped = new Set(
    collectComposerContextReferences(content.text).map((occurrence) => occurrence.contextId),
  );
  const unchippedFiles = files.filter((file) => !file.contextId || !chipped.has(file.contextId));

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="relative max-w-[80%] rounded-2xl bg-message p-3 text-message-foreground">
        <MessageAuthorHeading>{t("You")}</MessageAuthorHeading>
        {images.length > 0 ? (
          <div className="mb-2 grid max-w-[210px] grid-cols-2 gap-2">
            {images.map((image, index) => (
              <button
                key={image.id}
                type="button"
                aria-label={t("Open {0}", image.name)}
                onClick={() => openImage(index)}
                className="aspect-4/3 cursor-zoom-in overflow-hidden rounded-lg border border-border/80 bg-background/70"
              >
                <img
                  src={gallery[index]?.src}
                  alt={image.name}
                  className="block size-full object-cover"
                />
              </button>
            ))}
          </div>
        ) : null}
        {unchippedFiles.length > 0 ? (
          <div className="mb-2 flex flex-col gap-1">
            {unchippedFiles.map((file) =>
              isServed ? (
                <a
                  key={file.id}
                  href={attachmentUrl(file)}
                  download={file.name}
                  aria-label={t("Download {0}", file.name)}
                  className="focus-visible:ring-ring/70 flex min-w-0 items-center gap-2 rounded-md py-1 text-left text-sm hover:underline focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                >
                  <FileIcon className="size-4 shrink-0 text-icon-muted" />
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                  <DownloadIcon className="size-4 shrink-0" />
                </a>
              ) : (
                <span key={file.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
                  <FileIcon className="size-4 shrink-0 text-icon-muted" />
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                </span>
              ),
            )}
          </div>
        ) : null}
        <CollapsibleUserMessageBody
          text={content.text}
          renderContextReference={renderContextReference}
          onExpand={onExpand}
        />
      </div>
      <div className="message-actions w-full max-w-[80%] justify-end pe-1">
        <MessageTime at={at} />
        {content.text ? (
          <CopyButton
            text={replaceComposerContextReferences(content.text, (reference) => reference.label)}
            label={t("Copy message")}
          />
        ) : null}
      </div>
    </div>
  );
}

function AssistantMessageRow({ message }: { message: ChatMessage }) {
  const t = useTranslation();
  const ctx = use(TimelineCtx);
  const whole = useWholeMessage(message);
  const native = whole.message.message;
  if (native.type !== "assistant") return null;
  const live = message.state === "live";
  const lastTextIndex = native.content.findLastIndex((part) => part.type === "text");
  const copyText = live ? "" : assistantText(native);
  const run = ctx.workRuns?.get(native.id);
  const isFolded = ctx.workRuns !== null;
  const parts = (
    <div className="flex min-w-0 flex-col gap-2">
      {run ? <WorkFold run={run} /> : null}
      {native.content.length === 0 && live && !isFolded ? (
        <WorkLogRow
          icon={<BrainIcon className="size-3.5 text-icon-muted" aria-hidden />}
          label={t("Thinking…")}
        />
      ) : null}
      {native.content.map((part, index) =>
        part.type === "text" ? (
          <Markdown
            // Text and reasoning parts have no ids and only ever grow at the end.
            // oxlint-disable-next-line react/no-array-index-key
            key={index}
            text={part.text}
            isStreaming={live && index === lastTextIndex}
            onImageExpand={ctx.onImageExpand}
          />
        ) : isFolded ? null : (
          // oxlint-disable-next-line react/no-array-index-key -- parts only grow at the end
          <WorkPart key={index} part={part} message={message} whole={whole} />
        ),
      )}
    </div>
  );
  return (
    <div className="relative min-w-0 px-1 py-0.5">
      <MessageAuthorHeading>{t("Agent")}</MessageAuthorHeading>
      {parts}
      {native.error && <ErrorText className="mt-1" text={native.error.message} />}
      {!live && (!isFolded || copyText !== "") ? (
        <div className="message-actions mt-1.5">
          {copyText ? <CopyButton text={copyText} label={t("Copy message")} /> : null}
          <MessageTime at={native.time.created} />
        </div>
      ) : null}
      {whole.cut && native.content.some((part) => part.type === "text") ? (
        <LoadWholeButton whole={whole} label={t("Show the whole message")} />
      ) : null}
    </div>
  );
}

function WorkPart({
  part,
  message,
  whole,
}: {
  part: Exclude<NativeAssistantPart, { type: "text" }>;
  message: ChatMessage;
  whole: WholeMessage;
}) {
  return part.type === "reasoning" ? (
    <ReasoningPart text={part.text} />
  ) : isWorkflowDraftCall(part) ? (
    // A workflow drafted in a chat is a card its member can create it from.
    <WorkflowDraftPart part={part} message={message} whole={whole} />
  ) : (
    <ToolRow part={part} message={message} whole={whole} />
  );
}

/** A turn's thinking and tool calls as one line, which opens them. */
function WorkFold({ run }: { run: ReadonlyArray<ChatMessage> }) {
  const t = useTranslation();
  const steps = run.reduce(
    (count, { message }) =>
      count + (message.type === "assistant" ? message.content.filter(isWorkPart).length : 0),
    0,
  );
  const isLive = run.some((message) => message.state === "live");
  if (steps === 0 && !isLive) return null;
  return (
    <WorkLogRow
      icon={<BrainIcon className="size-3.5 text-icon-muted" aria-hidden />}
      label={
        isLive
          ? t("Working…")
          : steps === 1
            ? t("Worked through 1 step")
            : t("Worked through {0} steps", steps)
      }
      details={run.map((message) => (
        <WorkParts key={message.message.id} message={message} />
      ))}
    />
  );
}

function WorkParts({ message }: { message: ChatMessage }) {
  const whole = useWholeMessage(message);
  const native = whole.message.message;
  if (native.type !== "assistant") return null;
  return native.content.map((part, index) =>
    part.type === "text" || !isWorkPart(part) ? null : (
      // oxlint-disable-next-line react/no-array-index-key -- parts only grow at the end
      <WorkPart key={index} part={part} message={message} whole={whole} />
    ),
  );
}

function ReasoningPart({ text }: { text: string }) {
  const t = useTranslation();
  const ctx = use(TimelineCtx);
  if (text.trim().length === 0) return null;
  return (
    <WorkLogRow
      icon={<BrainIcon className="size-3.5 text-icon-muted" aria-hidden />}
      label={t("Thinking")}
      details={
        <Markdown text={text} className="text-muted-foreground" onImageExpand={ctx.onImageExpand} />
      }
    />
  );
}

interface ToolPartProps {
  part: NativeToolPart;
  message: ChatMessage;
  whole: WholeMessage;
}

function ToolRow({ part, message, whole }: ToolPartProps) {
  const t = useTranslation();
  const ctx = use(TimelineCtx);
  const label = toolLabel(part);
  const status = part.state.status;
  const failed = status === "error";
  const unfinished = status === "streaming" || status === "running";
  const childSession = subagentSessionId(part);
  const child = childSession
    ? ctx.sessions.find((session) => session.id === childSession)
    : undefined;
  const command =
    part.name === "bash" && part.state.status !== "streaming" ? part.state.input["command"] : null;
  const Icon =
    part.name === "subagent" ? BotIcon : part.name === "bash" ? TerminalIcon : WrenchIcon;
  return (
    <WorkLogRow
      icon={
        <Icon
          className={cn("size-3.5", failed ? "text-destructive/70" : "text-icon-muted")}
          aria-hidden
        />
      }
      label={
        <span>
          <span className="text-foreground/80">{child?.title || label.name}</span>
          {label.subject ? <span> {label.subject}</span> : null}
          {unfinished && message.state === "live" ? <span> …</span> : null}
        </span>
      }
      trailing={
        <span className="flex shrink-0 items-center gap-1">
          {failed ? (
            <Badge variant="error" size="sm">
              {t("Failed")}
            </Badge>
          ) : null}
          {childSession && child ? (
            <Button size="xs" variant="ghost-muted" onClick={() => ctx.onOpenSession(child.id)}>
              {t("Open")}
            </Button>
          ) : null}
        </span>
      }
      details={
        <ToolOutput
          command={typeof command === "string" ? command : null}
          output={toolOutputText(part)}
          whole={whole}
        />
      }
    />
  );
}

/**
 * A workflow the agent drafted, as a card made from the draft whole: a read cuts long strings,
 * which would cut the workflow's instructions short. An unreadable draft explains why no card shows.
 */
function WorkflowDraftPart({ part, message, whole }: ToolPartProps) {
  const t = useTranslation();
  const ctx = use(TimelineCtx);
  const { cut, waiting, loadWhole } = whole;
  useEffect(() => {
    if (cut && !waiting) loadWhole();
  }, [cut, loadWhole, waiting]);
  if (cut) {
    if (whole.error) return <ErrorText text={whole.error} />;
    return (
      <WorkLogRow
        icon={<WrenchIcon className="size-3.5 text-icon-muted" aria-hidden />}
        label={t("Loading the workflow draft…")}
      />
    );
  }
  const native = whole.message.message;
  const drafted =
    native.type === "assistant"
      ? native.content.find((each) => each.type === "tool" && each.id === part.id)
      : undefined;
  const draft = workflowDraftOf(drafted?.type === "tool" ? drafted : part);
  if (draft === null) {
    return (
      <ErrorText text={t("T45 can't read this workflow draft, so it can't show or save it.")} />
    );
  }
  return (
    <WorkflowDraftCard itemId={`${ctx.chatId}:${message.sessionId}:${part.id}`} draft={draft} />
  );
}

const MAX_COLLAPSED_USER_MESSAGE_LINES = 8;
const MAX_COLLAPSED_USER_MESSAGE_LENGTH = 600;

function shouldCollapseUserMessage(text: string): boolean {
  if (text.trim().length === 0) return false;
  return (
    text.length > MAX_COLLAPSED_USER_MESSAGE_LENGTH ||
    text.split("\n").length > MAX_COLLAPSED_USER_MESSAGE_LINES
  );
}

function CollapsibleUserMessageBody(props: {
  text: string;
  renderContextReference: (reference: MarkdownContextReference) => ReactNode;
  onExpand: (() => void) | undefined;
}) {
  const t = useTranslation();
  const ctx = use(TimelineCtx);
  const [expanded, setExpanded] = useState(false);
  if (props.text.trim().length === 0) return null;
  const canCollapse = shouldCollapseUserMessage(props.text);
  const isCollapsed = canCollapse && !expanded;
  return (
    <div>
      <div
        className={cn(
          "relative",
          isCollapsed &&
            "max-h-44 overflow-hidden mask-t-from-transparent mask-t-from-0 mask-t-to-black mask-t-to-7",
        )}
      >
        <Markdown
          text={props.text}
          className="text-foreground"
          lineBreaks
          parseRawHtml={false}
          renderContextReference={props.renderContextReference}
          onImageExpand={ctx.onImageExpand}
        />
      </div>
      {canCollapse ? (
        <div className="mt-1.5 flex items-center justify-end gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            aria-expanded={expanded}
            onClick={() => {
              setExpanded(!expanded);
              if (!expanded) props.onExpand?.();
            }}
          >
            {expanded ? t("Show less") : t("Show full message")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
