import { createFileRoute } from "@tanstack/react-router";

import { AgentChatsPage } from "../components/chats/AgentChatsPage";
import { requireAdmin } from "../http/auth";

export const Route = createFileRoute("/chats/")({
  beforeLoad: requireAdmin,
  component: AgentChatsPage,
});
