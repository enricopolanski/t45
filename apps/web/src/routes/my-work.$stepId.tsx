import { createFileRoute } from "@tanstack/react-router";

import { StepPage } from "../components/work/StepPage";

function StepRouteView() {
  const { stepId } = Route.useParams();
  const { chat } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <StepPage
      key={stepId}
      stepId={stepId}
      chat={{
        isOpen: chat === true,
        onOpenChange: (isOpen) => void navigate({ search: isOpen ? { chat: true } : {} }),
      }}
    />
  );
}

// `chat` shows the chat with the step's assistant beside the step, in place of the app's rails.
export const Route = createFileRoute("/my-work/$stepId")({
  validateSearch: (search: Record<string, unknown>): { chat?: true } =>
    search.chat === true ? { chat: true } : {},
  component: StepRouteView,
});
