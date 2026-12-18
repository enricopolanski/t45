import { makeOperations, type ToolEnvironment, type ToolProgram } from "../tool-host.ts";

export const stepScriptTools = (environment: ToolEnvironment): ToolProgram => {
  const { rpcTool } = makeOperations(environment);
  const step = { stepId: environment.variables.T45_STEP_ID! };
  return {
    name: "step-script-tools",
    tools: [
      rpcTool(
        "get_scripts",
        "workflows.getStepScripts",
        "Read the scripts behind the step: its calculation, which computes the step's results, and its file export, which writes the downloadable file such as the Excel workbook. Each comes with the agent holding it, what it is used for and its files by path.",
        step,
      ),
      rpcTool(
        "edit_script",
        "workflows.editStepScript",
        "Change one file of a step script: agentId and path from get_scripts, and edits, each replacing oldText, which must occur exactly once in the file, with newText, in order. Every step and ticket using the script gets the change and recalculates. Read the file first and change only what the member asked for.",
        step,
      ),
    ],
    failure: "The script tool failed.",
  };
};
