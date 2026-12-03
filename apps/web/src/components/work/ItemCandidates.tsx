import { resolveRecordDisplay } from "@t45/contracts/models/Layout";
import type { StepView } from "@t45/contracts/resources/Workflows";
import { useState } from "react";
import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { cn } from "../../lib/utils";
import { api } from "../../rpc/api";
import { listImageUrls } from "../collections/RecordDisplay";
import { formatRecordValue } from "../collections/Records";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { ErrorText } from "../ui/error-text";
import { RecordComparison } from "./RecordComparison";

type CandidateInput = NonNullable<
  NonNullable<StepView["calculatedReview"]>["items"]
>["candidateInputs"][number];
type Candidate = CandidateInput["candidates"][number];

/**
 * The candidates an earlier step passed on for one record, each with why it was proposed: people
 * remove the ones that don't compare, and the calculation leaves them out for this record.
 */
export function ItemCandidates({
  view,
  itemKey,
  isEditable,
  onChanged,
}: {
  readonly view: StepView;
  readonly itemKey: string;
  readonly isEditable: boolean;
  readonly onChanged: () => void;
}) {
  const t = useTranslation();
  const [opened, setOpened] = useState<{
    readonly input: CandidateInput;
    readonly candidate: Candidate;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const groups = (view.calculatedReview?.items?.candidateInputs ?? []).flatMap((input) => {
    const field = view.inputs.find(({ key }) => key === input.fieldKey);
    const candidates = input.candidates
      .filter(({ sourceRecordKeys }) => sourceRecordKeys.includes(itemKey))
      .toSorted((one, other) => (other.proposal?.score ?? -1) - (one.proposal?.score ?? -1));
    return field === undefined || candidates.length === 0 ? [] : [{ input, field, candidates }];
  });
  if (groups.length === 0) return null;
  const setRemoved = (recordKey: string, isRemoved: boolean) => {
    setIsBusy(true);
    setError(null);
    api("workflows.setCandidateRemoved", {
      stepId: view.step.id,
      recordKey,
      sourceRecordKey: itemKey,
      isRemoved,
    })
      .then(onChanged, (cause: unknown) => setError(describeFailure(cause)))
      .finally(() => setIsBusy(false));
  };
  const openedField = opened && view.inputs.find(({ key }) => key === opened.input.fieldKey);
  const openedRecord = openedField?.records.find(({ key }) => key === opened?.candidate.recordKey);
  return (
    <>
      {groups.map(({ input, field, candidates }) => {
        const display = field.collection ? resolveRecordDisplay(field.collection) : undefined;
        const kept = candidates.filter(({ removedFrom }) => !removedFrom.includes(itemKey));
        return (
          <section
            key={`${input.sourceStepId}.${input.fieldKey}`}
            aria-label={field.label}
            className="flex flex-col gap-2"
          >
            <h3 className="text-sm font-semibold">
              {t("{0}: {1} of {2} compared", field.label, kept.length, candidates.length)}
            </h3>
            <ul className="overflow-hidden rounded-xl border">
              {candidates.map((candidate) => {
                const record = field.records.find(({ key }) => key === candidate.recordKey);
                const title = display?.title;
                const label =
                  (record &&
                    title &&
                    formatRecordValue(title, record.values[title.id], record.files)) ||
                  candidate.recordKey;
                const image = record && display ? listImageUrls(display, record)[0] : undefined;
                const isRemoved = candidate.removedFrom.includes(itemKey);
                return (
                  <li
                    key={candidate.recordKey}
                    className={cn(
                      "grid grid-cols-[4rem_minmax(0,1fr)_auto] items-center gap-4 border-t px-4 py-3 text-sm first:border-t-0",
                      isRemoved && "bg-muted/40 text-muted-foreground",
                    )}
                  >
                    <div
                      aria-hidden
                      className="flex size-16 items-center justify-center overflow-hidden rounded-lg border bg-muted"
                    >
                      {image === undefined ? null : (
                        <img src={image} alt="" className="size-full bg-white object-contain" />
                      )}
                    </div>
                    <div className="flex min-w-0 flex-col gap-1">
                      <span
                        className={cn("font-semibold wrap-anywhere", isRemoved && "line-through")}
                      >
                        {label}
                      </span>
                      <span className="flex flex-wrap items-center gap-2 text-xs">
                        {candidate.proposal?.score === undefined ? null : (
                          <Badge variant="success">{t("Fit {0}%", candidate.proposal.score)}</Badge>
                        )}
                        {isRemoved ? <span>{t("Removed")}</span> : null}
                      </span>
                      {candidate.proposal ? (
                        <span className="line-clamp-2">{candidate.proposal.whyYes}</span>
                      ) : null}
                    </div>
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setOpened({ input, candidate })}
                      >
                        {t("Details")}
                      </Button>
                      {isEditable ? (
                        <Button
                          type="button"
                          size="sm"
                          variant={isRemoved ? "outline" : "destructive"}
                          disabled={isBusy}
                          onClick={() => setRemoved(candidate.recordKey, !isRemoved)}
                        >
                          {isRemoved ? t("Restore") : t("Remove")}
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      {error && <ErrorText text={error} />}
      <Dialog open={opened !== null} onOpenChange={(isOpen) => !isOpen && setOpened(null)}>
        <DialogPopup aria-label={t("Details")} className="sm:max-w-7xl">
          <DialogHeader>
            <DialogTitle className="me-8">{openedField?.label ?? t("Details")}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            {opened && openedField?.collection && openedRecord ? (
              <div className="flex flex-col gap-4">
                <RecordComparison
                  inputs={view.inputs}
                  collection={openedField.collection}
                  record={openedRecord}
                  rationale={opened.candidate.proposal?.whyYes ?? ""}
                  comparison={opened.candidate.proposal?.comparison}
                  criteriaSources={opened.input.comparisonSources}
                  comparisonFields={openedField.comparisonFields}
                />
                {opened.candidate.proposal ? (
                  <section className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
                    <h4 className="font-medium">{t("Why it fits")}</h4>
                    <p className="whitespace-pre-wrap wrap-anywhere">
                      {opened.candidate.proposal.whyYes}
                    </p>
                    <h4 className="mt-2 font-medium">{t("Why it may not")}</h4>
                    <p className="whitespace-pre-wrap wrap-anywhere">
                      {opened.candidate.proposal.whyNo || t("Nothing against it.")}
                    </p>
                  </section>
                ) : null}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t("The record is gone.")}</p>
            )}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
