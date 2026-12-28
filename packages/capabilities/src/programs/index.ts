import type { ToolEnvironment, ToolProgram } from "../tool-host.ts";
import { automationRunningTools } from "./automation-running.ts";
import { benchmarkingTools } from "./benchmarking.ts";
import { collectionTools } from "./collections.ts";
import { playwrightCliTools } from "./playwright-cli.ts";
import { progressReportingTools, runReportingTools } from "./reporting.ts";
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
  "step-tools": stepOperationTools,
  "collection-tools": collectionTools,
  "benchmark-tools": benchmarkingTools,
  "automation-tools": automationRunningTools,
  "playwright-cli-tools": playwrightCliTools,
};
