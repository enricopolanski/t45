import { createFileRoute } from "@tanstack/react-router";
import { StringId } from "@t45/contracts/models/primitives";
import * as Schema from "effect/Schema";

import { ProgramsSettings } from "../components/settings/ProgramsSettings";

const isExecutionId = Schema.is(StringId);

export const Route = createFileRoute("/settings/automations/programs")({
  validateSearch: ({ programId, executionId }: Record<string, unknown>) => ({
    ...(typeof programId === "string" && programId.trim() ? { programId } : {}),
    ...(isExecutionId(executionId) ? { executionId } : {}),
  }),
  component: ProgramsRoute,
});

function ProgramsRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return <ProgramsSettings {...search} onSelect={(next) => void navigate({ search: next })} />;
}
