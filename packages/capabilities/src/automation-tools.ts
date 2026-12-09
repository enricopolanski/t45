import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { automationRunningTools } from "./programs/automation-running.ts";

serve(automationRunningTools(nodeEnvironment));
