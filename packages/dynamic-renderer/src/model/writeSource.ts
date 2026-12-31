import { CHART_PATH, ENTRY_PATH } from "@t45/contracts/models/ChartAutomation";

import {
  type Blueprint,
  type BlueprintProgram,
  type BlueprintState,
  type BlueprintTransition,
  type Branch,
  type Field,
  type FieldType,
  findState,
  getChildren,
  getDataTypes,
  inferValue,
  isFromProgram,
  hasNamedFields,
  type Payload,
  type SimpleType,
  stops,
  type Trigger,
} from "./blueprint.ts";
import { getProgramPath } from "./programs.ts";
import { formats } from "./types.ts";

function writeFormat(type: keyof typeof formats) {
  return `Schema.String.annotate({ format: "${formats[type]}" })`;
}
const schemaSources = {
  string: "Schema.String",
  number: "Schema.Number",
  boolean: "Schema.Boolean",
  date: writeFormat("date"),
  file: writeFormat("file"),
  url: writeFormat("url"),
  unknown: "Schema.Unknown",
} satisfies Record<SimpleType, string>;

const WIDTH = 100;

const indent = (source: string, by = "  ") => source.replace(/^(?=.)/gm, by);

/** Items between brackets: on one line when they fit, else one per line. */
function wrap(open: string, items: readonly string[], close: string) {
  if (items.length === 0) return open + close;
  const pad = open.endsWith("{") ? " " : "";
  const line = `${open}${pad}${items.join(", ")}${pad}${close}`;
  if (line.length <= WIDTH - 10 && !line.includes("\n")) return line;
  return block(open, items, close);
}

/** Items between brackets, one per line. */
const block = (open: string, items: readonly string[], close: string) =>
  items.length === 0 ? open + close : `${open}\n${indent(items.join(",\n"))},\n${close}`;

const list = (items: readonly string[]) => wrap("[", items, "]");
const object = (items: readonly string[]) => wrap("{", items, "}");

function writeType(type: FieldType): string {
  if (typeof type === "string") return schemaSources[type];
  if (type.type === "choice")
    return `Schema.Literals([${type.options.map((option) => JSON.stringify(option)).join(", ")}])`;
  if (type.type === "link") {
    const key = `Schema.String.annotate({ format: "record", collection: ${JSON.stringify(type.collectionId)} })`;
    return type.orNew ? `Schema.Union([${key}, ${writeType(type.orNew)}])` : key;
  }
  if (type.type === "group" && type.dataType !== undefined) return type.dataType;
  return type.type === "list"
    ? `Schema.Array(${writeType(type.of)})`
    : `Schema.Struct(${writeFields(type.fields)})`;
}
const listFields = (fields: readonly Field[]) =>
  fields.map(({ name, type }) => `${name}: ${writeType(type)}`);
const writeFields = (fields: readonly Field[]) => object(listFields(fields));

const writePayload = (payload: Payload) =>
  hasNamedFields(payload) ? writeFields(payload) : writeType(payload);
/** Named fields, but none of them. */
const isEmpty = (payload: Payload) => hasNamedFields(payload) && payload.length === 0;

function writeClass(name: string, fields: readonly Field[], options?: string) {
  const source = `class ${name} extends Core.State<${name}>()(`;
  return options === undefined
    ? wrap(`${source}"${name}", {`, listFields(fields), "}) {}")
    : `${source}\n  "${name}",\n  ${writeFields(fields)},\n${indent(options)},\n) {}`;
}

/** The drawing itself in code: its states, messages, programs and actor, and the chart they make. */
function writeDefinition(blueprint: Blueprint): string {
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

  return [
    [...getDataTypes(blueprint)]
      .map(([name, fields]) => `const ${name} = Schema.Struct(${writeFields(fields)});`)
      .join("\n"),
    blueprint.states
      .filter(({ parent }) => parent === null)
      .flatMap(writeState)
      .join("\n"),
    writeClass(rootName, [], object(listNested(null, blueprint.initial))),
    // An object of their own, because a state or a program may have the same name.
    `const messages = {\n${indent(
      messages
        .map(({ name, payload }) =>
          isEmpty(payload)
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
${indent(`transitions: ${block("[", transitions.flatMap(writeTransitions), "]")}`)},
});`,
  ]
    .filter((section) => section !== "")
    .join("\n\n");
}

