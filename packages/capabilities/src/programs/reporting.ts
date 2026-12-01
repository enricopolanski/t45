import { makeOperations, type ToolEnvironment, type ToolProgram } from "../tool-host.ts";

export const progressReportingTools = (environment: ToolEnvironment): ToolProgram => ({
  name: "progress-reporting",
  tools: [
    makeOperations(environment).rpcTool(
      "report",
      "chats.report",
      "Report briefly what you are doing now. Each call updates the progress shown for your run.",
    ),
  ],
  failure: "Could not report progress.",
});

export const runReportingTools = (environment: ToolEnvironment): ToolProgram => {
  const write = makeOperations(environment).rpcTool(
    "write_report",
    "chats.writeRunReport",
    "Write your run's report, once, after your work is done: a Markdown recap of what you did and found, in English, German and Italian, which people read in their language in place of your run's progress.",
  );
  return {
    name: "run-reporting",
    tools: [
      {
        ...write,
        // Without a clear answer, models wrote the same report again and again.
        call: async (input) => {
          await write.call(input);
          return "Your report is saved. Don't write it again: end your run now.";
        },
      },
    ],
    failure: "Could not write the report.",
  };
};
