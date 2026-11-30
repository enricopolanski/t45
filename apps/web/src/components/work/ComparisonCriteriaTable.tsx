import type { Proposal } from "@t45/contracts/models/Workflow";
import type { StepView } from "@t45/contracts/resources/Workflows";
import { CheckIcon, CircleHelpIcon, EqualApproximatelyIcon, MinusIcon, XIcon } from "lucide-react";
import { Fragment, useState } from "react";
import { useTranslation } from "~/i18n/locale";
import { ExternalUrl } from "../ExternalUrl";

type Assessment = NonNullable<Proposal["comparison"]>["assessments"][number];
type Source = NonNullable<StepView["comparisonSources"]>[string]["records"][number];

/** Ignore display precision for a plain number with the same unit. */
function sameDisplayedValue(left: string, right: string) {
  if (left.trim() === right.trim()) return true;
  const measure = /^([+−-]?\d+(?:[.,]\d+)?)\s*(\S+)$/u;
  const a = measure.exec(left.trim());
  const b = measure.exec(right.trim());
  const number = (text: string) => Number(text.replace(",", ".").replace("−", "-"));
  return a !== null && b !== null && a[2] === b[2] && number(a[1]!) === number(b[1]!);
}

const states = {
  different: {
    label: "Different",
    Icon: XIcon,
    color: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200",
    order: 0,
  },
  less_similar: {
    label: "Less similar",
    Icon: MinusIcon,
    color: "bg-orange-200 text-orange-950 dark:bg-orange-900 dark:text-orange-100",
    order: 1,
  },
  missing: {
    label: "Missing evidence",
    Icon: CircleHelpIcon,
    color: "bg-muted text-muted-foreground",
    order: 2,
  },
  unassessed: {
    label: "Not assessed",
    Icon: CircleHelpIcon,
    color: "bg-muted text-muted-foreground",
    order: 2,
  },
  recheck: {
    label: "Needs reassessment",
    Icon: CircleHelpIcon,
    color: "bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
    order: 1,
  },
  very_similar: {
    label: "Very similar",
    Icon: EqualApproximatelyIcon,
    color: "bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
    order: 3,
  },
  equal: {
    label: "Equal",
    Icon: CheckIcon,
    color: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
    order: 4,
  },
} as const;

type CriterionRow = ReturnType<typeof rankCriteria>[number];

/** Each characteristic of the source with its assessment, differences first. */
export const rankCriteria = (
  source: Source,
  assessments: ReadonlyArray<Assessment>,
  currentValues: ReadonlyMap<string, string>,
) =>
  source.criteria
    .map((criterion) => {
      const assessment = assessments.find((row) => row.criterionId === criterion.id);
      const currentValue = currentValues.get(criterion.id);
      const status = !assessment
        ? "unassessed"
        : currentValue === "" && assessment.status !== "missing"
          ? "recheck"
          : assessment.status;
      const state = states[status];
      const rank = status === "equal" ? 10 : state.order + (assessment?.isImportant ? 0 : 5);
      return { criterion, assessment, currentValue, state, status, rank };
    })
    .sort((a, b) => a.rank - b.rank);

/** The label of an assessment's verdict, as a reviewer reads it. */
export const criterionStateLabel = (status: Assessment["status"]) => states[status].label;

/**
 * The characteristics as rows of the comparison table: what the source has, what the proposed
 * record has, and whether they match, its evidence a click away.
 */
export function CriteriaRows({ rows }: { readonly rows: ReadonlyArray<CriterionRow> }) {
  const t = useTranslation();
  const [expanded, setExpanded] = useState<string | null>(null);
  return (
    <tbody>
      {rows.map(({ criterion, assessment, currentValue, state, status }) => {
        const Icon = state.Icon;
        const isEqual = status === "equal";
        const icon = (
          <span
            className={`inline-flex size-6 items-center justify-center rounded-full ${state.color}`}
          >
            <Icon aria-hidden="true" className="size-3.5" />
            <span className="sr-only">{t(state.label)}</span>
          </span>
        );
        return (
          <Fragment key={criterion.id}>
            <tr className={`border-t align-top ${isEqual ? "" : "bg-warning/6"}`}>
              <th scope="row" className="p-3 text-left font-medium wrap-anywhere">
                {criterion.name}
              </th>
              <td className="p-3 wrap-anywhere">{criterion.value}</td>
              <td className="p-3 wrap-anywhere">
                {(currentValue ?? assessment?.value) || (
                  <span className="text-muted-foreground">{t("Not provided")}</span>
                )}
                {currentValue !== undefined &&
                  assessment?.value &&
                  !sameDisplayedValue(assessment.value, currentValue) && (
                    <div className="mt-1 text-xs text-muted-foreground">
                      {t("Saved assessment value: {0}", assessment.value)}
                    </div>
                  )}
              </td>
              <td className="p-3 text-right">
                {assessment ? (
                  <button
                    type="button"
                    aria-label={t("Evidence for {0}", criterion.name)}
                    aria-expanded={expanded === criterion.id}
                    className="cursor-pointer rounded-full"
                    onClick={() => setExpanded(expanded === criterion.id ? null : criterion.id)}
                  >
                    {icon}
                  </button>
                ) : (
                  icon
                )}
              </td>
            </tr>
            {expanded === criterion.id && assessment && (
              <tr>
                <td colSpan={4} className="bg-muted/30 px-3 py-2 text-sm">
                  <strong>{t(state.label)}</strong> · {assessment.evidence}
                  {assessment.sourceUrl && (
                    <div className="mt-1">
                      <ExternalUrl href={assessment.sourceUrl}>{t("Source")}</ExternalUrl>
                    </div>
                  )}
                </td>
              </tr>
            )}
          </Fragment>
        );
      })}
    </tbody>
  );
}
