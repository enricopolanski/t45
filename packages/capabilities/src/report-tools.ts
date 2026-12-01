import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { progressReportingTools } from "./programs/reporting.ts";

serve(progressReportingTools(nodeEnvironment));
