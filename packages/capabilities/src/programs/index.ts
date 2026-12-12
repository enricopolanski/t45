import type { ToolEnvironment, ToolProgram } from "../tool-host.ts";
import { automationRunningTools } from "./automation-running.ts";
import { benchmarkingTools } from "./benchmarking.ts";
import { collectionTools } from "./collections.ts";
import { progressReportingTools, runReportingTools } from "./reporting.ts";
import { stepReviewTools } from "./step-review.ts";
import { stepCompletionTools } from "./step-completion.ts";
import { stepOperationTools } from "./step-operations.ts";

/**
 * The tool programs a host can run without a sandbox, by the name of the program a capability's
 * MCP server starts (`/opt/t45/<name>.mjs`).
 */
export const programs: Readonly<Record<string, (environment: ToolEnvironment) => ToolProgram>> = {
  "report-tools": progressReportingTools,
  "run-report-tools": runReportingTools,
  "step-completion-tools": stepCompletionTools,
  "step-review-tools": stepReviewTools,
  "step-tools": stepOperationTools,
  "collection-tools": collectionTools,
  "benchmark-tools": benchmarkingTools,
  "automation-tools": automationRunningTools,
};
