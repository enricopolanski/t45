import { createFileRoute } from "@tanstack/react-router";
import { AutomationsSettings } from "../components/settings/AutomationsSettings";

export const Route = createFileRoute("/settings/automations/runs")({
  validateSearch: (search: Record<string, unknown>) =>
    typeof search.automationId === "string" && search.automationId.trim() !== ""
      ? { automationId: search.automationId }
      : {},
  component: AutomationRunsRoute,
});

function AutomationRunsRoute() {
  const { automationId } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <AutomationsSettings
      selectedId={automationId ?? null}
      onSelect={(id) => void navigate({ search: id === null ? {} : { automationId: id } })}
    />
  );
}
