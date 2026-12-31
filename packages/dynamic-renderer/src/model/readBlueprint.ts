import type { MessageGroup, State, Statechart } from "@t45/execution-engine/core";
import type * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";

import {
  type Blueprint,
  type BlueprintMessage,
  type BlueprintProgram,
  type BlueprintState,
  type BlueprintTransition,
  type Field,
  type FieldType,
  type Payload,
  stops,
  type Trigger,
} from "./blueprint.ts";
import { isIdentifier } from "@t45/contracts/models/Blueprint";
import { makeUnique } from "./editBlueprint.ts";
import { readSimpleType } from "./types.ts";

type Definition = Statechart["definition"];

/** An optional field reads as its type or nothing: it's the type that counts here. */
function readType(ast: SchemaAST.AST): FieldType {
  const [only, ...others] =
    ast._tag === "Union" ? ast.types.filter(({ _tag }) => _tag !== "Undefined") : [ast];
  const link = only && readSimpleType(only);
  if (typeof link === "object" && link.type === "link" && others.length === 1)
    return { ...link, orNew: readType(others[0]!) };
  // Several literals are one choice, which reads as a whole.
  if (!only || others.length > 0) return readSimpleType(ast);
  if (only._tag === "Arrays" && only.elements.length === 0 && only.rest.length === 1)
    return { type: "list", of: readType(only.rest[0]!) };
  if (only._tag === "Objects" && only.indexSignatures.length === 0) {
    const fields = only.propertySignatures.map(({ name, type }) => ({
      name: String(name),
      type: readType(type),
    }));
    if (fields.every(({ name }) => isIdentifier(name))) return { type: "group", fields };
  }
  return readSimpleType(only);
}

function readFields(schema: Schema.Top | undefined): readonly Field[] | undefined {
  if (!schema || !("fields" in schema)) return undefined;
  return Object.entries(schema.fields as Schema.Struct.Fields)
    .filter(([name]) => name !== "_tag")
    .map(([name, field]) => ({ name, type: readType(field.ast) }));
}

function readPayload(schema: Schema.Top): Payload {
  return schema.ast._tag === "Void" ? [] : (readFields(schema) ?? readType(schema.ast));
}

/** Paths by state class. The engine uses the first place a class appears, so this does too. */
export function indexStatePaths(root: State) {
  const paths = new Map<unknown, string>();
  function index(state: State, parent: string | null) {
    const { definition } = state;
    const path = parent === null ? definition.id : `${parent}/${definition.id}`;
    if (!paths.has(state)) paths.set(state, path);
    if (definition.type !== "atomic") for (const child of definition.states) index(child, path);
  }
  // The root of a chart is only shown if it can be active itself.
  if (root.definition.type !== "compound") index(root, null);
  else for (const child of root.definition.states) index(child, null);
  return paths;
}

const readMessages = (group: MessageGroup | undefined): readonly BlueprintMessage[] =>
  group?.messages.map(({ type, payload }) => ({ name: type, payload: readPayload(payload) })) ?? [];

/** Reads the chart out of an engine definition. State ids are their paths. */
export function readBlueprint(definition: Definition): Blueprint {
  const { state: root, transitions: edges } = definition;
  const paths = indexStatePaths(root);
  const getPath = (state: State) => paths.get(state) ?? root.definition.id;

  const states: BlueprintState[] = [];
  function readState(state: State, parent: string | null) {
    const { definition } = state;
    const path = parent === null ? definition.id : `${parent}/${definition.id}`;
    // The engine keeps the states of the regions in fields of their own.
    const regions =
      definition.type === "parallel"
        ? definition.states.map(({ definition }) => definition.id)
        : [];
    states.push({
      id: path,
      name: definition.id,
      parent,
      fields: (readFields(state) ?? []).filter(({ name }) => !regions.includes(name)),
      ...(definition.description !== undefined && { description: definition.description }),
      ...(definition.type === "compound" && { initial: getPath(definition.initial) }),
      ...(definition.type === "parallel" && { isParallel: true }),
    });
    if (definition.type === "atomic") return;
    for (const child of definition.states) readState(child, path);
  }
  if (root.definition.type !== "compound") readState(root, null);
  else for (const child of root.definition.states) readState(child, null);

  const messages: BlueprintMessage[] = [
    ...(definition.start === undefined ? [] : [{ name: definition.start, payload: [] }]),
    ...readMessages(definition.messages),
  ];
  const programs = new Map<string, BlueprintProgram>();
  for (const { triggers } of edges) {
    if (!triggers || programs.has(triggers.definition.id)) continue;
    const { id, input, outgoing } = triggers.definition;
    const emitted = readMessages(outgoing);
    programs.set(id, {
      name: id,
      input: readFields(input) ?? [],
      accepts: triggers.forward ?? [],
      emits: emitted.map(({ name }) => name),
    });
    messages.push(
      ...emitted.filter(({ name }) => !messages.some((message) => message.name === name)),
    );
  }

  function readTrigger({ when, tag, after }: (typeof edges)[number]): Trigger {
    const stop = stops.find((stop) => stop === when?.state.definition.id);
    if (when && stop) return { type: "stop", program: when.program, stop };
    return {
      type: "message",
      message: tag,
      ...(after !== undefined && {
        after: typeof after === "number" ? `${after / 1000} seconds` : after,
      }),
      // The engine sends this one itself as soon as the actor runs.
      ...(tag === definition.start && { after: "0 seconds" }),
    };
  }

  const transitions = new Map<string, BlueprintTransition>();
  for (const edge of edges) {
    const from = getPath(edge.from);
    const id = [from, edge.tag, ...(edge.all ?? []).map(getPath)].join(":");
    const known = transitions.get(id);
    const starts = edge.triggers?.definition.id;
    const branch = { to: getPath(edge.to), values: {}, ...(starts !== undefined && { starts }) };
    // One branch per way the description gives to this target.
    const branches = edge.description?.map((path) => ({ ...branch, path })) ?? [branch];
    transitions.set(id, {
      id,
      from,
      ...(edge.all && { all: edge.all.map(getPath) }),
      on: known?.on ?? readTrigger(edge),
      branches: [...(known?.branches ?? []), ...branches],
    });
  }

  return {
    name: definition.id,
    // Around states that are a root of their own, the editor adds one.
    rootName:
      root.definition.type === "compound"
        ? root.definition.id
        : makeUnique(
            `${definition.id}State`,
            states.map(({ name }) => name),
          ),
    states,
    initial: findInitial(definition, getPath),
    messages,
    programs: [...programs.values()],
    transitions: [...transitions.values()],
  };
}

/** The definition keeps the resolved leaf; prefer the compound state that resolves to it. */
function findInitial({ state: root, initial }: Definition, getPath: (state: State) => string) {
  const resolve = (state: State): State =>
    state.definition.type === "compound" ? resolve(state.definition.initial) : state;
  const { definition } = root;
  return getPath(
    definition.type === "compound" && resolve(definition.initial) === initial
      ? definition.initial
      : initial,
  );
}
