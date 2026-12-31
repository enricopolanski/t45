import { useLocalizedView, useTranslation } from "~/i18n/locale";
import type { ChartRun as ChartRunModel } from "@t45/contracts/models/ChartRun";
import {
  AutomationSkipReason,
  openProposals,
  type StepAutomationId,
} from "@t45/contracts/models/Workflow";
import { StringId } from "@t45/contracts/models/primitives";
import type {
  FieldValue,
  FieldView,
  StepNameView,
  StepView,
} from "@t45/contracts/resources/Workflows";
import { Link, useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AtomRegistry } from "effect/reactivity";
import {
  CalendarIcon,
  CheckIcon,
  CircleDotIcon,
  CircleIcon,
  CircleXIcon,
  FileChartColumnIncreasing,
  LoaderCircleIcon,
  type LucideIcon,
  MessageCircleIcon,
  MoreHorizontalIcon,
  PauseIcon,
  PlayIcon,
  SquareIcon,
  TimerIcon,
  ZapIcon,
} from "lucide-react";
import { Fragment, type ReactNode, useEffect, useState } from "react";

import { api, runtime } from "../../rpc/api";
import { appAtomRegistry } from "../../state/atomRegistry";
import { stepAutomationList } from "../../state/agents";
import { useApiQuery } from "../../state/rpc";
import { useIsAdmin } from "../../state/session";
import { describeFailure } from "../../lib/failures";
import { attachmentUrl } from "../../lib/attachmentUrl";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ErrorText } from "../ui/error-text";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../ui/tabs";
import { MarkdownText } from "../markdown/MarkdownText";
import { ProgressReport, useReportText } from "../ProgressReport";
import { ChartRun } from "../runs/ChartRun";
import { ActorName } from "./ActorAvatar";
import { AssigneePicker } from "./AssigneePicker";
import { CardFold } from "./CardFold";
import { CalculationReviewPanel } from "./CalculationReviewPanel";
import { OtherStep } from "./ItemSteps";
import { ItemDescription } from "./ItemDescription";
import { StepComments } from "./StepConversation";
import { StepChatPanel, stepChats } from "./StepChatPanel";
import { StepRecordsContext } from "./StepRecords";
import { ProposalReview } from "./ProposalReview";
import { RUN_STATUSES } from "./runStatuses";
import { RecordEntryReview } from "./RecordEntryReview";
import { attachStepFile, FieldInputs, type FileEntry, StepFields, uploadFile } from "./StepFields";
import { ConfirmedRecord, ReadOnlyStepFieldCard } from "./StepInputs";
import { StepStatus } from "./StepStatus";
import { StepSubSteps } from "./StepSubSteps";
import { WorkFrame } from "./WorkFrame";
import {
  AUTOMATION_SKIP_REASONS,
  summarizeHistory,
  missingFields,
  runNumber,
  runTitle,
  type StepAct,
  type StepActions,
  stepActions,
  stepNameParts,
} from "./workLogic";
import { formatDurationLabel, formatRelativeTimeLabel } from "../../timestampFormat";
import { useNowMinute } from "../../hooks/useNowMinute";
import { stepViews, workChanged } from "../../state/work";

const isStepId = Schema.is(StringId);
const NO_KEYS: ReadonlySet<string> = new Set();
const isAutomationSkipReason = Schema.is(AutomationSkipReason);

/** The step page last shown, whose item and step bar stay up while another of its steps loads. */
let lastShown: StepView | null = null;

/**
 * An item, opened on one of its steps, like an issue: the item's title and details, what
 * earlier steps filled in, and the open step with its fields, sub-steps, comments, and the
 * actions open to the viewer. Keyed by step, so moving to another step starts fresh.
 */
