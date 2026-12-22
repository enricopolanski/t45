import {
  type Blueprint,
  type BlueprintState,
  type BlueprintTransition,
  type Branch,
  type Field,
  type FieldType,
  findState,
  getChildren,
  inferValue,
  isFromProgram,
  type Payload,
  stops,
  type Trigger,
} from "./blueprint.ts";

const schemaSources = {
  string: "Schema.String",
  number: "Schema.Number",
  boolean: "Schema.Boolean",
  unknown: "Schema.Unknown",
} satisfies Record<FieldType, string>;

const WIDTH = 100;

const indent = (source: string, by = "  ") => source.replace(/^(?=.)/gm, by);

/** Items between brackets: on one line when they fit, else one per line. */
function wrap(open: string, items: readonly string[], close: string) {
  if (items.length === 0) return open + close;
  const pad = open.endsWith("{") ? " " : "";
  const line = `${open}${pad}${items.join(", ")}${pad}${close}`;
  if (line.length <= WIDTH - 10 && !line.includes("\n")) return line;
  return `${open}\n${indent(items.join(",\n"))},\n${close}`;
}

const list = (items: readonly string[]) => wrap("[", items, "]");
const object = (items: readonly string[]) => wrap("{", items, "}");

const listFields = (fields: readonly Field[]) =>
  fields.map(({ name, type }) => `${name}: ${schemaSources[type]}`);
const writeFields = (fields: readonly Field[]) => object(listFields(fields));

const writePayload = (payload: Payload) =>
  typeof payload === "string" ? schemaSources[payload] : writeFields(payload);

function writeClass(name: string, fields: readonly Field[], options?: string) {
  const source = `class ${name} extends Core.State<${name}>()(`;
  return options === undefined
    ? wrap(`${source}"${name}", {`, listFields(fields), "}) {}")
    : `${source}\n  "${name}",\n  ${writeFields(fields)},\n${indent(options)},\n) {}`;
}

/** The TypeScript a developer would write for this chart, with its programs left to implement. */
export function writeSource(blueprint: Blueprint): string {
  const { name: chartName, rootName, messages, programs, transitions } = blueprint;
  const nameOf = (id: string) => findState(blueprint, id).name;

  const writeChildren = (parent: string | null) =>
    list(getChildren(blueprint, parent).map(({ name }) => name));
  const listNested = (parent: string | null, initial: string) => [
    `states: ${writeChildren(parent)}`,
    `initial: ${nameOf(initial)}`,
  ];
  function writeState(state: BlueprintState): string[] {
    const { id, name, fields, description, initial, isParallel } = state;
    const options = [
      ...(description === undefined ? [] : [`description: ${JSON.stringify(description)}`]),
      ...(isParallel ? [`parallel: ${writeChildren(id)}`] : []),
      ...(initial === undefined ? [] : listNested(id, initial)),
    ];
    return [
      ...getChildren(blueprint, id).flatMap(writeState),
      writeClass(name, fields, options.length > 0 ? object(options) : undefined),
    ];
  }

  const writeGroup = (names: readonly string[]) =>
    wrap(
      "Core.MessageGroup.make(",
      names.map((name) => `messages.${name}`),
      ")",
    );
  const writeActor = (type: "Actor" | "Program", name: string, options: readonly string[]) =>
    wrap(`class ${name} extends Core.${type}<${name}>()("${name}", {`, options, "}) {}");

  const writeInvocation = (name: string) => {
    const { accepts = [] } = programs.find((program) => program.name === name) ?? {};
    if (accepts.length === 0) return name;
    return `Core.invoke(${name}, { forward: ${list(accepts.map((message) => `"${message}"`))} })`;
  };
  /** Why the reducer picks each target: the questions on the way with their answers, or a list of such ways. */
  const writeDescription = (branches: readonly Branch[]) => {
    const targets = [...new Set(branches.map(({ to }) => to))];
    const entries = targets.flatMap((target) => {
      const ways = branches.flatMap(({ to, path = [] }) =>
        to === target && path.length > 0
          ? [
              object(
                path.map(
                  ({ question, answer }) =>
                    `${JSON.stringify(question)}: ${JSON.stringify(answer)}`,
                ),
              ),
            ]
          : [],
      );
      if (ways.length === 0) return [];
      return [`${nameOf(target)}: ${ways.length === 1 ? ways[0]! : list(ways)}`];
    });
    return entries.length === 0 ? [] : [`description: ${object(entries)}`];
  };
  // Targets that start different programs need transitions of their own.
  const writeTransitions = ({ from, all, on, branches }: BlueprintTransition) =>
    [...Map.groupBy(branches, ({ starts }) => starts)].map(([starts, branches]) => {
      const targets = [...new Set(branches.map(({ to }) => nameOf(to)))];
      return wrap(
        "Core.transition({",
        [
          `from: ${all ? list(all.map(nameOf)) : nameOf(from)}`,
          ...(on.type === "stop"
            ? [`when: ${on.program}.${on.stop}`]
            : [
                `tag: "${on.message}"`,
                ...(on.after === undefined ? [] : [`after: "${on.after}"`]),
              ]),
          `to: ${targets.length === 1 ? targets[0]! : list(targets)}`,
          ...writeDescription(branches),
          ...(starts === undefined ? [] : [`triggers: ${writeInvocation(starts)}`]),
        ],
        "})",
      );
    });

  // The engine only takes implementations of programs that a transition starts.
  const started = new Set(
    transitions.flatMap(({ branches }) => branches.flatMap(({ starts }) => starts ?? [])),
  );
  const writeEntry = (name: string, isSame: (on: Trigger) => boolean) => {
    const cases = transitions.filter(({ on }) => isSame(on));
    return cases.length === 0 ? [] : [`${name}: ${writeReducer(blueprint, cases)}`];
  };
  const reducers = [
    ...messages.flatMap(({ name }) =>
      writeEntry(name, (on) => on.type === "message" && on.message === name),
    ),
    ...programs.flatMap(({ name }) => {
      const entries = stops.flatMap((stop) =>
        writeEntry(stop, (on) => on.type === "stop" && on.program === name && on.stop === stop),
      );
      return entries.length === 0 ? [] : [`${name}: ${object(entries)}`];
    }),
  ];

  const sections = [
    blueprint.states
      .filter(({ parent }) => parent === null)
      .flatMap(writeState)
      .join("\n"),
    writeClass(rootName, [], object(listNested(null, blueprint.initial))),
    // An object of their own, because a state or a program may have the same name.
    `const messages = {\n${indent(
      messages
        .map(({ name, payload }) =>
          payload.length === 0
            ? `${name}: Core.Message.make("${name}"),`
            : `${name}: Core.Message.make("${name}", { payload: ${writePayload(payload)} }),`,
        )
        .join("\n"),
    )}\n};`,
    ...programs.map(({ name, input, accepts, emits }) =>
      writeActor("Program", name, [
        ...(input.length > 0 ? [`input: Schema.Struct(${writeFields(input)})`] : []),
        ...(accepts.length > 0 ? [`incoming: ${writeGroup(accepts)}`] : []),
        ...(emits.length > 0 ? [`outgoing: ${writeGroup(emits)}`] : []),
      ]),
    ),
    writeActor("Actor", chartName, [
      `incoming: ${writeGroup(
        messages.map(({ name }) => name).filter((name) => !isFromProgram(blueprint, name)),
      )}`,
    ]),
    `const chart = ${chartName}.statechart({
  state: ${rootName},
  transitions: [
${indent(transitions.flatMap(writeTransitions).join(",\n"), "    ")},
  ],
});`,
    `export const machine = chart.implement({
${indent(
  [
    `reducers: {\n${indent(reducers.join(",\n"))},\n}`,
    ...(started.size > 0
      ? [
          `programs: {\n${indent(
            [...started]
              .map((name) => `${name}: () => Effect.die("${name} isn't implemented yet.")`)
              .join(",\n"),
          )},\n}`,
        ]
      : []),
  ].join(",\n"),
)},
});`,
  ].filter((section) => section !== "");

  const body = sections.join("\n\n");
  const imports = [
    `import * as Core from "@t45/execution-engine/core";`,
    ...(body.includes("Effect.") ? [`import * as Effect from "effect/Effect";`] : []),
    ...(body.includes("Schema.") ? [`import * as Schema from "effect/Schema";`] : []),
  ];
  return `${imports.join("\n")}\n\n${body}\n`;
}

