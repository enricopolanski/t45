import { useTranslation } from "~/i18n/locale";
import { Session } from "@opencode/schema/session";
import type {
  Attempt,
  BenchmarkAutomation,
  getFailurePoint,
} from "@t45/contracts/models/Benchmark";
import { BenchmarkTranscript } from "@t45/contracts/resources/Benchmarks";
import type { ChatMessage } from "@t45/contracts/resources/Chats";
import { CircleDotIcon, CircleIcon, MessageSquareTextIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { ChatTranscript } from "../chat/ChatTimeline";
import { isShownMessage } from "../chat/chatMessages.logic";
import { WorkLogRow } from "../chat/WorkLog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ErrorText } from "../ui/error-text";
import { RUN_STATUSES } from "../work/runStatuses";
import { stepperStatus } from "../work/StepPage";
import { formatCost, formatElapsed } from "./BenchmarkGrid";

const transcriptQuery = apiQuery("benchmarks.transcript");
const decodeTranscript = Schema.decodeOption(BenchmarkTranscript);
type Entry = (typeof BenchmarkTranscript.Type)[number];
type FailurePoint = ReturnType<typeof getFailurePoint>;

/** Which chat of an attempt to read: the candidate's, of one phase when given, or the grader's. */
export interface ChatChoice {
  readonly kind: "candidate" | "grader";
  readonly phase?: number | undefined;
}

/** A phase's name as the automation gives it: its title, else its number, and its agent. */
export const getPhaseName = (
  automation: BenchmarkAutomation | undefined,
  phase: number,
  t: ReturnType<typeof useTranslation>,
) => {
  const definition = automation?.phases[phase - 1];
  return [definition?.title ?? t("Phase {0}", phase), definition?.agentName]
    .filter(Boolean)
    .join(" · ");
};

/**
 * The automation's phases in order, each opening what it received, with its chat a click away.
 * A phase the attempt never reached stays listed, muted, so where it stopped reads at a glance;
 * the phase it failed or ended in is marked.
 */
export function BenchmarkPhases({
  attempt,
  automation,
  failurePoint,
  onShowChat,
}: {
  readonly attempt: Attempt;
  readonly automation: BenchmarkAutomation | undefined;
  readonly failurePoint: FailurePoint;
  readonly onShowChat: (chat: ChatChoice) => void;
}) {
  const t = useTranslation();
  const recorded = attempt.phases ?? [];
  const count = Math.max(automation?.phases.length ?? 0, ...recorded.map(({ phase }) => phase));
  return (
    <section aria-label={t("Phases")} className="flex flex-col">
      <h4 className="mb-1 text-sm font-semibold">{t("Phases")}</h4>
      {Array.from({ length: count }, (_, index) => {
        const number = index + 1;
        // A phase that ran again shows its last run, which the step ended with.
        const phase = recorded.findLast((each) => each.phase === number);
        const received = recorded.findLast((each) => each.phase === number - 1)?.answer;
        const mark = failurePoint?.phase === number ? failurePoint.at : null;
        return (
          <WorkLogRow
            key={number}
            icon={<PhaseMarker phase={phase} isBlocked={attempt.outcome?.status === "blocked"} />}
            label={
              <span className={cn(phase === undefined && "text-muted-foreground")}>
                {number} {getPhaseName(automation, number, t)}
                {mark !== null && (
                  <Badge variant={mark === "failed" ? "error" : "warning"} className="ms-2">
                    {t(mark === "failed" ? "Failed here" : "Ended here")}
                  </Badge>
                )}
              </span>
            }
            trailing={
              <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
                {phase === undefined
                  ? t("Not reached")
                  : [
                      phase.cost === undefined ? null : formatCost(phase.cost),
                      phase.elapsedMs === undefined ? null : formatElapsed(phase.elapsedMs),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                {phase !== undefined && (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    onClick={() => onShowChat({ kind: "candidate", phase: number })}
                  >
                    <MessageSquareTextIcon aria-hidden />
                    {t("Chat")}
                  </Button>
                )}
              </span>
            }
            {...(phase === undefined || received === undefined || received === ""
              ? {}
              : {
                  details: (
                    <div className="text-sm">
                      <h5 className="text-xs font-medium text-muted-foreground">{t("Received")}</h5>
                      <p className="mt-1 whitespace-pre-wrap wrap-break-word text-muted-foreground">
                        {received}
                      </p>
                    </div>
                  ),
                })}
          />
        );
      })}
    </section>
  );
}

function PhaseMarker({
  phase,
  isBlocked,
}: {
  readonly phase: NonNullable<Attempt["phases"]>[number] | undefined;
  readonly isBlocked: boolean;
}) {
  const t = useTranslation();
  // A phase stopped by blocking its step ended as the step did.
  const look =
    phase === undefined
      ? ({ label: "Not reached", Icon: CircleIcon, tone: "text-muted-foreground" } as const)
      : phase.status === undefined
        ? ({ label: "Phase {0}", Icon: CircleDotIcon, tone: "text-muted-foreground" } as const)
        : phase.status === "stopped" && isBlocked
          ? { ...stepperStatus.blocked, tone: stepperStatus.blocked.text }
          : RUN_STATUSES[phase.status];
  const { label, Icon, tone } = look;
  return (
    <span role="img" aria-label={t(label, phase?.phase ?? 0)} className="flex">
      <Icon aria-hidden className={cn("size-4", tone)} />
    </span>
  );
}

/**
 * One chat of an attempt, read as the chat shows it, from the transcript the attempt stored. It
 * opens at its end, where a run that failed stopped; its failed tool calls are a jump away.
 */
export function AttemptChat({
  runId,
  attempt,
  chat,
  title,
  onClose,
}: {
  readonly runId: string;
  readonly attempt: Attempt;
  readonly chat: ChatChoice;
  readonly title: string;
  readonly onClose: () => void;
}) {
  const t = useTranslation();
  const query = useApiQuery(
    transcriptQuery({
      runId,
      caseId: attempt.caseId,
      agentId: attempt.agentId,
      ...(attempt.automationId === undefined ? {} : { automationId: attempt.automationId }),
      model: attempt.model,
      kind: chat.kind,
    }),
  );
  const [focus, setFocus] = useState<number | null>(null);
  const transcript = query.data == null ? null : decodeTranscript(query.data);
  const messages =
    transcript?._tag === "Some" ? toMessages(transcript.value, attempt, chat.phase) : [];
  // The message of each failed tool call, so each call is a jump.
  const failedCalls = messages.flatMap(({ message }) =>
    message.type !== "assistant"
      ? []
      : message.content.flatMap((part) =>
          part.type === "tool" && part.state.status === "error" ? [message.id] : [],
        ),
  );
  return (
    <Dialog open onOpenChange={(isOpen) => (isOpen ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <div className="flex flex-wrap items-center gap-2">
            <DialogDescription>{t("Recorded chat, read only")}</DialogDescription>
            {failedCalls.length > 0 && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => setFocus(((focus ?? -1) + 1) % failedCalls.length)}
              >
                {focus !== null
                  ? t("Failed tool call {0} of {1}", focus + 1, failedCalls.length)
                  : failedCalls.length === 1
                    ? t("1 failed tool call")
                    : t("{0} failed tool calls", failedCalls.length)}
              </Button>
            )}
            {focus !== null && (
              <Button size="xs" variant="ghost-muted" onClick={() => setFocus(null)}>
                {t("Jump to the end")}
              </Button>
            )}
          </div>
        </DialogHeader>
        <DialogPanel>
          {query.error ? (
            <ErrorText text={query.error} />
          ) : query.isPending ? (
            <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
          ) : messages.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("No transcript was recorded.")}</p>
          ) : (
            <ChatTranscript
              messages={messages}
              focusId={focus === null ? undefined : failedCalls[focus]}
            />
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * The shown messages of the chat's own session, of one automation phase when given, as the chat
 * keeps them.
 */
function toMessages(
  entries: ReadonlyArray<Entry>,
  attempt: Attempt,
  phase: number | undefined,
): ReadonlyArray<ChatMessage> {
  const inChat = phase === undefined ? entries : entries.filter((entry) => entry.phase === phase);
  const root =
    attempt.phases?.findLast((each) => each.phase === phase)?.rootSessionId ?? inChat[0]?.sessionId;
  return inChat.flatMap(({ sessionId, message }) => {
    const shown = {
      sessionId: Session.ID.make(sessionId),
      state: "settled",
      isTruncated: false,
      message,
    } as const;
    return sessionId === root && isShownMessage(shown) ? [shown] : [];
  });
}
