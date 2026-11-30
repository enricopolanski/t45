import { useTranslation } from "~/i18n/locale";
import { resolveRecordDisplay } from "@t45/contracts/models/Layout";
import {
  evaluateProposalFilterCascade,
  openProposals,
  type ProposalFilterDraftAnswer,
} from "@t45/contracts/models/Workflow";
import type { FieldView, StepView } from "@t45/contracts/resources/Workflows";
import { type ReactNode, useState } from "react";
import { ChevronRightIcon } from "lucide-react";

import { listImageUrls } from "../collections/RecordDisplay";
import { formatRecordValue } from "../collections/Records";
import { MarkdownText } from "../markdown/MarkdownText";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ErrorText } from "../ui/error-text";
import { Tabs, TabsCount, TabsList, TabsTab } from "../ui/tabs";
import { FieldValue } from "./StepFields";
import { criterionStateLabel } from "./ComparisonCriteriaTable";
import { RecordComparison } from "./RecordComparison";
import { useWorkDirectory } from "./useWorkDirectory";
import { actorName } from "./workLogic";

type Proposal = StepView["proposals"][number];

/** The view of the field at `key`, among `fields` or in their groups' rows. */
const findField = (fields: ReadonlyArray<FieldView>, key: string): FieldView | null => {
  for (const field of fields) {
    if (field.key === key) return field;
    for (const row of field.rows) {
      const found = findField(row.fields, key);
      if (found !== null) return found;
    }
  }
  return null;
};

const proposalLabel = (field: FieldView | null, proposal: Proposal): string => {
  if (field?.type === "records" && field.collection !== null && proposal.record !== null) {
    const title = resolveRecordDisplay(field.collection).title;
    if (title !== undefined) {
      const formatted = formatRecordValue(
        title,
        proposal.record.values[title.id],
        proposal.record.files,
      );
      if (formatted) return formatted;
    }
    return proposal.record.key;
  }
  return typeof proposal.value === "string" ? proposal.value : JSON.stringify(proposal.value);
};

/** The first image of the record a proposal links, as a small thumbnail. */
function ProposalThumbnail({
  field,
  proposal,
}: {
  readonly field: FieldView | null;
  readonly proposal: Proposal;
}) {
  const image =
    field?.collection == null || proposal.record === null
      ? undefined
      : listImageUrls(resolveRecordDisplay(field.collection), proposal.record)[0];
  return (
    <div
      aria-hidden
      className="flex size-28 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted"
    >
      {image === undefined ? null : (
        <img src={image} alt="" className="size-full bg-white object-contain" />
      )}
    </div>
  );
}

/** The characteristics where a proposal's record falls short of its source, as short tags. */
function DifferenceTags({
  view,
  proposal,
}: {
  readonly view: StepView;
  readonly proposal: Proposal;
}) {
  const t = useTranslation();
  const { comparison } = proposal;
  if (comparison === undefined) return null;
  const criteria =
    view.comparisonSources?.[proposal.fieldKey]?.records.find(
      ({ recordKey }) => recordKey === comparison.sourceRecordKey,
    )?.criteria ?? [];
  const tags = comparison.assessments.flatMap(({ criterionId, status }) => {
    const name = criteria.find(({ id }) => id === criterionId)?.name;
    return name === undefined || status === "equal" || status === "very_similar"
      ? []
      : [{ criterionId, name, status }];
  });
  if (tags.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1.5">
      {tags.map(({ criterionId, name, status }) => (
        <Badge key={criterionId} variant={status === "different" ? "error" : "warning"}>
          {name}: {t(criterionStateLabel(status))}
        </Badge>
      ))}
    </span>
  );
}

/** What a proposal would change: the record it links, or the field's value now and proposed. */
function ProposedValue({
  field,
  proposal,
  inputs,
  criteriaSources,
}: {
  readonly field: FieldView;
  readonly proposal: Proposal;
  readonly inputs: ReadonlyArray<FieldView>;
  readonly criteriaSources: NonNullable<StepView["comparisonSources"]>[string] | undefined;
}) {
  const t = useTranslation();
  if (field.type === "records") {
    return field.collection === null || proposal.record === null ? (
      <p className="text-sm text-muted-foreground">{t("The record is gone.")}</p>
    ) : (
      <RecordComparison
        key={proposal.id}
        inputs={inputs}
        collection={field.collection}
        record={proposal.record}
        rationale={proposal.whyYes}
        comparison={proposal.comparison}
        criteriaSources={criteriaSources}
        comparisonFields={field.comparisonFields}
      />
    );
  }
  const { linkUrl: _, ...unlinked } = field;
  return (
    <dl className="grid gap-3 sm:grid-cols-2">
      <ValueBox term={t("Now")} field={field} />
      <ValueBox term={t("Proposed")} field={{ ...unlinked, value: proposal.value }} />
    </dl>
  );
}

