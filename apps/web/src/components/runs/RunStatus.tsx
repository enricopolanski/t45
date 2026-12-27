import type { ChartRunStatus } from "@t45/contracts/models/ChartRun";

import { useTranslation } from "~/i18n/locale";

import { RUN_STATUSES } from "../work/runStatuses";

export function RunStatus({ status }: { readonly status: ChartRunStatus }) {
  const t = useTranslation();
  const { label, Icon, tone } = RUN_STATUSES[status];
  return (
    <span className="flex items-center gap-1.5">
      <Icon aria-hidden className={`size-4 shrink-0 ${tone}`} />
      {t(label)}
    </span>
  );
}
