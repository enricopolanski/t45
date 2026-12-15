import { createFileRoute } from "@tanstack/react-router";

import { ProgramsSettings } from "../components/settings/ProgramsSettings";

export const Route = createFileRoute("/settings/automations/programs")({
  validateSearch: ({ programId, executionId, view }: Record<string, unknown>) => ({
    ...(typeof programId === "string" && programId !== "" ? { programId } : {}),
    ...(typeof executionId === "string" && executionId !== "" ? { executionId } : {}),
    ...(view === "edit" ? { view: "edit" as const } : {}),
  }),
  component: ProgramsRoute,
});

function ProgramsRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return <ProgramsSettings {...search} onSelect={(next) => void navigate({ search: next })} />;
}
