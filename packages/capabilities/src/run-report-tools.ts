import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { runReportingTools } from "./programs/reporting.ts";

serve(runReportingTools(nodeEnvironment));
