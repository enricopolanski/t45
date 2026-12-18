import type { Proposal } from "@t45/contracts/models/Workflow";
import type { StepView } from "@t45/contracts/resources/Workflows";
import { CheckIcon, CircleHelpIcon, EqualApproximatelyIcon, MinusIcon, XIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { useTranslation } from "~/i18n/locale";
import { ExternalUrl } from "../ExternalUrl";

type Comparison = NonNullable<Proposal["comparison"]>;
type Assessment = Comparison["assessments"][number];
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
  comparison: Pick<Comparison, "assessments" | "sourceUrl"> | undefined,
  currentValues: ReadonlyMap<string, string>,
) =>
  source.criteria
    .map((criterion) => {
      const found = comparison?.assessments.find((row) => row.criterionId === criterion.id);
      const assessment = found && { ...found, sourceUrl: found.sourceUrl ?? comparison?.sourceUrl };
      const currentValue = currentValues.get(criterion.id);
      const status: keyof typeof states = !assessment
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

export function ComparisonTable({
  label,
  property,
  left,
  right,
  children,
}: {
  readonly label: string;
  readonly property: string;
  readonly left: string;
  readonly right: string;
  readonly children: ReactNode;
}) {
  const t = useTranslation();
  return (
    <div className="overflow-x-auto rounded-xl border">
      <table
        aria-label={label}
        className="w-full min-w-[36rem] table-fixed border-collapse text-sm"
      >
        <thead className="bg-muted/60 text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="w-1/5 p-3 text-start font-medium">
              {property}
            </th>
            <th scope="col" className="p-3 text-start font-medium">
              {left}
            </th>
            <th scope="col" className="p-3 text-start font-medium">
              {right}
            </th>
            <th scope="col" className="w-14 p-3">
              <span className="sr-only">{t("Comparison")}</span>
            </th>
          </tr>
        </thead>
        {children}
      </table>
    </div>
  );
}

export function ComparisonStatus({ status }: { readonly status: keyof typeof states }) {
  const t = useTranslation();
  const { Icon, label, color } = states[status];
  return (
    <span className={`inline-flex size-6 items-center justify-center rounded-full ${color}`}>
      <Icon aria-hidden="true" className="size-3.5" />
      <span className="sr-only">{t(label)}</span>
    </span>
  );
}

export function ComparisonRow({
  label,
  left,
  right,
  status,
  isDifferent,
}: {
  readonly label: ReactNode;
  readonly left: ReactNode;
  readonly right: ReactNode;
  readonly status: ReactNode;
  readonly isDifferent: boolean;
}) {
  return (
    <tr className={`border-t align-top ${isDifferent ? "bg-warning/6" : ""}`}>
      <th scope="row" className="p-3 text-start font-medium wrap-anywhere">
        {label}
      </th>
      <td className="p-3 wrap-anywhere whitespace-pre-wrap">{left}</td>
      <td className="p-3 wrap-anywhere whitespace-pre-wrap">{right}</td>
      <td className="p-3 text-end">{status}</td>
    </tr>
  );
}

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
        const icon = <ComparisonStatus status={status} />;
        return (
          <Fragment key={criterion.id}>
            <ComparisonRow
              label={criterion.name}
              left={criterion.value}
              isDifferent={status !== "equal"}
              right={
                <>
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
                </>
              }
              status={
                assessment ? (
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
                )
              }
            />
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
