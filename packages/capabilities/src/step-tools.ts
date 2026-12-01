import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { stepOperationTools } from "./programs/step-operations.ts";

serve(stepOperationTools(nodeEnvironment));
