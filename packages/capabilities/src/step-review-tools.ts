import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { stepReviewTools } from "./programs/step-review.ts";

serve(stepReviewTools(nodeEnvironment));