function ProposalComment({ proposal }: { readonly proposal: Proposal }) {
  const t = useTranslation();
  return (
    <section
      aria-label={t("Comment")}
      className="flex flex-col gap-3 rounded-lg border p-3 text-sm"
    >
      <h3 className="font-semibold">{t("Comment")}</h3>
      <section aria-label={t("Why it fits")} className="flex min-w-0 flex-col gap-1">
        <h4 className="font-medium">{t("Why it fits")}</h4>
        <MarkdownText text={proposal.whyYes} className="wrap-anywhere" />
      </section>
      <section aria-label={t("Why it may not")} className="flex min-w-0 flex-col gap-1">
        <h4 className="font-medium">{t("Why it may not")}</h4>
        <MarkdownText text={proposal.whyNo || t("Nothing against it.")} className="wrap-anywhere" />
      </section>
    </section>
  );
}

function ValueBox({ term, field }: { readonly term: string; readonly field: FieldView }) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border p-3">
      <dt className="text-xs text-muted-foreground">{term}</dt>
      <dd>
        <FieldValue field={field} />
      </dd>
    </div>
  );
}

const CANDIDATE_GRID =
  "grid grid-cols-[1.25rem_7rem_minmax(0,2fr)_minmax(0,3fr)_2.75rem] items-center gap-4 pr-2 pl-4";

