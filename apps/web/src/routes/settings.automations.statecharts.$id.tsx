import { createFileRoute } from "@tanstack/react-router";

import { ChartAutomationPage } from "../components/settings/ChartAutomationPage";

export const Route = createFileRoute("/settings/automations/statecharts/$id")({
  validateSearch: (search: Record<string, unknown>): { readonly view?: "code" } =>
    search.view === "code" ? { view: "code" } : {},
  component: ChartAutomationRoute,
});

function ChartAutomationRoute() {
  const { id } = Route.useParams();
  const { view = "drawing" } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <ChartAutomationPage
      key={id}
      id={id}
      view={view}
      onChangeView={(view) =>
        void navigate({ search: view === "code" ? { view } : {}, replace: true })
      }
    />
  );
}
