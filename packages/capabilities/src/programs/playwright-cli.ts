import { makeOperations, type ToolEnvironment, type ToolProgram } from "../tool-host.ts";

export const playwrightCliTools = (environment: ToolEnvironment): ToolProgram => {
  const { readOperation } = makeOperations(environment);
  return {
    name: "playwright-cli-tools",
    tools: [
      {
        name: "cli",
        description:
          "Runs one command of Playwright CLI in the browser and answers with what it prints and the page as it is then.",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", description: 'Such as `click e15` or `fill e5 "a text"`.' },
          },
          required: ["command"],
        },
        call: async ({ command }) =>
          (await readOperation("chartRuns.runBrowserCommand", { command })) as string,
      },
    ],
    failure: "The browser didn't answer.",
  };
};
