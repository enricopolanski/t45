import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";

export const statechartDrawing = Capability.make({
  id: "statechart-drawing",
  name: "Statechart drawing",
  description:
    "Changes the drawing of the statechart automation a chat is held on, defines the data types it uses, and reads the other statecharts, the agents, automations and workflows. Only while an admin chats with the agent.",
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
- \`transitions\` lead on: \`from\` a state, \`on\` a trigger, through \`branches\` to the next state. A state has at most one transition for each trigger. The trigger is a message, \`{"type":"message","message":"APPROVE"}\`; a message sent by itself after a time, with \`"after":"2 days"\` as well; or how a program stopped, \`{"type":"stop","program":"SendInvoice","stop":"Failed"}\`, where \`stop\` is \`Ended\` (it finished without an answer), \`Failed\`, \`Cancelled\`, \`Lost\`, or \`Stopped\` for every way that has no transition of its own. A state that runs a program needs a transition for each way it can stop, so usually one on \`Stopped\`. As long as nobody has said what happens when it fails, lead that back to the state itself without \`starts\`.
- A branch back to the state it left, without \`starts\`, goes on waiting there: its program and its time keep running. So a reminder is a step of its own, with a program that sends it and then leads back, which starts the waiting time anew.
- When where it leads depends on a question, the transition has one branch per answer, each with \`path\`, the questions on the way with the answer taken: \`[{"question":"is it over 1000 euros?","answer":"yes"}]\`. All branches of a transition ask the same first question. Without a question there is one branch and no \`path\`.
- States and programs are named in PascalCase, such as WaitingForApproval and SendInvoice, and messages in UPPER_SNAKE_CASE, such as APPROVE. People read them as words: "waiting for approval". A name is used once.
- Data is drawn as fields, \`{"name":"dueDate","type":"string"}\`, named in camelCase. When that loses letters, such as "Fälligkeit" or "Größe", add what people call it as \`"label"\`. A message's \`payload\` is what it comes with, so what a program produces is the payload of the messages it answers with. A program's \`input\` is what it gets to work with, and a state's \`fields\` are what was passed to it. A type is \`"string"\`, which people read as text, \`"number"\`, \`"boolean"\`, \`"date"\` for a day, \`"file"\`, \`"url"\` for a web address, one of several texts \`{"type":"choice","options":["new","paid"]}\`, a record of a collection \`{"type":"link","collectionId":"…"}\` with an id from list_collections, a list \`{"type":"list","of":"string"}\`, or a group of fields that belong together \`{"type":"group","fields":[…]}\`, such as a supplier with a name and an address. Lists can hold groups. A link holds the record's primary key and ties the process to that collection: draw one only when the member named the collection or agreed to it, never because its title fits what they said. When a program may also find one that T45 doesn't have yet, and list_collections names the collection's data type, add \`"orNew":{"type":"group","dataType":"Supplier","fields":[]}\` to the link: then it is a record or a new one. Look with list_data_types first: when the member says that one is what they mean, use it as \`{"type":"group","dataType":"Supplier","fields":[]}\`, and its fields fill in by themselves. Otherwise define one with define_data_type, and give it a group's fields instead of drawing the same group again and again. It can start without fields, as long as nobody has said what it is made of: \`missing\` then names it. Tell people "text", "number", "yes or no", "date", "file", "web address", "choice", "record of" a collection by its title, "list" and "group", not the names in the drawing.
- Data never moves on by itself. Each branch names in \`passes\` what it hands to the state it leads to, from the message's payload or from what the state it leaves has: \`"passes":["supplier","articles"]\`. What has to be there for the process to be in a state goes in the state's \`needs\`, as fields, whether or not anything passes it yet: \`"needs":[{"name":"price","type":"number"}]\`. The \`missing\` that get_drawing and edit_drawing answer with says which branches don't pass what is needed, and which data types have no fields yet: that isn't a mistake, but what to draw next, going backwards. The first state can't need anything, because nothing passes it data. A state has what it needs and what is passed to it, so leave its \`fields\` as \`[]\`: they fill in by themselves. Every branch into a state has to pass all that the state has, so when one can't, such as when a program failed, lead it to a state of its own. A branch back to the state it left keeps what is there, and only passes what the message brings anew. Leave \`values\` as \`{}\` unless what is there says otherwise.
- A program's \`input\` names fields, with the same types, of each state it runs in. A question can only be decided by data that the message comes with or the state it leaves has: draw that data too. Draw only data that the process uses, which includes what a person has to see to decide.
- \`rename\` doesn't reach fields: to rename one, send every message, transition and program that names it, all in one call.
- A message sent after a time comes with nothing. The first step starts with blanks, and a state that starts together with others in a parallel one can't keep any.`,
});
