import { createFileRoute } from "@tanstack/react-router";

import { ChartAutomationPage } from "../components/settings/ChartAutomationPage";
import { readChartAutomationSearch } from "../components/settings/programPlaces";
import { requireAdmin } from "../http/auth";

export const Route = createFileRoute("/settings_/automations/statecharts/$id")({
  beforeLoad: requireAdmin,
  validateSearch: readChartAutomationSearch,
  component: ChartAutomationRoute,
});

function ChartAutomationRoute() {
  const { id } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <ChartAutomationPage
      key={id}
      id={id}
      search={search}
      onChangeSearch={(search, { isNewPage } = { isNewPage: false }) =>
        void navigate({ search, replace: !isNewPage })
      }
    />
  );
}
