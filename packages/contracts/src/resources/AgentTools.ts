import * as Schema from "effect/Schema";

import { Workflow, WorkflowVersion } from "../models/Workflow.ts";

/**
 * The workflow draft tool's identity in OpenCode messages. The chat shows its result for the member to save.
 */
export const WORKFLOW_DRAFT_TOOL_NAME = "workflows_draft";

/** The supplied reporting capability is included in every execution of an agent without a summarizer. */
export const REPORTING_CAPABILITY_ID = "progress-reporting";
/** The supplied capability that writes a run's report is included in every execution. */
export const RUN_REPORTING_CAPABILITY_ID = "run-reporting";

/** The capability whose tools read and write collections' records. */
export const COLLECTIONS_CAPABILITY_ID = "collections";
/** Saves the articles another run read; its tools read and save collection records too. */
export const EXTRACTION_SAVING_CAPABILITY_ID = "extraction-saving";
/** Reads the documents and saves their articles in one run, with the same tools. */
export const DOCUMENT_EXTRACTION_CAPABILITY_ID = "document-extraction";
/** Lets an automation finish the workflow step it is running on. */
export const STEP_COMPLETION_CAPABILITY_ID = "step-completion";

/** Has an agent work in a browser: in a statechart's step, on the page that the run has open. */
export const PLAYWRIGHT_CLI_CAPABILITY_ID = "playwright-cli";

export const WorkflowDraft = Schema.Struct({
  name: Workflow.fields.name,
  steps: WorkflowVersion.fields.steps,
});
export type WorkflowDraft = typeof WorkflowDraft.Type;
