import { serve } from "@t45/capabilities/mcp-stdio";

import { fileTools } from "./files.ts";
import { operationTools } from "./operations.ts";

serve({
  name: "t45",
  instructions: `Works with a T45 server, often the live one, as the person whose access token it has: every operation of the web app is a tool, and every change is real and seen by others at once.

- Look things up before changing them, and confirm with the user before deleting, archiving, deactivating people, changing roles, or starting agents and automations they didn't ask for.
- Operations that replace a whole value, such as agents_update, automations_update and collections_update, need every field: read the current value and send it back with your change. A \`revision\` comes from the latest read.
- Find work with workflows_listProjects, workflows_listTickets and workflows_getStep; records with collections_list and collections_searchRecords; chats with chats_watchList and chats_watch.
- automations_list answers with every run of every automation, which can be megabytes: automations_listForSteps has just their names and prompts.
- A statechart automation's code is its \`files\`. implementation.ts exports \`machine = chart.implement({ reducers, programs })\`, and each programs/<Name>.ts exports \`program = <Name>.implement({ capabilities, run })\`. They import \`chart\` and the classes of the states and programs from chart.ts, which T45 makes from the drawing. Save them with chartAutomations_save, then chartAutomations_check answers with what is wrong, by file and line. T45 can't run these automations yet.
- chats_send with a new UUID as \`chatId\` and an \`agentId\` from chats_listTargets starts a chat; give each message a new UUID as \`inputId\`. The agent answers in the background: read its answer with chats_watch.
- A few operations, such as chats_report and automations_runForAgent, only work for T45's own running agents.`,
  tools: [...operationTools(), ...fileTools],
  failure: "T45 couldn't be reached, or the call failed.",
});
