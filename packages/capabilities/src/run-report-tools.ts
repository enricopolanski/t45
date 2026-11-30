import { rpcTool, serve } from "./mcp-stdio.ts";

const write = rpcTool(
  "write_report",
  "chats.writeRunReport",
  "Write your run's report, once, after your work is done: a Markdown recap of what you did and found, in English, German and Italian, which people read in their language in place of your run's progress.",
);

serve({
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
});
