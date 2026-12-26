import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { statechartTools } from "./programs/statecharts.ts";

serve(statechartTools(nodeEnvironment));
