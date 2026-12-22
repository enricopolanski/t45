import { createFileRoute } from "@tanstack/react-router";

import { ChartAutomationPage } from "../components/settings/ChartAutomationPage";
import { requireAdmin } from "../http/auth";

export interface Search {
  readonly view?: "code";
  /** The assistant is open, in the navigation's place. */
  readonly chat?: true;
}

export const Route = createFileRoute("/settings_/automations/statecharts/$id")({
  beforeLoad: requireAdmin,
  validateSearch: (search: Record<string, unknown>): Search => ({
    ...(search.view === "code" && { view: "code" }),
    ...(search.chat === true && { chat: true }),
  }),
  component: ChartAutomationRoute,
});

function ChartAutomationRoute() {
  const { id } = Route.useParams();
  const { view = "drawing", chat = false } = Route.useSearch();
  const navigate = Route.useNavigate();
  const change = (view: "drawing" | "code", isChatOpen: boolean) =>
    void navigate({
      search: { ...(view === "code" && { view }), ...(isChatOpen && { chat: true }) },
      replace: true,
    });
  return (
    <ChartAutomationPage
      key={id}
      id={id}
      view={view}
      onChangeView={(view) => change(view, chat)}
      isChatOpen={chat}
      onChangeChatOpen={(isOpen) => change(view, isOpen)}
    />
  );
}