function writeImports(body: string) {
  const imports = [
    `import * as Core from "@t45/execution-engine/core";`,
    ...(body.includes("Effect.") ? [`import * as Effect from "effect/Effect";`] : []),
    ...(body.includes("Schema.") ? [`import * as Schema from "effect/Schema";`] : []),
  ];
  return `${imports.join("\n")}\n\n${body}\n`;
}

/** The programs that a transition starts: the engine takes no implementation of any other. */
const getStarted = ({ programs, transitions }: Blueprint) =>
  programs.filter(({ name }) =>
    transitions.some(({ branches }) => branches.some(({ starts }) => starts === name)),
  );
/** Whether a statechart, an agent or a person does the work, so nobody writes code for it. */
const isDoneElsewhere = ({ implementation }: BlueprintProgram) =>
  implementation !== undefined && implementation.type !== "code";

/** Whether people have to write code for the drawing to run: a decision, a value or a program. */
export const needsCode = (blueprint: Blueprint) =>
  blueprint.transitions.some(
    ({ branches }) =>
      new Set(branches.map(({ to }) => to)).size > 1 ||
      branches.some(({ values }) => Object.keys(values).length > 0),
  ) || getStarted(blueprint).some((program) => !isDoneElsewhere(program));

/** The implementation of the chart. It has no `implementations` when it starts no programs. */
function writeMachine(blueprint: Blueprint, implementations: string | undefined) {
  const { messages, programs, transitions } = blueprint;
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
  const parts = [
    `reducers: ${block("{", reducers, "}")}`,
    ...(implementations === undefined ? [] : [`programs: ${implementations}`]),
  ];
  return `export const machine = chart.implement(${block("{", parts, "}")});`;
}

/** The TypeScript a developer would write for this chart, with its programs left to implement. */
export function writeSource(blueprint: Blueprint) {
  const programs = getStarted(blueprint).map(
    ({ name }) => `${name}: () => Effect.die("${name} isn't implemented yet.")`,
  );
  const machine = writeMachine(
    blueprint,
    programs.length > 0 ? block("{", programs, "}") : undefined,
  );
  return writeImports(`${writeDefinition(blueprint)}\n\n${machine}`);
}

/**
 * chart.ts: the drawing as a module, for the code that implements it to import. The engine wants an
 * implementation of every program, so `doneElsewhere` stands in for those that aren't code.
 */
export function writeChart(blueprint: Blueprint) {
  const elsewhere = getStarted(blueprint)
    .filter(isDoneElsewhere)
    .map(
      ({ name }) =>
        `${name}: ${name}.implement({ run: () => Effect.die("${name} isn't done by code.") })`,
    );
  const sections = [
    writeDefinition(blueprint),
    ...(elsewhere.length > 0 ? [`const doneElsewhere = ${block("{", elsewhere, "}")};`] : []),
  ];
  return writeImports(sections.join("\n\n").replaceAll(/^(?=class |const )/gm, "export "));
}

/**
 * The files to start implementing a drawing with, by path. They typecheck except where a person
 * has something to write: how a reducer decides between states, and what each program does.
 */
export function writeStarterFiles(blueprint: Blueprint): Readonly<Record<string, string>> {
  const started = getStarted(blueprint);
  const coded = started.filter((program) => !isDoneElsewhere(program));
  const elsewhere = coded.length < started.length ? ["doneElsewhere"] : [];
  const programs =
    coded.length > 0
      ? block(
          "{",
          [...elsewhere.map((name) => `...${name}`), ...coded.map(({ name }) => name)],
          "}",
        )
      : elsewhere[0];
  const machine = writeMachine(blueprint, programs);
  const words = new Set(machine.split(/[^\w$]+/));
  const states = blueprint.states.map(({ name }) => name).filter((name) => words.has(name));
  const imports = [
    `import ${wrap("{", ["chart", ...elsewhere, ...states], "}")} from "./${CHART_PATH}";`,
    ...coded.map(({ name }) => `import { program as ${name} } from "./${getProgramPath(name)}";`),
  ];
  return {
    [ENTRY_PATH]: `${imports.join("\n")}\n\n${machine}\n`,
    ...Object.fromEntries(
      coded.map((program) => [getProgramPath(program.name), writeProgramStarter(program)]),
    ),
  };
}

