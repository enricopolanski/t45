import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { playwrightCliTools } from "./programs/playwright-cli.ts";

serve(playwrightCliTools(nodeEnvironment));
