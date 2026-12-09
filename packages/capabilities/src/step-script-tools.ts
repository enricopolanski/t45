import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { stepScriptTools } from "./programs/step-scripts.ts";

serve(stepScriptTools(nodeEnvironment));