function writeProgramStarter({ name, input, accepts, emits }: BlueprintProgram) {
  const args = [
    ...(input.length > 0 ? ["input"] : []),
    ...(accepts.length > 0 ? ["receive"] : []),
    ...(emits.length > 0 ? ["emit"] : []),
  ];
  const answers = emits.map((message) => `emit.${message}`).join(", ");
  return `import * as Effect from "effect/Effect";

import { ${name} } from "../${CHART_PATH}";

export const program = ${name}.implement({
  capabilities: [],
  run: (${args.length > 0 ? `{ ${args.join(", ")} }` : ""}) =>
    Effect.gen(function* () {
      // Write what ${name} does here.${answers === "" ? "" : ` It answers with ${answers}.`}
      const work: Effect.Effect<void> = undefined;
      yield* work;
    }),
});
`;
}

/** One reducer serves every transition with its trigger, so it may need to tell the states apart. */
function writeReducer(blueprint: Blueprint, cases: readonly BlueprintTransition[]) {
  const results = cases.map((transition) => writeResult(blueprint, transition));
  const isShared = new Set(results.map(({ statement }) => statement)).size === 1;
  // With several states to come from, `state` is a list of them.
  const lines = [
    ...cases.flatMap(({ all }, index) =>
      all ? [`if ("length" in state) ${toBlock(results[index]!)}`] : [],
    ),
    "switch (state._tag) {",
    ...cases.flatMap(({ from, all }, index) =>
      all ? [] : [indent(`case "${findState(blueprint, from).name}":${toCase(results[index]!)}`)],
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

type Result = { readonly value?: string; readonly statement: string };

/** A decision has a variable of its own, so it needs its own braces. */
const toBlock = ({ value, statement }: Result) =>
  value === undefined ? `{\n${indent(statement)}\n}` : statement;
const toCase = (result: Result) =>
  result.value === undefined ? ` ${toBlock(result)}` : `\n  ${result.statement}`;

/**
 * The state a transition leads to. When it decides between states, code that doesn't typecheck
 * until a developer writes the decision.
 */
function writeResult(blueprint: Blueprint, transition: BlueprintTransition): Result {
  const targets = [...new Set(transition.branches.map(({ to }) => to))];
  if (targets.length > 1) {
    const nameOf = (to: string) => findState(blueprint, to).name;
    const reasons = transition.branches.flatMap(({ to, path = [] }) =>
      path.length === 0
        ? []
        : [
            `// ${nameOf(to)}: ${path.map(({ question, answer }) => `${JSON.stringify(question)} is ${JSON.stringify(answer)}`).join(" and ")}`,
          ],
    );
    const { from, all = [from], on } = transition;
    const hasData =
      on.type === "stop" ||
      all.some((id) => findState(blueprint, id).fields.length > 0) ||
      blueprint.messages.some(({ name, payload }) => name === on.message && !isEmpty(payload));
    return {
      statement: [
        "// Write how state and payload decide the next state here.",
        ...(hasData
          ? []
          : [
              "// Neither has any data in this drawing. To decide by what a program finds out, draw an",
              "// answer of the program for each case, instead of a question.",
            ]),
        ...reasons,
        `const next: ${targets.map(nameOf).join(" | ")} = undefined;`,
        "return next;",
      ].join("\n"),
    };
  }
  const [branch] = transition.branches as [Branch];
  const { to, values } = branch;
  const { name, fields } = findState(blueprint, to);
  const entries = fields.map(
    (field) =>
      `${field.name}: ${values[field.name] ?? inferValue(blueprint, transition, branch, field)}`,
  );
  const value = entries.length === 0 ? `new ${name}()` : `new ${name}(${object(entries)})`;
  return { value, statement: `return ${value};` };
}
