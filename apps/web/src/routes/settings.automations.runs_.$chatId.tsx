import { createFileRoute } from "@tanstack/react-router";

import { AutomationRunPage } from "../components/settings/AutomationsSettings";

function AutomationRunView() {
  const { chatId } = Route.useParams();
  return <AutomationRunPage key={chatId} chatId={chatId} />;
}

export const Route = createFileRoute("/settings/automations/runs_/$chatId")({
  component: AutomationRunView,
});
