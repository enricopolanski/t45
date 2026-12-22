import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";

export const statechartDrawing = Capability.make({
  id: "statechart-drawing",
  name: "Statechart drawing",
  description:
    "Changes the drawing of the statechart automation a chat is held on, and reads the other statecharts, the agents, automations and workflows. Only while an admin chats with the agent.",
  requiredContext: ["chartAutomationId"],
  mcpServers: {
    statechart: {
      type: "local",
      command: ["node", `${CAPABILITIES_DIR}/statechart-tools.mjs`],
      codemode: false,
      environment: {
        T45_SERVER_URL: "{{serverUrl}}",
        T45_TOOL_TOKEN: "{{token}}",
        T45_TOOL_INSTANCE: "{{instanceId}}",
        T45_CHART_AUTOMATION_ID: "{{chartAutomationId}}",
      },
    },
  },
  note: `A drawing is a statechart, as data:

- \`name\` is the process's name and \`rootName\` the same with "State" at the end: change them together.
- \`states\` are the steps. \`id\` never changes and is never shown; \`name\` is what people read. \`description\` says in words what the step is for. The process starts in \`initial\`, and a step that nothing leads on from is an end. A state with \`parent\` lies inside that state. A state holding others is never where the process itself is: its own \`initial\` says which of them it starts in, or \`isParallel\` has all of them active at once. Transitions leave from and lead to the steps inside; only a parallel state has transitions of its own, and \`all\` on one names the states inside that must all be active for it.
- \`messages\` are what can happen: something a person or another system does, or an answer of a program.
- \`programs\` are the work T45 does by itself. A program runs while the process is in a state, started by \`starts\` on every branch that leads into that state. The first step can't run one until something leads back into it, so begin with a step that waits for what sets the process off. \`emits\` lists the messages a program answers with; the state then needs a transition for each of them. \`accepts\` lists the messages passed on to it while it runs, usually none.
- \`transitions\` lead on: \`from\` a state, \`on\` a trigger, through \`branches\` to the next state. A state has at most one transition for each trigger. The trigger is a message, \`{"type":"message","message":"APPROVE"}\`; a message sent by itself after a time, with \`"after":"2 days"\` as well; or how a program stopped, \`{"type":"stop","program":"SendInvoice","stop":"Failed"}\`, where \`stop\` is \`Ended\` (it finished without an answer), \`Failed\`, \`Cancelled\`, \`Lost\`, or \`Stopped\` for every way that has no transition of its own. A state that runs a program needs a transition for each way it can stop, so usually one on \`Stopped\`.
- A branch back to the state it left, without \`starts\`, goes on waiting there: its program and its time keep running. So a reminder is a step of its own, with a program that sends it and then leads back, which starts the waiting time anew.
- When where it leads depends on a question, the transition has one branch per answer, each with \`path\`, the questions on the way with the answer taken: \`[{"question":"is it over 1000 euros?","answer":"yes"}]\`. All branches of a transition ask the same first question. Without a question there is one branch and no \`path\`.
- States and programs are named in PascalCase, such as WaitingForApproval and SendInvoice, and messages in UPPER_SNAKE_CASE, such as APPROVE. People read them as words: "waiting for approval". A name is used once.
- The drawing shows no data yet: keep \`fields\`, \`input\` and \`payload\` as \`[]\` and \`values\` as \`{}\` unless what is there says otherwise.`,
});