/** A candidate as a row of a question or the summary: its image, name and why it's there. */
function CandidateRow({
  field,
  proposal,
  label,
  checkbox,
  onOpen,
  children,
}: {
  readonly field: FieldView | null;
  readonly proposal: Proposal;
  readonly label: string;
  readonly checkbox?: ReactNode;
  readonly onOpen?: () => void;
  readonly children: ReactNode;
}) {
  const t = useTranslation();
  return (
    <li className={`${CANDIDATE_GRID} border-t py-3 first:border-t-0 text-sm`}>
      {checkbox ?? <span />}
      <ProposalThumbnail field={field} proposal={proposal} />
      <div className="flex min-w-0 flex-col gap-1">
        <span className="font-semibold wrap-anywhere">{label}</span>
        {typeof proposal.value === "string" && proposal.value !== label ? (
          <span className="truncate text-xs text-muted-foreground">{proposal.value}</span>
        ) : null}
        {proposal.score === undefined ? null : (
          <span className="text-xs font-semibold">{t("Fit {0}%", proposal.score)}</span>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
      {onOpen === undefined ? (
        <span />
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("Details for {0}", label)}
          onClick={onOpen}
        >
          <ChevronRightIcon />
        </Button>
      )}
    </li>
  );
}

/**
 * The open proposals of a step, starting with any saved discrepancy-filter cascade before
 * individual review, best first. At the end of the cascade, the reviewer can approve surviving
 * candidates and discard excluded ones in one step, or inspect remaining candidates individually.
 */
export function ProposalReview({
  view,
  onReview,
  onReviewMany,
}: {
  readonly view: StepView;
  readonly onReview: (proposal: Proposal, isApproved: boolean) => Promise<string | null>;
  readonly onReviewMany: (
    fieldKey: string,
    decisions: {
      readonly approveIds: ReadonlyArray<string>;
      readonly discardIds: ReadonlyArray<string>;
    },
  ) => Promise<string | null>;
}) {
  const t = useTranslation();
  const directory = useWorkDirectory();
  const [isOpen, setIsOpen] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [postponed, setPostponed] = useState<ReadonlyArray<string>>([]);
  const [mode, setMode] = useState<"cascade" | "individual">("individual");
  const [draftAnswers, setDraftAnswers] = useState<
    Readonly<Record<string, ProposalFilterDraftAnswer>>
  >({});
  const [uncheckedByFilter, setUncheckedByFilter] = useState<
    Readonly<Record<string, ReadonlyArray<string>>>
  >({});
  const [uncheckedApprovals, setUncheckedApprovals] = useState<ReadonlyArray<string>>([]);
  const [stepIndex, setStepIndex] = useState(0);
  const [isConfirming, setIsConfirming] = useState(false);
  /** The candidate opened from a question; one by one starts there. */
  const [focusedId, setFocusedId] = useState<string | null>(null);

  const open = openProposals(view.proposals);
  const remaining = open.filter((candidate) => !postponed.includes(candidate.id));
  const savedFilters = view.step.proposalFilters ?? [];
  const cascadeFieldKey =
    remaining.find((candidate) =>
      savedFilters.some(
        (filter) =>
          filter.fieldKey === candidate.fieldKey &&
          filter.items.some((item) => item.proposalId === candidate.id),
      ),
    )?.fieldKey ?? null;
  const cascadeField = cascadeFieldKey === null ? null : findField(view.fields, cascadeFieldKey);
  const cascadeOpen =
    cascadeFieldKey === null
      ? []
      : remaining.filter((candidate) => candidate.fieldKey === cascadeFieldKey);
  const cascadeFilters =
    cascadeFieldKey === null
      ? []
      : savedFilters.filter((filter) => filter.fieldKey === cascadeFieldKey);
  const cascade = evaluateProposalFilterCascade(cascadeOpen, cascadeFilters, draftAnswers);
  const hasQuestions = cascadeField !== null && cascade.steps.length > 0;
  const isCascadeMode = mode === "cascade" && hasQuestions;

  const proposal = remaining.find(({ id }) => id === focusedId) ?? remaining[0];
  if (open.length === 0 && !isOpen) return null;
  const field = isCascadeMode
    ? cascadeField
    : proposal === undefined
      ? null
      : findField(view.fields, proposal.fieldKey);
  const criteriaSources = field && view.comparisonSources?.[field.key];
  const hasScopedRationale = !criteriaSources || proposal?.comparison !== undefined;

  const proposalById = new Map(cascadeOpen.map((item) => [item.id, item]));
  const safeIndex = Math.min(stepIndex, Math.max(0, cascade.steps.length - 1));
  const currentStep = isCascadeMode ? cascade.steps[safeIndex] : undefined;
  const currentLiveIds = currentStep?.liveItems.map((item) => item.proposalId) ?? [];
  const currentUnchecked =
    currentStep === undefined ? [] : (uncheckedByFilter[currentStep.filter.id] ?? []);
  const currentCheckedIds = currentLiveIds.filter((id) => !currentUnchecked.includes(id));

  const canBulkApprove = cascadeField?.type === "records" || cascade.inPlayIds.length <= 1;
  const checkedApproveIds = canBulkApprove
    ? cascade.inPlayIds.filter((id) => !uncheckedApprovals.includes(id))
    : [];

  const openDialog = () => {
    setFocusedId(null);
    setPostponed([]);
    setDraftAnswers({});
    setUncheckedByFilter({});
    setUncheckedApprovals([]);
    setStepIndex(0);
    setIsConfirming(false);
    setError(null);
    const hasFilters = open.some((candidate) =>
      savedFilters.some(
        (filter) =>
          filter.fieldKey === candidate.fieldKey &&
          filter.items.some((item) => item.proposalId === candidate.id),
      ),
    );
    setMode(hasFilters ? "cascade" : "individual");
    setIsOpen(true);
  };

  const review = (isApproved: boolean) => {
    if (proposal === undefined) return;
    setIsBusy(true);
    setError(null);
    void onReview(proposal, isApproved).then((failure) => {
      setIsBusy(false);
      setError(failure);
      if (failure === null && remaining.length === 1) setIsOpen(false);
    });
  };

  const toggleItemChecked = (filterId: string, proposalId: string, isChecked: boolean) => {
    setUncheckedByFilter((current) => {
      const existing = current[filterId] ?? [];
      const next = isChecked
        ? existing.filter((id) => id !== proposalId)
        : existing.includes(proposalId)
          ? existing
          : [...existing, proposalId];
      return { ...current, [filterId]: next };
    });
  };

  const setAllItemsChecked = (filterId: string, isChecked: boolean) =>
    setUncheckedByFilter((current) => ({
      ...current,
      [filterId]: isChecked ? [] : currentLiveIds,
    }));

  const toggleApprovalChecked = (proposalId: string, isChecked: boolean) => {
    setUncheckedApprovals((current) =>
      isChecked
        ? current.filter((id) => id !== proposalId)
        : current.includes(proposalId)
          ? current
          : [...current, proposalId],
    );
  };

  const answerFilter = (decision: "accept" | "exclude") => {
    if (currentStep === undefined) return;
    const nextAnswer: ProposalFilterDraftAnswer = {
      decision,
      shownIds: currentLiveIds,
      excludedIds: decision === "exclude" ? currentCheckedIds : [],
    };
    const nextDrafts = { ...draftAnswers, [currentStep.filter.id]: nextAnswer };
    setDraftAnswers(nextDrafts);
    setError(null);
    const next = evaluateProposalFilterCascade(cascadeOpen, cascadeFilters, nextDrafts);
    const currentPos = next.steps.findIndex((step) => step.filter.id === currentStep.filter.id);
    const nextAfter = next.steps.findIndex(
      (step, index) => index > currentPos && step.answer === null,
    );
    if (nextAfter >= 0) {
      setStepIndex(nextAfter);
      setIsConfirming(false);
      return;
    }
    if (next.nextUnansweredIndex >= 0) {
      setStepIndex(next.nextUnansweredIndex);
      setIsConfirming(false);
      return;
    }
    setIsConfirming(true);
  };

  const applyBatch = (approveIds: ReadonlyArray<string>, discardIds: ReadonlyArray<string>) => {
    if (cascadeFieldKey === null || (approveIds.length === 0 && discardIds.length === 0)) {
      setIsConfirming(false);
      setMode("individual");
      return;
    }
    const resolvedCount = approveIds.length + discardIds.length;
    setIsBusy(true);
    setError(null);
    void onReviewMany(cascadeFieldKey, { approveIds, discardIds }).then((failure) => {
      setIsBusy(false);
      setError(failure);
      if (failure !== null) return;
      setDraftAnswers({});
      setUncheckedByFilter({});
      setUncheckedApprovals([]);
      setStepIndex(0);
      setIsConfirming(false);
      setMode("individual");
      if (remaining.length <= resolvedCount) setIsOpen(false);
    });
  };

  const excludedReasonsById = new Map<string, Array<string>>();
  for (const step of cascade.steps) {
    if (step.answer?.decision !== "exclude") continue;
    for (const id of step.answer.excludedIds) {
      const reasons = excludedReasonsById.get(id) ?? [];
      const item = step.liveItems.find((entry) => entry.proposalId === id);
      if (item !== undefined) reasons.push(item.reason);
      excludedReasonsById.set(id, reasons);
    }
  }

  const viewKey = isCascadeMode
    ? isConfirming
      ? "cascade-confirm"
      : `cascade-question-${currentStep?.filter.id ?? "none"}`
    : `individual-${proposal?.id ?? "empty"}`;
  const isAllChecked =
    currentLiveIds.length > 0 && currentCheckedIds.length === currentLiveIds.length;

  return (
    <>
      <div>
        <Button type="button" size="sm" onClick={openDialog}>
          {t("Review ({0})", open.length)}
        </Button>
      </div>
      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogPopup
          aria-label={t("Review")}
          className={field?.type === "records" ? "sm:max-w-7xl" : "sm:max-w-3xl"}
        >
          <DialogHeader>
            <DialogTitle className="me-8">
              {field === null ? t("Review") : t("Review {0}", field.label)}
            </DialogTitle>
            {hasQuestions ? (
              <Tabs
                className="mt-3"
                value={isCascadeMode ? "questions" : "individual"}
                onValueChange={(value) => {
                  setError(null);
                  setMode(value === "questions" ? "cascade" : "individual");
                }}
              >
                <TabsList variant="card" aria-label={t("Review mode")}>
                  <TabsTab variant="card" value="questions" disabled={isBusy}>
                    {t("By question")}
                    <TabsCount>{cascade.steps.length}</TabsCount>
                  </TabsTab>
                  <TabsTab variant="card" value="individual" disabled={isBusy}>
                    {t("One by one")}
                    <TabsCount>{remaining.length}</TabsCount>
                  </TabsTab>
                </TabsList>
              </Tabs>
            ) : null}
          </DialogHeader>
          <div key={viewKey} className="flex min-h-0 flex-1 flex-col">
            {isCascadeMode ? (
              isConfirming ? (
                <>
                  <DialogPanel>
                    <div className="flex flex-col gap-5">
                      <h3 className="text-base font-semibold">{t("Review summary")}</h3>
                      {canBulkApprove && cascade.inPlayIds.length > 0 ? (
                        <section className="flex flex-col gap-2">
                          <h4 className="text-sm font-semibold">
                            {t("To approve ({0})", checkedApproveIds.length)}
                          </h4>
                          <ul className="overflow-hidden rounded-xl border">
                            {cascade.inPlayIds.map((id) => {
                              const entry = proposalById.get(id);
                              if (entry === undefined) return null;
                              const label = proposalLabel(cascadeField, entry);
                              return (
                                <CandidateRow
                                  key={id}
                                  field={cascadeField}
                                  proposal={entry}
                                  label={label}
                                  checkbox={
                                    <Checkbox
                                      checked={!uncheckedApprovals.includes(id)}
                                      aria-label={t("Include {0} in approval", label)}
                                      onCheckedChange={(checked) =>
                                        toggleApprovalChecked(id, checked === true)
                                      }
                                    />
                                  }
                                >
                                  <span>{entry.whyYes}</span>
                                  {entry.whyNo ? (
                                    <span className="text-xs text-muted-foreground">
                                      {entry.whyNo}
                                    </span>
                                  ) : null}
                                </CandidateRow>
                              );
                            })}
                          </ul>
                        </section>
                      ) : null}
                      {cascade.excludedIds.length > 0 ? (
                        <section className="flex flex-col gap-2">
                          <h4 className="text-sm font-semibold">
                            {t("To discard ({0})", cascade.excludedIds.length)}
                          </h4>
                          <ul className="overflow-hidden rounded-xl border">
                            {cascade.excludedIds.map((id) => {
                              const entry = proposalById.get(id);
                              if (entry === undefined) return null;
                              return (
                                <CandidateRow
                                  key={id}
                                  field={cascadeField}
                                  proposal={entry}
                                  label={proposalLabel(cascadeField, entry)}
                                >
                                  <span className="text-muted-foreground">
                                    {(excludedReasonsById.get(id) ?? []).join(" · ")}
                                  </span>
                                </CandidateRow>
                              );
                            })}
                          </ul>
                        </section>
                      ) : null}
                      {error && <ErrorText text={error} />}
                    </div>
                  </DialogPanel>
                  <DialogFooter className="max-sm:flex-col">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => {
                        setIsConfirming(false);
                        setStepIndex(Math.max(0, cascade.steps.length - 1));
                      }}
                    >
                      {t("Back")}
                    </Button>
                    {cascade.excludedIds.length > 0 && checkedApproveIds.length > 0 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => applyBatch([], cascade.excludedIds)}
                      >
                        {t("Discard {0} only", cascade.excludedIds.length)}
                      </Button>
                    ) : null}
                    {checkedApproveIds.length > 0 ? (
                      <Button
                        type="button"
                        variant="success"
                        disabled={isBusy}
                        onClick={() => applyBatch(checkedApproveIds, cascade.excludedIds)}
                      >
                        {cascade.excludedIds.length > 0
                          ? t(
                              "Approve {0} & discard {1}",
                              checkedApproveIds.length,
                              cascade.excludedIds.length,
                            )
                          : t("Approve {0}", checkedApproveIds.length)}
                      </Button>
                    ) : cascade.excludedIds.length > 0 ? (
                      <Button
                        type="button"
                        variant="destructive"
                        disabled={isBusy}
                        onClick={() => applyBatch([], cascade.excludedIds)}
                      >
                        {t("Discard {0}", cascade.excludedIds.length)}
                      </Button>
                    ) : null}
                  </DialogFooter>
                </>
              ) : currentStep === undefined ? null : (
                <>
                  <DialogPanel>
                    <div className="flex flex-col gap-5">
                      <section className="flex flex-col gap-2.5">
                        <div className="flex flex-wrap items-center gap-3">
                          <span className="text-xs font-semibold whitespace-nowrap">
                            {t("Question {0} of {1}", safeIndex + 1, cascade.steps.length)}
                          </span>
                          <span aria-hidden className="flex w-44 gap-1">
                            {cascade.steps.map((step, index) => (
                              <span
                                key={step.filter.id}
                                className={`h-1 flex-1 rounded-full ${index <= safeIndex ? "bg-primary" : "bg-muted"}`}
                              />
                            ))}
                          </span>
                          {currentStep.isInvalidated ? (
                            <Badge variant="warning">
                              {t("Affected items changed — please review again.")}
                            </Badge>
                          ) : null}
                        </div>
                        <h3 className="max-w-4xl text-xl leading-snug font-semibold">
                          {currentStep.filter.question}
                        </h3>
                        <p className="text-muted-foreground">{currentStep.filter.driftSummary}</p>
                      </section>
                      <section
                        aria-label={t("Candidates")}
                        className="overflow-hidden rounded-xl border"
                      >
                        <div
                          className={`${CANDIDATE_GRID} bg-muted/50 py-2.5 text-xs font-semibold`}
                        >
                          <Checkbox
                            checked={isAllChecked}
                            indeterminate={!isAllChecked && currentCheckedIds.length > 0}
                            aria-label={t("Exclude all {0}", currentLiveIds.length)}
                            onCheckedChange={(checked) =>
                              setAllItemsChecked(currentStep.filter.id, checked === true)
                            }
                          />
                          <span />
                          <span>{t("{0} candidates", currentLiveIds.length)}</span>
                          <span>{t("Why it differs")}</span>
                          <span />
                        </div>
                        <ul>
                          {currentStep.liveItems.map((item) => {
                            const entry = proposalById.get(item.proposalId);
                            if (entry === undefined) return null;
                            const label = proposalLabel(cascadeField, entry);
                            return (
                              <CandidateRow
                                key={item.proposalId}
                                field={cascadeField}
                                proposal={entry}
                                label={label}
                                checkbox={
                                  <Checkbox
                                    checked={!currentUnchecked.includes(item.proposalId)}
                                    aria-label={t("Include {0} in exclusion", label)}
                                    onCheckedChange={(checked) =>
                                      toggleItemChecked(
                                        currentStep.filter.id,
                                        item.proposalId,
                                        checked === true,
                                      )
                                    }
                                  />
                                }
                                onOpen={() => {
                                  setFocusedId(item.proposalId);
                                  setMode("individual");
                                }}
                              >
                                <span>{item.reason}</span>
                                <DifferenceTags view={view} proposal={entry} />
                              </CandidateRow>
                            );
                          })}
                        </ul>
                      </section>
                      {error && <ErrorText text={error} />}
                    </div>
                  </DialogPanel>
                  <DialogFooter className="max-sm:flex-col">
                    {safeIndex > 0 ? (
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => setStepIndex(safeIndex - 1)}
                      >
                        {t("Back")}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => answerFilter("accept")}
                    >
                      {t("Keep all {0}", currentLiveIds.length)}
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={isBusy || currentCheckedIds.length === 0}
                      onClick={() => answerFilter("exclude")}
                    >
                      {t("Exclude {0}", currentCheckedIds.length)}
                    </Button>
                  </DialogFooter>
                </>
              )
            ) : (
              <>
                {proposal === undefined || field === null ? null : (
                  <DialogPanel>
                    <div className="flex flex-col gap-4">
                      <p className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                        <span className="font-semibold text-foreground">
                          {t(
                            "Candidate {0} of {1}",
                            remaining.indexOf(proposal) + 1,
                            remaining.length,
                          )}
                        </span>
                        {!hasScopedRationale || proposal.score === undefined ? null : (
                          <Badge variant="success">{t("Fit {0}%", proposal.score)}</Badge>
                        )}
                        <span>{t("Proposed by {0}", actorName(directory, proposal.author))}</span>
                      </p>
                      <ProposedValue
                        field={field}
                        proposal={proposal}
                        inputs={view.inputs}
                        criteriaSources={criteriaSources ?? undefined}
                      />
                      {hasScopedRationale && (
                        <ProposalComment key={proposal.id} proposal={proposal} />
                      )}
                      {error && <ErrorText text={error} />}
                    </div>
                  </DialogPanel>
                )}
                <DialogFooter className="max-sm:flex-col">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={isBusy || proposal === undefined}
                    onClick={() => {
                      if (proposal === undefined) return;
                      setFocusedId(null);
                      setPostponed((current) => [...current, proposal.id]);
                      if (remaining.length === 1) setIsOpen(false);
                    }}
                  >
                    {t("Maybe later")}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={isBusy || proposal === undefined}
                    onClick={() => review(false)}
                  >
                    {t("Discard")}
                  </Button>
                  <Button
                    type="button"
                    disabled={isBusy || proposal === undefined}
                    variant="success"
                    onClick={() => review(true)}
                  >
                    {t("Approve")}
                  </Button>
                </DialogFooter>
              </>
            )}
          </div>
        </DialogPopup>
      </Dialog>
    </>
  );
}
