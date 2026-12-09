import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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

const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** The value JSON text holds, or the input itself when it isn't JSON text. */
const parsedJson = (value: unknown) =>
  typeof value === "string" ? Option.getOrElse(decodeJsonText(value), () => value) : value;

export const runReportingTools = (environment: ToolEnvironment): ToolProgram => {
  const { rpcTool } = makeOperations(environment);
  const returnResult = rpcTool(
    "return_result",
    "chats.returnRunResult",
    "Return your run's result, only when your input asks for one, once your work is done: a JSON value matching the JSON Schema your input gave, passed as the value itself, not as text. A result that doesn't match is refused with what to fix.",
  );
  const write = rpcTool(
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
      {
        ...returnResult,
        // Models often send the result as JSON text; the schema checks the value it holds.
        call: (input) => returnResult.call({ ...input, result: parsedJson(input["result"]) }),
      },
    ],
    failure: "Could not write the report.",
  };
};