/** One reducer serves every transition with its trigger, so it may need to tell the states apart. */
function writeReducer(blueprint: Blueprint, cases: readonly BlueprintTransition[]) {
  const results = cases.map((transition) => writeResult(blueprint, transition));
  const isShared = new Set(results.map(({ statement }) => statement)).size === 1;
  // With several states to come from, `state` is a list of them.
  const lines = [
    ...cases.flatMap(({ all }, index) =>
      all ? [`if ("length" in state) ${results[index]!.statement}`] : [],
    ),
    "switch (state._tag) {",
    ...cases.flatMap(({ from, all }, index) =>
      all ? [] : [`  case "${findState(blueprint, from).name}":\n    ${results[index]!.statement}`],
    ),
    "}",
  ];
  const body = isShared ? results[0]!.statement : lines.join("\n");
  const names = ["state", "payload"].filter((name) => new RegExp(`\\b${name}\\b`).test(body));
  const head = `(${names.length > 0 ? `{ ${names.join(", ")} }` : ""}) =>`;
  const value = isShared ? results[0]!.value : undefined;
  if (value === undefined) return `${head} {\n${indent(body)}\n}`;
  return value.includes("\n") ? `${head}\n${indent(value)}` : `${head} ${value}`;
}

/** The state a transition leads to, or, when it decides between states, a reminder to write the code that decides. */
function writeResult(
  blueprint: Blueprint,
  transition: BlueprintTransition,
): { readonly value?: string; readonly statement: string } {
  const targets = [...new Set(transition.branches.map(({ to }) => to))];
  if (targets.length > 1) {
    // The description says why in words; the code that decides is the developer's.
    const names = targets.map((to) => findState(blueprint, to).name).join(", ");
    return { statement: `throw new Error("Pick one of ${names}.");` };
  }
  const [{ to, values }] = transition.branches as [Branch];
  const { name, fields } = findState(blueprint, to);
  const entries = fields.map(
    (field) =>
      `${field.name}: ${values[field.name] ?? inferValue(blueprint, transition, to, field)}`,
  );
  const value = entries.length === 0 ? `new ${name}()` : `new ${name}(${object(entries)})`;
  return { value, statement: `return ${value};` };
}
