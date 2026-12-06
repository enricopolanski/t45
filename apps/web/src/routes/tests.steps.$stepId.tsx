import { createFileRoute } from "@tanstack/react-router";

import { StepTestPage } from "../tests/steps/StepTestPage";

function StepTestView() {
  const { stepId } = Route.useParams();
  return <StepTestPage stepId={stepId} />;
}

export const Route = createFileRoute("/tests/steps/$stepId")({
  component: StepTestView,
});
