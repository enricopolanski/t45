import {
  type Blueprint,
  type BlueprintState,
  type BlueprintTransition,
  type Branch,
  type Field,
  type FieldType,
  findState,
  getChildren,
  getProgramsOf,
  inferValue,
  type Payload,
  splitByProgram,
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

const lowerFirst = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);

/** The TypeScript a developer would write for this chart, with its programs left to implement. */
export function writeSource(blueprint: Blueprint): string {
  const { name: chartName, rootName, messages, programs, transitions } = blueprint;
  const nameOf = (id: string) => findState(blueprint, id).name;

  function writeNested(parent: string | null, initial: string) {
    const children = getChildren(blueprint, parent);
    const finals = children.filter(({ isFinal }) => parent !== null && isFinal);
    return object([
      `states: ${list(children.map(({ name }) => name))}`,
      `initial: ${nameOf(initial)}`,
      ...(finals.length > 0 ? [`onDone: ${list(finals.map(({ name }) => name))}`] : []),
    ]);
  }
  function writeState(state: BlueprintState): string[] {
    const nested = state.initial === undefined ? undefined : writeNested(state.id, state.initial);
    return [
      ...getChildren(blueprint, state.id).flatMap(writeState),
      writeClass(state.name, state.fields, nested),
    ];
  }

  const stateNames = new Set(blueprint.states.map(({ name }) => name));
  const outcomes = new Map(
    programs.flatMap((program) =>
      program.outcomes
        .filter(({ name }) => !stateNames.has(name))
        .map(({ name, fields }) => [name, fields]),
    ),
  );

  const writeGroup = (names: readonly string[]) =>
    wrap(
      "Core.MessageGroup.make(",
      names.map((name) => `messages.${name}`),
      ")",
    );
  const writeProgram = (name: string, options: readonly string[]) =>
    wrap(`class ${name} extends Core.Program<${name}>()("${name}", {`, options, "}) {}");

  const invocations = blueprint.states.flatMap((state) =>
    getProgramsOf(blueprint, state.id).map((program) => {
      const routes = transitions.filter(({ from }) => from === state.id);
      const onDone = routes.flatMap(({ on, branches }) =>
        on.type === "outcome" && on.program === program.name && branches[0]
          ? [[on.outcome, nameOf(branches[0].to)] as const]
          : [],
      );
      const onError = routes.find(({ on }) => on.type === "failure" && on.program === program.name)
        ?.branches[0];
      const options = [
        ...(onDone.length > 0
          ? [`onDone: ${object(onDone.map(([key, to]) => (key === to ? key : `${key}: ${to}`)))}`]
          : []),
        ...(onError ? [`onError: ${nameOf(onError.to)}`] : []),
        ...(program.accepts.length > 0
          ? [`forward: ${list(program.accepts.map((name) => `"${name}"`))}`]
          : []),
      ];
      const name = `${lowerFirst(program.name)}In${state.name}`;
      return {
        state: state.id,
        program: program.name,
        name,
        source: wrap(`const ${name} = Core.invoke(${program.name}, {`, options, "});"),
      };
    }),
  );

  const writeTransition = (transition: BlueprintTransition) => {
    const { from, on } = transition;
    if (on.type === "outcome" || on.type === "failure") return [];
    return splitByProgram(transition).map((branches) => {
      const targets = branches.map(({ to }) => nameOf(to));
      const { to, starts } = branches[0]!;
      const invocation = invocations.find(
        ({ state, program }) => program === starts && state === to,
      );
      return wrap(
        "Core.transition({",
        [
          `from: ${nameOf(from)}`,
          ...(on.type === "completion"
            ? [`onDone: ${nameOf(on.child)}`]
            : [
                `tag: "${on.message}"`,
                ...(on.after === undefined ? [] : [`after: "${on.after}"`]),
              ]),
          `to: ${targets.length === 1 ? targets[0] : list(targets)}`,
          ...(invocation ? [`triggers: ${invocation.name}`] : []),
        ],
        "})",
      );
    });
  };

  // The engine only takes implementations of programs that a transition starts.
  const started = new Set(invocations.map(({ program }) => program));
  const finals = getChildren(blueprint, null).filter(({ isFinal }) => isFinal);
  const reducers = [
    ...messages.map(({ name }) => {
      const cases = transitions.filter(({ on }) => on.type === "message" && on.message === name);
      // The engine asks for a reducer even when only a program takes the message.
      return `${name}: ${cases.length > 0 ? writeReducer(blueprint, cases) : "({ state }) => state"}`;
    }),
    ...programs.flatMap(({ name }) => {
      const cases = transitions.filter(
        ({ on }) => (on.type === "outcome" || on.type === "failure") && on.program === name,
      );
      if (cases.length === 0) return [];
      const failures = cases.filter(({ on }) => on.type === "failure");
      const completed = Map.groupBy(
        cases.filter(({ on }) => on.type === "outcome"),
        ({ on }) => (on.type === "outcome" ? on.outcome : ""),
      );
      return [
        `${name}: ${object([
          ...(completed.size > 0
            ? [
                `onDone: ${object(
                  [...completed].map(
                    ([outcome, cases]) => `${outcome}: ${writeReducer(blueprint, cases)}`,
                  ),
                )}`,
              ]
            : []),
          ...(failures.length > 0 ? [`onError: ${writeReducer(blueprint, failures)}`] : []),
        ])}`,
      ];
    }),
    ...blueprint.states.flatMap(({ id, name }) => {
      const cases = transitions.filter(({ from, on }) => from === id && on.type === "completion");
      if (cases.length === 0) return [];
      const onDone = cases.map((transition) => {
        const child = transition.on.type === "completion" ? nameOf(transition.on.child) : "";
        return `${child}: ${writeReducer(blueprint, [transition])}`;
      });
      return [`${name}: ${object([`onDone: ${object(onDone)}`])}`];
    }),
  ];

  const sections = [
    blueprint.states
      .filter(({ parent }) => parent === null)
      .flatMap(writeState)
      .join("\n"),
    writeClass(rootName, [], writeNested(null, blueprint.initial)),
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
    [...outcomes].map(([name, fields]) => writeClass(name, fields)).join("\n"),
    ...programs.map(({ name, input, outcomes, canFail, accepts, emits }) =>
      writeProgram(name, [
        ...(input.length > 0 ? [`input: Schema.Struct(${writeFields(input)})`] : []),
        ...(accepts.length > 0 ? [`incoming: ${writeGroup(accepts)}`] : []),
        ...(emits.length > 0 ? [`outgoing: ${writeGroup(emits)}`] : []),
        ...(outcomes.length > 0 ? [`onDone: ${list(outcomes.map(({ name }) => name))}`] : []),
        ...(canFail ? ["onError: Schema.Unknown"] : []),
      ]),
    ),
    writeProgram(chartName, [
      `incoming: ${writeGroup(messages.map(({ name }) => name))}`,
      ...(finals.length > 0 ? [`onDone: ${list(finals.map(({ name }) => name))}`] : []),
    ]),
    invocations.map(({ source }) => source).join("\n"),
    `const chart = ${chartName}.statechart({
  state: ${rootName},
  transitions: [
${indent(transitions.flatMap(writeTransition).join(",\n"), "    ")},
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

/** One reducer serves every transition with its tag, so it may need to tell the states apart. */
function writeReducer(blueprint: Blueprint, cases: readonly BlueprintTransition[]) {
  const bodies = cases.map((transition) => writeResult(blueprint, transition));
  const isShared = new Set(bodies).size === 1;
  const body = isShared
    ? bodies[0]!
    : `{\n  switch (state._tag) {\n${cases
        .map(
          ({ from }, index) =>
            `    case "${findState(blueprint, from).name}":\n      return ${bodies[index]};`,
        )
        .join("\n")}\n  }\n}`;
  const names = ["state", "payload"].filter((name) => new RegExp(`\\b${name}\\b`).test(body));
  return `(${names.length > 0 ? `{ ${names.join(", ")} }` : ""}) =>${
    isShared && body.includes("\n") ? `\n${indent(body)}` : ` ${body}`
  }`;
}

function writeResult(blueprint: Blueprint, transition: BlueprintTransition) {
  const writeBranch = ({ to, values }: Branch) => {
    const { name, fields } = findState(blueprint, to);
    const entries = fields.map(
      (field) =>
        `${field.name}: ${values[field.name] ?? inferValue(blueprint, transition, to, field)}`,
    );
    return entries.length === 0 ? `new ${name}()` : `new ${name}(${object(entries)})`;
  };
  return transition.branches
    .map((branch, index) =>
      index === transition.branches.length - 1
        ? writeBranch(branch)
        : `${branch.when ?? "false"}\n  ? ${writeBranch(branch)}\n  : `,
    )
    .join("");
}
