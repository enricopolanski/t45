import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { stepCompletionTools } from "./programs/step-completion.ts";

serve(stepCompletionTools(nodeEnvironment));
