import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { collectionTools } from "./programs/collections.ts";

serve(collectionTools(nodeEnvironment));
