import { ChartAutomationId } from "@t45/contracts/models/ChartAutomation";
import { toTitle } from "@t45/dynamic-renderer/words";
import { Link } from "@tanstack/react-router";
import { ArrowLeftIcon, ChevronDownIcon } from "lucide-react";

import { useTranslation } from "~/i18n/locale";

import { programUses, watchChartAutomation } from "../../state/agents";
import { useApiQuery } from "../../state/rpc";
import { PageBreadcrumbLink, PageBreadcrumbText } from "../PageBreadcrumb";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import type { ChartAutomationSearch, Place } from "./programPlaces";

/** Goes back to the step whose program people opened, wherever else that program is used. */
export function WayBack({
  from,
  isChatOpen = false,
}: {
  readonly from: ReadonlyArray<Place>;
  readonly isChatOpen?: boolean;
}) {
  const t = useTranslation();
  const { chart, step } = from.at(-1)!;
  const before = from.slice(0, -1);
  const { data } = useApiQuery(watchChartAutomation({ id: ChartAutomationId.make(chart) }));
  const state = data?.blueprint.states.find(({ id }) => id === step);
  return (
    <PageBreadcrumbLink
      to="/settings/automations/statecharts/$id"
      params={{ id: chart }}
      search={{
        ...(before.length > 0 && { from: before }),
        ...(isChatOpen && { chat: true }),
        at: step,
      }}
    >
      <span className="flex items-center gap-1.5">
        <ArrowLeftIcon aria-hidden className="size-4 shrink-0" />
        <PageBreadcrumbText>
          {data?.title ?? t("Back")}
          {state && ` · ${toTitle(state.name)}`}
        </PageBreadcrumbText>
      </span>
    </PageBreadcrumbLink>
  );
}

/** Every step, in any statechart, whose work this statechart or agent does. */
export function ProgramUses({
  type,
  id,
  from,
}: {
  readonly type: "statechart" | "agent";
  readonly id: string;
  readonly from: ReadonlyArray<Place> | undefined;
}) {
  const t = useTranslation();
  const { data: uses } = useApiQuery(programUses({ type, id }));
  if (uses === null || uses.length === 0) return null;
  const last = from?.at(-1);
  return (
    <Menu>
      <MenuTrigger render={<Button size="sm" variant="ghost" />}>
        {uses.length === 1 ? t("Used in 1 place") : t("Used in {0} places", uses.length)}
        <ChevronDownIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end">
        {uses.map(({ id, title, step }) => {
          const search: ChartAutomationSearch = { at: step.id };
          const isLast = last?.chart === id && last.step === step.id;
          return (
            <MenuItem
              key={`${id} ${step.id}`}
              render={
                <Link to="/settings/automations/statecharts/$id" params={{ id }} search={search} />
              }
            >
              <span className="grid">
                <span>{title}</span>
                <span className="text-xs text-muted-foreground">
                  {toTitle(step.name)}
                  {isLast && ` · ${t("you came from here")}`}
                </span>
              </span>
            </MenuItem>
          );
        })}
      </MenuPopup>
    </Menu>
  );
}