export function StepPage({
  stepId,
  stepper,
  inputs,
  status,
  chat,
}: {
  readonly stepId: string;
  /** Whether the chat with the step's assistant shows beside it, in place of the app's rails. */
  readonly chat?: { readonly isOpen: boolean; readonly onOpenChange: (isOpen: boolean) => void };
  /** Shown in place of the item's steps, such as a test page's case picker. */
  readonly stepper?: ReactNode;
  /** Shown in place of the inputs card, such as a test page's editable case inputs. */
  readonly inputs?: (fields: StepView["inputs"]) => ReactNode;
  /** Shown in place of the step's status, such as a test page's case actions. */
  readonly status?: (view: StepView) => ReactNode;
}) {
  const t = useTranslation();
  const stepView = isStepId(stepId) ? stepViews({ stepId }) : null;
  const { data: loadedView, error: loadError, refresh } = useApiQuery(stepView);
  // Asked for alongside the step, not after it.
  const stepChat = useApiQuery(
    chat === undefined || !isStepId(stepId) ? null : stepChats({ stepId }),
  ).data;
  const canChat = (stepChat?.assistants.length ?? 0) > 0;
  const isChatOpen = canChat && chat?.isOpen === true;
  const view = useLocalizedView(loadedView);
  useEffect(() => {
    if (view !== null) lastShown = view;
  }, [view]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once Mark done is tried; from then on, what's missing shows and clears as it's filled.
  const [triedDone, setTriedDone] = useState(false);
  // The tab the viewer picked, for the step and the reports it had then: another step or a new
  // report shows its default tab again.
  const [picked, setPicked] = useState<{
    readonly key: string;
    readonly tab: "progress" | "data";
  } | null>(null);
  const navigate = useNavigate();

  const act: StepAct = async (run, quiet = false) => {
    setBusy(true);
    if (!quiet) setError(null);
    try {
      await run();
      workChanged();
      if (stepView !== null) {
        const previous = appAtomRegistry.get(stepView);
        refresh();
        await runtime.runPromise(
          AtomRegistry.toStream(appAtomRegistry, stepView).pipe(
            Stream.filter((result) =>
              result._tag === "Success"
                ? previous._tag !== "Success" || result.value !== previous.value
                : result._tag === "Failure" && !result.waiting,
            ),
            Stream.take(1),
            Stream.runDrain,
          ),
        );
      }
      return null;
    } catch (cause) {
      const message = describeFailure(cause);
      if (!quiet) setError(message);
      return message;
    } finally {
      setBusy(false);
    }
  };

  const sameItem =
    lastShown?.stepNavigation?.some(({ id }) => id === stepId) === true ? lastShown : null;
  if (view === null && loadError === null && sameItem !== null) {
    return (
      <WorkFrame title={sameItem.ticket.title} width="full" contentClassName="p-6">
        <div className="flex min-w-0 flex-col gap-5">
          <h2 className="text-3xl font-bold tracking-tight wrap-anywhere">
            {sameItem.ticket.title}
          </h2>
          <StepStepper view={sameItem} rootId={stepId} />
          <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
        </div>
      </WorkFrame>
    );
  }

  if (view === null || loadError !== null) {
    return (
      <WorkFrame title={t("Item")}>
        {loadError !== null || !isStepId(stepId) ? (
          <ErrorText text={loadError ?? t("This step could not be found.")} />
        ) : (
          <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
        )}
      </WorkFrame>
    );
  }

  const actions = stepActions(view.ticket, view.step, view.canCancelTicket);
  const step = { stepId: view.step.id };
  const isHistorical = view.completedStep !== undefined;
  const agentRuns = view.automations.flatMap((automation) =>
    automation.kind === "agent" ? automation.runs : [],
  );
  const startedCharts = view.automations.flatMap((automation) =>
    automation.kind === "statechart" && automation.runs.length > 0 ? [automation] : [],
  );
  const tabKey = [
    view.step.id,
    ...agentRuns.flatMap((run) => (run.report === null ? [] : [run.chatId])),
  ].join(" ");
  const setPickedTab = (tab: "progress" | "data") => setPicked({ key: tabKey, tab });
  // A completed step, or one its automations have worked on, opens on its progress.
  const tab =
    (picked?.key === tabKey ? picked.tab : null) ??
    (isHistorical || agentRuns.length > 0 || startedCharts.length > 0 ? "progress" : "data");
  const incomplete = view.subSteps.filter((step) => step.status.type !== "completed");
  const reviewFields = view.recordReviews.flatMap((review) => {
    const group = view.fields.find((field) => field.key === review.groupFieldId);
    return group === undefined ? [] : [{ group, review }];
  });
  const inputReviews = (view.inputRecordReviews ?? []).flatMap((review) => {
    const records = view.inputs[review.recordsIndex];
    const group = view.inputs[review.groupIndex];
    return records === undefined || group === undefined ? [] : [{ ...review, records, group }];
  });
  const completedReviews = reviewFields.flatMap(({ group, review }) => {
    const records = view.fields.find((field) => field.key === review.recordsFieldId);
    return records === undefined ? [] : [{ ...review, group, records }];
  });
  const fields = view.fields.filter((field) => {
    if (view.calculatedReview?.outputFields.includes(field.key)) return false;
    const subject = reviewFields.find(({ group }) => field.key === group.key);
    return (
      subject === undefined ||
      field.rows.some(
        ({ id }) =>
          !subject.review.entries.some(
            ({ rowId, hasDuplicateEntries }) => rowId === id && !hasDuplicateEntries,
          ),
      )
    );
  });
  const pendingReviews = view.fields.filter((field) =>
    view.recordReviews.some(
      (review) =>
        review.recordsFieldId === field.key &&
        !review.isConfirmationOptional &&
        review.entries.some(({ isConfirmed }) => !isConfirmed),
    ),
  );
  // Only someone who can approve on this step is told what waits for them.
  const toReview = actions.canEditFields
    ? openProposals(view.proposals).length +
      view.recordReviews
        .filter((review) => !review.isConfirmationOptional)
        .flatMap((review) => review.entries.filter(({ isConfirmed }) => !isConfirmed)).length
    : 0;
  const empty = missingFields(fields);
  const missing = triedDone ? empty : [];
  const unfinished = triedDone ? incomplete : [];
  const unconfirmed = triedDone ? pendingReviews : [];
  const complete = () => {
    void act(async () => {
      const { nextStepId } = await api("workflows.markStepDone", step);
      if (nextStepId) await navigate({ to: "/my-work/$stepId", params: { stepId: nextStepId } });
      else if (view.parents.length === 0) await navigate({ to: "/my-work" });
    });
  };
  const markDone = () => {
    setTriedDone(true);
    setError(null);
    // What's missing shows, and is filled in, on the Data tab.
    setPickedTab("data");
    if (empty.length === 0 && incomplete.length === 0 && pendingReviews.length === 0) {
      if (view.calculatedReview && !view.calculatedReview.result?.isApproved) {
        setError(t("Approve the current results before completing this step."));
      } else complete();
    }
  };
  const saveField = (fieldKey: string, value: FieldValue) =>
    void act(() => api("workflows.setStepField", { ...step, fieldKey, value }));
  const uploadField = (fieldKey: string, file: File) =>
    void act(() => attachStepFile(view.step.id, file, fieldKey));
  // The entries appear once their files are uploaded, so a failed upload leaves none empty.
  const addFileEntries = (
    groupKey: string,
    rowIds: ReadonlyArray<string>,
    added: ReadonlyArray<FileEntry>,
  ) =>
    void act(async () => {
      const uploaded = await Promise.all(
        added.map(async (entry) => ({ ...entry, attachmentId: await uploadFile(entry.file) })),
      );
      await api("workflows.setStepField", {
        ...step,
        fieldKey: groupKey,
        value: [...rowIds, ...uploaded.map(({ rowId }) => rowId)],
      });
      for (const { fieldKey, attachmentId } of uploaded)
        await api("workflows.attachStepFile", { ...step, attachmentId, fieldKey });
    });
  const exportButton = (isDisabled = false) => (
    <Button
      type="button"
      className="self-end"
      disabled={busy || isDisabled}
      onClick={() =>
        void act(async () => {
          const file = await api("workflows.exportStepResult", step);
          window.location.assign(attachmentUrl(file));
        })
      }
    >
      <FileChartColumnIncreasing aria-hidden />
      {view.fileExport?.label ?? t("Download file")}
    </Button>
  );
  // The workflow's step this one is, or sits in, shown among all the others.
  const rootId = view.parents[0]?.id ?? view.step.id;
  const recordStatus = (field: FieldView) => {
    const { collection } = field;
    const reviews = reviewFields.filter(({ review }) => review.recordsFieldId === field.key);
    if (collection === null || reviews.length === 0) return undefined;
    return (record: FieldView["records"][number]) => (
      <div className="flex flex-wrap gap-1">
        {reviews.map(({ group, review }) => {
          const entry = review.entries.find(({ recordKey }) => recordKey === record.key);
          if (entry === undefined) return null;
          if (entry.isConfirmed) return <ConfirmedRecord key={group.key} />;
          return isHistorical ? null : (
            <RecordEntryReview
              key={group.key}
              step={view.step}
              item={{ group, review, collection, entry, record }}
              act={act}
            />
          );
        })}
      </div>
    );
  };
  const open = (
    <section key="open" aria-label={t("Open step")} className="flex flex-col gap-4">
      {missing.length > 0 || unfinished.length > 0 || unconfirmed.length > 0 ? (
        <MissingRecap missing={missing} unfinished={unfinished} unconfirmed={unconfirmed} />
      ) : null}
      <ItemDescription description={view.ticket.description} />
      {inputs !== undefined ? (
        inputs(view.inputs)
      ) : view.definition.providedInputs.length > 0 && actions.canEditFields ? (
        // The first step's inputs are its own values, changed here while it's open.
        <CardFold title={t("Inputs")}>
          <FieldInputs
            fields={view.inputs}
            missing={NO_KEYS}
            onSave={saveField}
            onUpload={uploadField}
            onAddFileEntries={addFileEntries}
          />
        </CardFold>
      ) : (
        <ReadOnlyStepFieldCard
          title={t("Inputs")}
          fields={view.inputs}
          reviews={inputReviews}
          defaultOpen={false}
        />
      )}
      {view.fileExport !== undefined &&
        actions.canEditFields &&
        view.calculatedReview?.items === undefined &&
        exportButton()}
      {view.calculatedReview && (
        <CalculationReviewPanel
          view={view}
          editable={actions.canEditFields}
          fileExport={
            view.fileExport !== undefined && actions.canEditFields ? exportButton : undefined
          }
          onChanged={refresh}
        />
      )}
      {isHistorical ? (
        <ReadOnlyStepFieldCard
          title={t("Fields")}
          fields={view.fields}
          reviews={completedReviews}
          defaultOpen
        />
      ) : (
        <StepFields
          associationFields={view.associationFields}
          recordAssociations={view.step.recordAssociations}
          onAssociate={(fieldKey, recordKey, sourceRecordKeys) =>
            act(
              () =>
                api("workflows.setRecordAssociation", {
                  ...step,
                  fieldKey,
                  recordKey,
                  sourceRecordKeys,
                }),
              true,
            )
          }
          onUnlink={(fieldKey, recordKey) =>
            act(() => api("workflows.removeAssociatedRecord", { ...step, fieldKey, recordKey }))
          }
          fields={actions.canEditFields || view.calculatedReview ? fields : view.fields}
          editable={actions.canEditFields}
          missing={new Set(missing.map((field) => field.key))}
          holdOpen={unconfirmed.length > 0}
          onSave={saveField}
          onUpload={uploadField}
          onAddFileEntries={addFileEntries}
          onRecordSaved={() => void act(() => Promise.resolve())}
          recordStatus={recordStatus}
          review={
            actions.canEditFields ? (
              <ProposalReview
                view={view}
                onReview={(proposal, isApproved) => {
                  const reviewed = { ...step, proposalId: proposal.id };
                  return act(
                    () =>
                      isApproved
                        ? api("workflows.approveProposal", reviewed)
                        : api("workflows.discardProposal", reviewed),
                    true,
                  );
                }}
                onReviewMany={(fieldKey, decisions) =>
                  act(
                    () => api("workflows.reviewProposals", { ...step, fieldKey, ...decisions }),
                    true,
                  )
                }
              />
            ) : null
          }
        />
      )}
      <StepSubSteps view={view} />
    </section>
  );
  const hasInstructions = view.definition.instructions !== "";
  const overview = (
    <>
      <ItemDetails view={view} actions={actions} busy={busy} act={act} />
      <StepAutomations view={view} busy={busy} act={act} />
      <StepHistory view={view} />
    </>
  );
  const frame = (
    <WorkFrame
      title={view.ticket.title}
      tabTitle={`${view.ticket.title} · ${view.definition.name}`}
      width="full"
      contentClassName="p-6"
    >
      <div className={cn("grid gap-6", !isChatOpen && "lg:grid-cols-[minmax(0,1fr)_20rem]")}>
        <div className="flex min-w-0 flex-col gap-5">
          <ItemHeader view={view} />
          <Tabs value={tab} onValueChange={setPickedTab}>
            <div className="flex items-center gap-2">
              <TabsList variant="underline" aria-label={t("Item sections")}>
                <TabsTab variant="underline" value="progress">
                  {t("Progress")}
                </TabsTab>
                <TabsTab variant="underline" value="data" id="data">
                  {t("Data")}
                  {toReview > 0 ? (
                    <Badge variant="info" size="sm" className="ml-1.5" title={t("To review")}>
                      {toReview}
                    </Badge>
                  ) : null}
                </TabsTab>
              </TabsList>
              {canChat ? (
                <Button
                  size="sm"
                  variant={isChatOpen ? "secondary" : "ghost"}
                  aria-pressed={isChatOpen}
                  onClick={() => chat?.onOpenChange(!isChatOpen)}
                >
                  <MessageCircleIcon />
                  {t("Chat")}
                </Button>
              ) : null}
            </div>
            {tab === "progress" && toReview > 0 ? (
              <StepNotice
                text={
                  toReview === 1
                    ? t("1 item waiting for your review")
                    : t("{0} items waiting for your review", String(toReview))
                }
                action={
                  <Button size="sm" onClick={() => setPickedTab("data")}>
                    {t("Review now")}
                  </Button>
                }
              />
            ) : null}
            {stepper ?? <StepStepper view={view} rootId={rootId} />}
            {view.completedStep === "legacy" ? (
              <p className="rounded-lg border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
                {t(
                  "This step was completed before snapshots were available. Linked records show current collection data.",
                )}
              </p>
            ) : null}
            {error && <ErrorText text={error} />}
            {/* What people have typed for a statechart stays while they look something up in the data. */}
            <TabsPanel value="progress" keepMounted={startedCharts.length > 0}>
              <div className="flex flex-col gap-5">
                {startedCharts.map(({ id, runs }) => (
                  // A new run opens, whichever one was looked at before.
                  <StepChartRuns key={`${id} ${runs[0]?.id}`} runs={runs} />
                ))}
                {agentRuns.length > 0 || startedCharts.length === 0 ? (
                  <StepProgress view={view} />
                ) : null}
              </div>
            </TabsPanel>
            {/* Kept mounted, so the fields keep their state while the Progress tab shows. */}
            <TabsPanel value="data" keepMounted>
              <div className="flex flex-col gap-3">
                {(view.stepNavigation?.length ?? 0) > 1
                  ? open
                  : view.otherSteps.map((entry) =>
                      entry.step.id === rootId ? (
                        open
                      ) : (
                        <OtherStep key={entry.step.id} view={entry} />
                      ),
                    )}
              </div>
            </TabsPanel>
          </Tabs>
          <StepComments
            view={view}
            busy={busy}
            onComment={async (body) =>
              (await act(() => api("workflows.commentOnStep", { ...step, body }))) === null
            }
          />
        </div>
        <div className={cn("flex flex-col gap-3", isChatOpen && "hidden")}>
          {status?.(view) ?? (
            <StepStatus view={view} actions={actions} busy={busy} act={act} onMarkDone={markDone} />
          )}
          {hasInstructions ? (
            <Tabs defaultValue="overview">
              <TabsList>
                <TabsTab value="overview">{t("Overview")}</TabsTab>
                <TabsTab value="instructions">{t("Instructions")}</TabsTab>
              </TabsList>
              <TabsPanel value="overview">
                <div className="flex flex-col gap-3">{overview}</div>
              </TabsPanel>
              <TabsPanel value="instructions">
                <StepInstructions view={view} />
              </TabsPanel>
            </Tabs>
          ) : (
            overview
          )}
        </div>
      </div>
    </WorkFrame>
  );
  return (
    <StepRecordsContext value={view.step.id}>
      {isChatOpen ? (
        <>
          <StepChatPanel
            ticketId={view.ticket.id}
            stepId={view.step.id}
            onClose={() => chat?.onOpenChange(false)}
          />
          {frame}
        </>
      ) : (
        frame
      )}
    </StepRecordsContext>
  );
}

export const stepperStatus = {
  completed: {
    label: "Done",
    Icon: CheckIcon,
    marker: "bg-success/16 text-success-foreground",
    text: "text-success-foreground",
  },
  // An automation running on the step shows a spinning loader instead.
  working: {
    label: "In progress",
    Icon: CircleDotIcon,
    marker: "bg-info/16 text-info-foreground",
    text: "text-info-foreground",
  },
  blocked: {
    label: "Blocked",
    Icon: PauseIcon,
    marker: "bg-warning/16 text-warning-foreground",
    text: "text-warning-foreground",
  },
  cancelled: {
    label: "Cancelled",
    Icon: CircleIcon,
    marker: "bg-muted text-muted-foreground",
    text: "text-muted-foreground",
  },
} as const;

/** A line above the step's progress telling its member what they can do next. */
function StepNotice({
  text,
  detail,
  action,
}: {
  readonly text: string;
  readonly detail?: ReactNode;
  readonly action: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-info/24 bg-info/6 px-4 py-3 text-sm">
      <div className="flex items-start gap-2">
        <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-info" />
        <div className="flex flex-col gap-0.5">
          <p className="font-medium">{text}</p>
          {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
        </div>
      </div>
      {action}
    </div>
  );
}

const STEP_CARD =
  "flex min-w-0 flex-1 items-center gap-3 rounded-lg border px-3.5 py-3 outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring";

/**
 * The item's steps side by side, each opening its page: the step in progress stands out, and so
 * does the one on the page when it's another.
 */
function StepStepper({ view, rootId }: { readonly view: StepView; readonly rootId: string }) {
  const t = useTranslation();
  const steps = view.stepNavigation ?? [];
  if (steps.length === 0) return null;
  return (
    <nav aria-label={t("Item steps")} className="card min-w-0 px-6 py-5">
      <ol className="flex flex-wrap gap-3">
        {steps.map(({ id, name, status, isAutomationRunning }) => {
          const isSelected = id === rootId;
          const label = stepNameParts.exec(name);
          const state =
            status !== "completed" && view.ticket.status.type === "cancelled"
              ? "cancelled"
              : status;
          const appearance = stepperStatus[state];
          const isViewing = isSelected && state !== "working";
          return (
            <li key={id} className="flex min-w-0 flex-[1_1_12.5rem]">
              <Link
                to="/my-work/$stepId"
                params={{ stepId: id }}
                className={cn(
                  STEP_CARD,
                  state === "working" && "border-info/24 bg-info/6",
                  isViewing && "border-foreground ring-1 ring-foreground ring-inset",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "flex size-8 shrink-0 items-center justify-center rounded-full",
                    appearance.marker,
                  )}
                >
                  {state === "working" && isAutomationRunning ? (
                    <LoaderCircleIcon className="size-4.5 animate-spin" />
                  ) : (
                    <appearance.Icon className="size-4.5" />
                  )}
                </span>
                <span className="flex min-w-0 flex-col gap-0.5">
                  {label === null ? null : (
                    <span className="text-xs text-muted-foreground">
                      {t("Step {0}", label[1])}
                      {isViewing ? ` · ${t("Viewing")}` : null}
                    </span>
                  )}
                  <span className="text-sm leading-snug font-semibold wrap-anywhere">
                    {label?.[2] ?? name}
                  </span>
                  <span className={cn("text-xs font-semibold", appearance.text)}>
                    {t(appearance.label)}
                    {isSelected ? null : (
                      <>
                        {" · "}
                        <span className="underline">
                          {t(status === "completed" ? "See report" : "Go to step")}
                        </span>
                      </>
                    )}
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** What was done on the step, oldest first: who or which agent, what, and when. */
function StepHistory({ view }: { readonly view: StepView }) {
  const t = useTranslation();
  const now = useNowMinute();
  if (view.history.length === 0) return null;
  return (
    <CardFold as="aside" title={t("History")}>
      <ol className="flex flex-col gap-2 text-sm">
        {summarizeHistory(view.history, t).map((entry, at) => (
          // oxlint-disable-next-line react/no-array-index-key -- The log only grows at its end.
          <li key={at} className="flex flex-col gap-0.5">
            <ActorName actor={entry.actorId} />
            <span className="text-xs text-muted-foreground">
              {entry.label} · {formatRelativeTimeLabel(entry.createdAt, now)}
            </span>
          </li>
        ))}
      </ol>
    </CardFold>
  );
}

/** A run's number, opening its page: only admins look into runs. */
function RunLink({
  stepId,
  chatId,
  number,
  className,
}: {
  readonly stepId: string;
  readonly chatId: string;
  readonly number: number;
  readonly className: string;
}) {
  const isAdmin = useIsAdmin();
  if (!isAdmin) return null;
  return (
    <Link to="/my-work/$stepId/runs/$chatId" params={{ stepId, chatId }} className={className}>
      #{number}
    </Link>
  );
}

/** The step's automation runs, newest first, each numbered on its automation; and what a run is called. */
function useStepRuns(view: StepView) {
  const t = useTranslation();
  const titles = useApiQuery(stepAutomationList);
  const agentRuns = view.automations.flatMap((automation) =>
    automation.kind === "agent"
      ? automation.runs.map((run) => ({
          ...run,
          automation,
          number: runNumber(automation.runs, run),
        }))
      : [],
  );
  const chartRuns = view.automations.flatMap((automation) =>
    automation.kind === "statechart"
      ? automation.runs.map((run, index) => ({
          ...run,
          automation,
          number: automation.runs.length - index,
        }))
      : [],
  );
  const compareStart = (a: { readonly startedAt: DateTime.Utc }, b: typeof a) =>
    DateTime.toEpochMillis(b.startedAt) - DateTime.toEpochMillis(a.startedAt);
  const titleOf = (id: StepAutomationId, phase = 1) => {
    const automation = titles.data?.find((each) => each.id === id);
    return automation === undefined ? t("Unavailable automation") : runTitle(automation, phase);
  };
  return {
    runs: [...agentRuns, ...chartRuns].toSorted(compareStart),
    agentRuns: agentRuns.toSorted(compareStart),
    titleOf,
    titlesError: titles.error,
  };
}

/** The report the step's newest run to write one left, once no run is going; the runs until then. */
function StepProgress({ view }: { readonly view: StepView }) {
  const t = useTranslation();
  const now = useNowMinute();
  const { agentRuns: runs, titleOf } = useStepRuns(view);
  const reportText = useReportText();
  const reported = runs.find((run) => run.report !== null);
  if (
    reported === undefined ||
    reported.report === null ||
    runs.some((run) => run.status === "running")
  )
    return <StepRunTimeline view={view} />;
  return (
    <section aria-label={t("Report")} className="card flex flex-col gap-3.5 px-5 py-4.5 text-sm">
      <h3 className="font-semibold text-foreground/80">{t("Report")}</h3>
      <MarkdownText text={reportText(reported.report)} />
      <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>{titleOf(reported.automation.id, reported.phase)}</span>
        <RunLink
          stepId={view.step.id}
          chatId={reported.chatId}
          number={reported.number}
          className="hover:text-foreground hover:underline"
        />
        {formatRelativeTimeLabel(reported.endedAt ?? reported.startedAt, now)}
      </p>
    </section>
  );
}

/** The step's automation runs, oldest first, one under another: how each went and what it reported. */
function StepRunTimeline({ view }: { readonly view: StepView }) {
  const t = useTranslation();
  const reportText = useReportText();
  const now = useNowMinute();
  const { agentRuns: runs, titleOf } = useStepRuns(view);
  const name = stepNameParts.exec(view.definition.name);
  const title = t("{0} automations", name === null ? view.definition.name : t("Step {0}", name[1]));
  return (
    <section aria-label={title} className="card flex flex-col gap-3.5 px-5 py-4.5 text-sm">
      <h3 className="font-semibold text-foreground/80">{title}</h3>
      {runs.length === 0 ? (
        <p className="text-muted-foreground">{t("No automation has run on this item yet.")}</p>
      ) : (
        <ol className="flex flex-col">
          {runs.toReversed().map(({ automation, number, ...run }, index) => {
            const { label, Icon, tone } = RUN_STATUSES[run.status];
            const isLast = index === runs.length - 1;
            return (
              <li key={run.chatId} className="flex gap-3.5">
                <span className="flex flex-col items-center pt-0.5">
                  <span role="img" aria-label={t(label)} className="flex">
                    <Icon aria-hidden className={`size-5.5 ${tone}`} />
                  </span>
                  {isLast ? null : (
                    <span aria-hidden className="mt-1.5 min-h-4 w-0.5 flex-1 bg-border" />
                  )}
                </span>
                <div className={cn("flex min-w-0 flex-1 flex-col gap-1", !isLast && "pb-4.5")}>
                  <p className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">{titleOf(automation.id, run.phase)}</span>
                    <RunLink
                      stepId={view.step.id}
                      chatId={run.chatId}
                      number={number}
                      className="text-muted-foreground hover:text-foreground hover:underline"
                    />
                    {run.status === "running" && <Badge variant="info">{t("Running")}</Badge>}
                  </p>
                  {run.endedAt === null ? (
                    <p className="text-xs text-muted-foreground">
                      {t("Started {0}", formatRelativeTimeLabel(run.startedAt, now))}
                    </p>
                  ) : (
                    <p className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                      {formatRelativeTimeLabel(run.startedAt, now)}
                      <span className="flex items-center gap-1">
                        <TimerIcon aria-hidden className="size-3.5" />
                        {formatDurationLabel(run.startedAt, run.endedAt)}
                      </span>
                    </p>
                  )}
                  {run.latestReport !== null && (
                    <p className="wrap-break-word text-foreground/80">
                      {reportText(run.latestReport)}
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/** The runs of one statechart on a step, newest first: one as its live drawing, the others to open. */
function StepChartRuns({ runs }: { readonly runs: ReadonlyArray<ChartRunModel> }) {
  const t = useTranslation();
  const now = useNowMinute();
  const [openedId, setOpenedId] = useState(runs[0]?.id);
  const opened = runs.find(({ id }) => id === openedId);
  if (opened === undefined) return null;
  return (
    <section aria-label={opened.title} className="card flex flex-col gap-3.5 px-5 py-4.5 text-sm">
      {runs.length > 1 ? (
        <nav aria-label={t("Runs")} className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {runs.map((run, index) => (
            <button
              key={run.id}
              type="button"
              aria-current={run === opened}
              onClick={() => setOpenedId(run.id)}
              className={cn(
                "text-muted-foreground hover:text-foreground hover:underline",
                run === opened && "font-semibold text-foreground",
              )}
            >
              #{runs.length - index} · {t(RUN_STATUSES[run.status].label)} ·{" "}
              {formatRelativeTimeLabel(run.startedAt, now)}
            </button>
          ))}
        </nav>
      ) : null}
      <div className="h-[65vh] overflow-hidden rounded-lg border">
        <ChartRun key={opened.id} runId={opened.id} />
      </div>
    </section>
  );
}

/** The runs of the automations the workflow gives this step, newest first, and the way to start one. */
function StepAutomations({
  view,
  busy,
  act,
}: {
  readonly view: StepView;
  readonly busy: boolean;
  readonly act: StepAct;
}) {
  const t = useTranslation();
  const reportText = useReportText();
  const { runs, titleOf, titlesError } = useStepRuns(view);
  const now = useNowMinute();
  const runnable = view.automations.filter((automation) => automation.runLabel !== null);
  // While a step's only automation runs, there is nothing to start.
  const isOnlyAutomationRunning = runnable.length === 1 && runnable[0]?.runs[0]?.endedAt === null;
  // Entering the step tried them, so they are older than its runs.
  const skipped = view.step.skippedAutomations ?? [];
  if (runs.length === 0 && skipped.length === 0 && runnable.length === 0) return null;
  const call = (
    tag: "workflows.runStepAutomation" | "workflows.stopStepAutomation",
    automationId: StepAutomationId,
  ) => void act(() => api(tag, { stepId: view.step.id, automationId }));
  const runningCount = runs.filter(({ endedAt }) => endedAt === null).length;
  return (
    <aside aria-label={t("Automations")} className="card flex flex-col gap-3 p-4 text-sm">
      <div className="flex items-center gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <ZapIcon aria-hidden className="size-4" />
        </span>
        <h2 className="min-w-0 flex-1 text-sm font-semibold">{t("Automations")}</h2>
        {runningCount > 0 && (
          <Badge variant="info">
            {runningCount} {t("running")}
          </Badge>
        )}
      </div>
      {titlesError && <ErrorText text={titlesError} />}
      {runs.length === 0 && skipped.length === 0 ? (
        <p className="text-muted-foreground">{t("No automation has run on this item yet.")}</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {runs.map(({ automation, number, ...run }) => {
            const { label, Icon, tone } = RUN_STATUSES[run.status];
            const isOpen = run.endedAt === null;
            const isInChat = "chatId" in run;
            return (
              <li
                key={isInChat ? run.chatId : run.id}
                className={cn(
                  "flex flex-col gap-1 rounded-lg border p-3",
                  isOpen && "border-info/24 bg-info/6",
                )}
              >
                <div className="flex min-h-6 items-center gap-2">
                  <span role="img" aria-label={t(label)} className="flex size-4 shrink-0">
                    <Icon aria-hidden className={`size-4 ${tone}`} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="font-semibold">
                      {isInChat ? titleOf(automation.id, run.phase) : run.title}
                    </span>{" "}
                    {isInChat ? (
                      <RunLink
                        stepId={view.step.id}
                        chatId={run.chatId}
                        number={number}
                        className="text-xs text-muted-foreground hover:text-foreground hover:underline"
                      />
                    ) : (
                      <span className="text-xs text-muted-foreground">#{number}</span>
                    )}
                  </span>
                  {isOpen
                    ? automation.canStop && (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => call("workflows.stopStepAutomation", automation.id)}
                        >
                          <SquareIcon aria-hidden className="size-2.5 fill-current" />
                          {t("Stop")}
                        </Button>
                      )
                    : automation.runLabel !== null && (
                        <Menu>
                          <MenuTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                disabled={busy}
                                aria-label={t("Options for run {0}", number)}
                              />
                            }
                          >
                            <MoreHorizontalIcon aria-hidden />
                          </MenuTrigger>
                          <MenuPopup align="end">
                            <MenuItem
                              onClick={() => call("workflows.runStepAutomation", automation.id)}
                            >
                              <PlayIcon />
                              {t("Run again")}
                            </MenuItem>
                          </MenuPopup>
                        </Menu>
                      )}
                </div>
                <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {isInChat && !isOpen && run.latestReport !== null && (
                    <p className="pl-6 wrap-break-word text-foreground">
                      {reportText(run.latestReport)}
                    </p>
                  )}
                  <RunDetail Icon={CalendarIcon}>
                    {formatRelativeTimeLabel(run.startedAt, now)}
                  </RunDetail>
                  {run.endedAt === null ? (
                    <Badge variant="info" className="ms-6 self-start">
                      {t(isInChat ? "In progress" : label)}
                    </Badge>
                  ) : (
                    <RunDetail Icon={TimerIcon}>
                      {formatDurationLabel(run.startedAt, run.endedAt)}
                    </RunDetail>
                  )}
                  {isInChat && isOpen && <ProgressReport report={run.latestReport} isRunning />}
                </div>
              </li>
            );
          })}
          {skipped.map((entry) => (
            <li
              key={`${entry.automationId}-skipped`}
              className="flex flex-col gap-1 rounded-lg border p-3"
            >
              <div className="flex min-h-6 items-center gap-2">
                <span role="img" aria-label={t("Not started")} className="flex size-4 shrink-0">
                  <CircleXIcon aria-hidden className="size-4 text-destructive-foreground" />
                </span>
                <span className="min-w-0 flex-1 font-semibold">{titleOf(entry.automationId)}</span>
              </div>
              <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                <p className="pl-6">{t("Didn't start automatically on step entry")}</p>
                <p className="pl-6 wrap-break-word text-foreground">
                  {isAutomationSkipReason(entry.reason)
                    ? t(AUTOMATION_SKIP_REASONS[entry.reason])
                    : entry.reason}
                </p>
                <RunDetail Icon={CalendarIcon}>{formatRelativeTimeLabel(entry.at, now)}</RunDetail>
              </div>
            </li>
          ))}
        </ol>
      )}
      {runnable.length > 0 && !isOnlyAutomationRunning && (
        <RunAutomation
          automations={runnable.map(({ id }) => ({ id, title: titleOf(id) }))}
          busy={busy}
          onRun={(id) => call("workflows.runStepAutomation", id)}
        />
      )}
    </aside>
  );
}

export function RunDetail({
  Icon,
  children,
}: {
  readonly Icon: LucideIcon;
  readonly children: ReactNode;
}) {
  return (
    <p className="flex items-center gap-2">
      <span aria-hidden className="flex w-4 shrink-0 justify-center">
        <Icon className="size-3" />
      </span>
      {children}
    </p>
  );
}

/** Starts one of the step's automations, chosen in a popover. */
function RunAutomation({
  automations,
  busy,
  onRun,
}: {
  readonly automations: ReadonlyArray<{ readonly id: StepAutomationId; readonly title: string }>;
  readonly busy: boolean;
  readonly onRun: (automationId: StepAutomationId) => void;
}) {
  const t = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [chosen, setChosen] = useState<StepAutomationId | null>(null);
  const selected = automations.find(({ id }) => id === chosen) ?? automations[0];
  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger render={<Button className="w-full" />}>
        <PlayIcon aria-hidden className="fill-current" />
        {t("Run Automation")}
      </PopoverTrigger>
      <PopoverPopup align="start" width="md">
        <div className="flex flex-col gap-3">
          <Field label={t("Automation")}>
            <Select<StepAutomationId>
              value={selected?.id ?? null}
              onValueChange={(value) =>
                setChosen(automations.find(({ id }) => id === value)?.id ?? null)
              }
            >
              <SelectTrigger size="sm">
                <SelectValue>{selected?.title}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {automations.map(({ id, title }) => (
                  <SelectItem key={id} value={id}>
                    {title}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>
          <div className="flex justify-end gap-2 border-t pt-3">
            <Button size="sm" variant="outline" onClick={() => setIsOpen(false)}>
              {t("Cancel")}
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                setIsOpen(false);
                if (selected !== undefined) onRun(selected.id);
              }}
            >
              {t("Run automation")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/**
 * What still stops the step from being marked done: each empty field, which scrolls to it, and
 * each unfinished sub-step.
 */
function MissingRecap({
  missing,
  unfinished,
  unconfirmed,
}: {
  readonly missing: ReturnType<typeof missingFields>;
  readonly unfinished: ReadonlyArray<StepNameView>;
  readonly unconfirmed: StepView["fields"];
}) {
  const t = useTranslation();
  const reveal = (key: string) => {
    const target = document.querySelector<HTMLElement>(`[data-field-key="${CSS.escape(key)}"]`);
    target?.scrollIntoView({ block: "center" });
    target?.querySelector<HTMLElement>("input:not([hidden]), textarea, button")?.focus();
  };
  return (
    <div
      role="alert"
      className="flex flex-col gap-1.5 rounded-lg border border-destructive/36 px-3 py-2 text-sm"
    >
      <p className="font-medium">{t("To mark this step done:")}</p>
      <ul className="flex flex-col gap-0.5">
        {missing.map((field) => (
          <li key={field.key}>
            <button
              type="button"
              className="text-left text-destructive hover:underline"
              onClick={() => reveal(field.key)}
            >
              {t("Fill in")} {field.name}
            </button>
          </li>
        ))}
        {unconfirmed.map((field) => (
          <li key={`review-${field.key}`}>
            <button
              type="button"
              className="text-left text-destructive hover:underline"
              onClick={() => reveal(field.key)}
            >
              {t("Confirm reviews for")} {field.label}
            </button>
          </li>
        ))}
        {unfinished.map((subStep) => (
          <li key={subStep.id} className="text-destructive">
            {t("Finish")} {subStep.name}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The item's title, and under it the open step with the steps it sits in and the way to its
 * instructions. Then the step the item is in when that isn't the step on the page, and why the item
 * was cancelled or the step blocked.
 */
function ItemHeader({ view }: { readonly view: StepView }) {
  const t = useTranslation();
  const { step } = view;
  const hasStepper = (view.stepNavigation?.length ?? 0) > 0;
  const current =
    view.otherSteps.find(
      ({ step: other }) => other.id !== step.id && other.status.type !== "completed",
    )?.name ?? null;
  return (
    <header className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <h2 className="text-3xl font-bold tracking-tight wrap-anywhere">{view.ticket.title}</h2>
        {!hasStepper || view.parents.length > 0 ? (
          <h3 className="text-sm text-muted-foreground">
            {view.parents.map((parent) => (
              <Fragment key={parent.id}>
                <Link
                  to="/my-work/$stepId"
                  params={{ stepId: parent.id }}
                  className="hover:text-foreground hover:underline"
                >
                  {parent.name}
                </Link>
                {" › "}
              </Fragment>
            ))}
            {view.definition.name}
          </h3>
        ) : null}
      </div>
      {!hasStepper && current !== null ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">
            {t("In")} {current}
          </Badge>
        </div>
      ) : null}
      {view.ticket.status.type === "cancelled" && view.ticket.status.reason !== undefined ? (
        <p className="rounded-lg border border-border bg-muted px-3 py-2 text-sm">
          <span className="font-medium">{t("Cancelled:")}</span> {view.ticket.status.reason}
        </p>
      ) : null}
      {step.status.type === "blocked" ? (
        <p className="rounded-lg border border-border bg-muted px-3 py-2 text-sm">
          <span className="font-medium">{t("Blocked:")}</span> {step.status.reason}
        </p>
      ) : null}
    </header>
  );
}

/** The open step's instructions, under its name. */
function StepInstructions({ view }: { readonly view: StepView }) {
  return (
    <div className="card flex flex-col gap-3 p-4">
      <h2 className="text-base font-medium">{view.definition.name}</h2>
      <p className="text-sm whitespace-pre-wrap text-foreground/80">
        {view.definition.instructions}
      </p>
    </div>
  );
}

/**
 * The Details card, collapsible like a ticket's: who has the open step and the item's project.
 * Cancelling is on the status.
 */
function ItemDetails({
  view,
  actions,
  busy,
  act,
}: {
  readonly view: StepView;
  readonly actions: StepActions;
  readonly busy: boolean;
  readonly act: StepAct;
}) {
  const t = useTranslation();
  const { step, ticket: item } = view;
  return (
    <CardFold as="aside" title={t("Details")}>
      <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
        <dt className="text-muted-foreground">{t("Assignee")}</dt>
        <dd className="min-w-0">
          {actions.canSetAssignee ? (
            <AssigneePicker
              current={step.assignee}
              memberIds={view.assignableUserIds}
              disabled={busy}
              onPick={(assignee) =>
                void act(() =>
                  api("workflows.setStepAssignee", {
                    stepId: step.id,
                    assignee,
                  }),
                )
              }
            />
          ) : (
            <ActorName actor={step.assignee} />
          )}
        </dd>
        <dt className="text-muted-foreground">{t("Project")}</dt>
        <dd className="min-w-0 truncate">
          <Link to="/boards/$slug" params={{ slug: item.projectId }} className="hover:underline">
            {view.projectName}
          </Link>
        </dd>
      </dl>
    </CardFold>
  );
}
