import { useTranslation } from "~/i18n/locale";
import { createFileRoute } from "@tanstack/react-router";

import { AgentEditorPage } from "../components/agents/AgentEditor";
import { readTrail } from "../components/settings/programPlaces";
import { ProgramUses, WayBack } from "../components/settings/ProgramTrail";
import { WorkFrame } from "../components/work/WorkFrame";
import { useIsAdmin } from "../state/session";

function EditAgentView() {
  const t = useTranslation();
  const { agentId } = Route.useParams();
  const { from } = Route.useSearch();
  // Only admins see statecharts.
  const isAdmin = useIsAdmin();
  return (
    <WorkFrame
      key={agentId}
      title={t("Edit agent")}
      parent={isAdmin && from ? <WayBack from={from} /> : undefined}
    >
      {isAdmin && (
        <div className="flex justify-end empty:hidden">
          <ProgramUses type="agent" id={agentId} from={from} />
        </div>
      )}
      <AgentEditorPage agentId={agentId} />
    </WorkFrame>
  );
}

export const Route = createFileRoute("/settings_/agents/$agentId")({
  validateSearch: readTrail,
  component: EditAgentView,
});
