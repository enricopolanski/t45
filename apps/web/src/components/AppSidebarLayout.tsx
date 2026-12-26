import { useTranslation } from "~/i18n/locale";
import type { ReactNode } from "react";
import { useLocation, useSearch } from "@tanstack/react-router";

import { useOrganizationFavicon } from "../hooks/useOrganizationFavicon";
import { cn } from "../lib/utils";
import { useIsAdmin } from "../state/session";
import { AppNavSidebar } from "./sidebar/AppNav";
import { SettingsSidebarNav } from "./settings/SettingsSidebarNav";
import { SupportButton } from "./SupportButton";
import { SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { useTrackMainAppLocation } from "./sidebar/mainAppLocation";
import { Sidebar, SidebarProvider, SidebarTrigger, useSidebar } from "./ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

function SidebarControl() {
  const t = useTranslation();
  const { isMobile, openMobile } = useSidebar();

  if (!isMobile) return null;

  return (
    <div
      className={cn(
        "pointer-events-none fixed left-[var(--sidebar-toggle-left)] top-[var(--sidebar-toggle-top)] z-50 ml-px flex h-[var(--page-header-height)] items-center",
        openMobile && "invisible",
      )}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarTrigger className="pointer-events-auto" aria-label={t("Toggle main sidebar")} />
          }
        />
        <TooltipPopup side="bottom">{t("Toggle main sidebar")}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

export function AppSidebarLayout({ children }: { children: ReactNode }) {
  const t = useTranslation();
  const pathname = useLocation({ select: (location) => location.pathname });
  const isAdmin = useIsAdmin();
  // The chat beside a step or a statechart takes the rails' place.
  const isChatBeside = useSearch({ strict: false, select: (search) => search.chat === true });
  useTrackMainAppLocation();
  useOrganizationFavicon();
  const showSettingsSidebar =
    /^\/settings(\/|$)/u.test(pathname) &&
    (isAdmin || !/^\/settings\/(projects|workflows|agents|collections)(\/|$)/u.test(pathname));

  return (
    <SidebarProvider>
      {isChatBeside ? null : (
        <Sidebar role="navigation" aria-label={showSettingsSidebar ? t("Settings") : t("Main")}>
          {showSettingsSidebar ? (
            <>
              <SidebarChromeHeader />
              <SettingsSidebarNav />
            </>
          ) : (
            <AppNavSidebar />
          )}
        </Sidebar>
      )}
      {children}
      <SidebarControl />
      {isChatBeside ? null : <SupportButton />}
    </SidebarProvider>
  );
}
