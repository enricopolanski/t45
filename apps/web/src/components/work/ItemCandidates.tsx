import { resolveRecordDisplay } from "@t45/contracts/models/Layout";
import type { StepView } from "@t45/contracts/resources/Workflows";
import { EyeIcon, NotebookPenIcon, Undo2Icon, XIcon } from "lucide-react";
import { createContext, type ReactNode, useContext, useState } from "react";
import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { randomUUID } from "../../lib/utils";
import { api } from "../../rpc/api";
import { formatRecordValue } from "../collections/Records";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ErrorText } from "../ui/error-text";
import { Textarea } from "../ui/textarea";
import { RecordComparison } from "./RecordComparison";

type CandidateInput = NonNullable<
  NonNullable<StepView["calculatedReview"]>["items"]
>["candidateInputs"][number];
type Candidate = CandidateInput["candidates"][number];

/** What a calculation's tables show of one record's candidates: their row actions, and the removed. */
type Candidates = {
  readonly actionsOf: (recordKey: string) => ReactNode;
  readonly removed: ReadonlyArray<{ readonly recordKey: string; readonly label: string }>;
};
const CandidatesContext = createContext<Candidates | null>(null);
export const useCandidates = () => useContext(CandidatesContext);

/**
 * The candidates an earlier step passed on for one record, for the calculation's tables to show
 * in the rows that name them: people remove the ones that don't compare, and the calculation
 * leaves them out for this record, or note on one what the calculation should pass on.
 */
export function ItemCandidates({
  view,
  itemKey,
  isEditable,
  onChanged,
  children,
}: {
  readonly view: StepView;
  readonly itemKey: string;
  readonly isEditable: boolean;
  readonly onChanged: () => void;
  readonly children: ReactNode;
}) {
  const t = useTranslation();
  const [opened, setOpened] = useState<{
    readonly input: CandidateInput;
    readonly candidate: Candidate;
  } | null>(null);
  const [noting, setNoting] = useState<{
    readonly recordKey: string;
    readonly label: string;
    readonly note: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const entries = (view.calculatedReview?.items?.candidateInputs ?? []).flatMap((input) => {
    const field = view.inputs.find(({ key }) => key === input.fieldKey);
    if (field === undefined) return [];
    const display = field.collection ? resolveRecordDisplay(field.collection) : undefined;
    return input.candidates
      .filter(({ sourceRecordKeys }) => sourceRecordKeys.includes(itemKey))
      .map((candidate) => {
        const record = field.records.find(({ key }) => key === candidate.recordKey);
        const title = display?.title;
        const label =
          (record && title && formatRecordValue(title, record.values[title.id], record.files)) ||
          candidate.recordKey;
        return {
          input,
          candidate,
          label,
          isRemoved: candidate.removedFrom.includes(itemKey),
          note: candidate.notes[itemKey],
        };
      });
  });
  const setRemoved = (recordKey: string, isRemoved: boolean) => {
    setIsBusy(true);
    setError(null);
    api("workflows.setCandidateRemoved", {
      stepId: view.step.id,
      commandId: randomUUID(),
      recordKey,
      sourceRecordKey: itemKey,
      isRemoved,
    })
      .then(onChanged, (cause: unknown) => setError(describeFailure(cause)))
      .finally(() => setIsBusy(false));
  };
  const saveNote = (recordKey: string, note: string) => {
    setIsBusy(true);
    setError(null);
    api("workflows.setCandidateNote", {
      stepId: view.step.id,
      commandId: randomUUID(),
      recordKey,
      sourceRecordKey: itemKey,
      note: note.trim() || null,
    })
      .then(
        () => {
          setNoting(null);
          onChanged();
        },
        (cause: unknown) => setError(describeFailure(cause)),
      )
      .finally(() => setIsBusy(false));
  };
  const actionsOf = (recordKey: string) => {
    const entry = entries.find(({ candidate }) => candidate.recordKey === recordKey);
    if (entry === undefined) return null;
    const { input, candidate, label, isRemoved, note } = entry;
    return (
      <div className="flex items-center justify-end gap-1">
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={t("Details of {0}", label)}
          title={t("Details")}
          onClick={() => setOpened({ input, candidate })}
        >
          <EyeIcon />
        </Button>
        {isEditable || note !== undefined ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={t("Note on {0}", label)}
            title={note ?? t("Note on {0}", label)}
            onClick={() => {
              setError(null);
              setNoting({ recordKey, label, note: note ?? "" });
            }}
          >
            {/* A noted candidate's icon takes the primary colour, so people see it has a note. */}
            <NotebookPenIcon className={note === undefined ? undefined : "text-primary"} />
          </Button>
        ) : null}
        {isEditable ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            disabled={isBusy}
            aria-label={isRemoved ? t("Restore {0}", label) : t("Remove {0}", label)}
            title={isRemoved ? t("Restore") : t("Remove")}
            onClick={() => setRemoved(recordKey, !isRemoved)}
          >
            {isRemoved ? <Undo2Icon /> : <XIcon />}
          </Button>
        ) : null}
      </div>
    );
  };
  const removed = entries
    .filter(({ isRemoved }) => isRemoved)
    .map(({ candidate, label }) => ({ recordKey: candidate.recordKey, label }));
  const openedField = opened && view.inputs.find(({ key }) => key === opened.input.fieldKey);
  const openedRecord = openedField?.records.find(({ key }) => key === opened?.candidate.recordKey);
  return (
    <CandidatesContext.Provider value={entries.length === 0 ? null : { actionsOf, removed }}>
      {children}
      {error && noting === null && <ErrorText text={error} />}
      <Dialog
        open={noting !== null}
        onOpenChange={(isOpen) => !isOpen && !isBusy && setNoting(null)}
      >
        <DialogPopup aria-label={t("Note on {0}", noting?.label ?? "")}>
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              if (noting) saveNote(noting.recordKey, noting.note);
            }}
          >
            <DialogHeader>
              <DialogTitle className="me-8">{t("Note on {0}", noting?.label ?? "")}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <div className="flex flex-col gap-2">
                <Textarea
                  aria-label={t("Note on {0}", noting?.label ?? "")}
                  value={noting?.note ?? ""}
                  readOnly={!isEditable}
                  autoFocus
                  onChange={(event) => noting && setNoting({ ...noting, note: event.target.value })}
                />
                {error && <ErrorText text={error} />}
              </div>
            </DialogPanel>
            {isEditable ? (
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={isBusy}
                  onClick={() => setNoting(null)}
                >
                  {t("Cancel")}
                </Button>
                <Button type="submit" disabled={isBusy}>
                  {t("Save")}
                </Button>
              </DialogFooter>
            ) : null}
          </form>
        </DialogPopup>
      </Dialog>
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
                    <h4 className="font-medium">
                      {opened.candidate.proposal.score === undefined
                        ? t("Why it fits")
                        : t("Why it fits · Fit {0}%", opened.candidate.proposal.score)}
                    </h4>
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
    </CandidatesContext.Provider>
  );
}
