import { nodeEnvironment, serve } from "./mcp-stdio.ts";
import { benchmarkingTools } from "./programs/benchmarking.ts";

serve(benchmarkingTools(nodeEnvironment));
