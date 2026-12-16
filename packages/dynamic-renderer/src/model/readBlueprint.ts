import {
  type MessageGroup,
  outcomeTag,
  type State,
  type Statechart,
} from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

import type {
  Blueprint,
  BlueprintProgram,
  BlueprintState,
  BlueprintTransition,
  Field,
  FieldType,
  Payload,
  Trigger,
} from "./blueprint.ts";

type Definition = Statechart["definition"];

const fieldTypesByTag: Readonly<Record<string, FieldType>> = {
  String: "string",
  Number: "number",
  Boolean: "boolean",
};

const readType = (schema: Schema.Constraint) => fieldTypesByTag[schema.ast._tag] ?? "unknown";

function readFields(schema: Schema.Top | undefined): readonly Field[] | undefined {
  if (!schema || !("fields" in schema)) return undefined;
  return Object.entries(schema.fields as Schema.Struct.Fields)
    .filter(([name]) => name !== "_tag")
    .map(([name, field]) => ({ name, type: readType(field) }));
}

function readPayload(schema: Schema.Top): Payload {
  return schema.ast._tag === "Void" ? [] : (readFields(schema) ?? readType(schema));
}

/** Paths by state class. The engine uses the first place a class appears, so this does too. */
export function indexStatePaths(root: State) {
  const paths = new Map<unknown, string>();
  function index(state: State, parent: string | null) {
    const { definition } = state;
    const path = parent === null ? definition.id : `${parent}/${definition.id}`;
    if (!paths.has(state)) paths.set(state, path);
    if (definition.type === "compound") for (const child of definition.states) index(child, path);
  }
  if (root.definition.type === "atomic") index(root, null);
  else for (const child of root.definition.states) index(child, null);
  return paths;
}

const readNames = (group: MessageGroup | undefined) =>
  group?.messages.map(({ type }) => type) ?? [];

/** Reads the chart out of an engine definition. State ids are their paths. */
export function readBlueprint(definition: Definition): Blueprint {
  const { state: root, transitions: edges } = definition;
  const paths = indexStatePaths(root);
  const getPath = (state: State) => paths.get(state) ?? root.definition.id;
  const finals = new Set<State>(definition.onDone);

  const states: BlueprintState[] = [];
  function readState(state: State, parent: string | null) {
    const { definition } = state;
    const path = parent === null ? definition.id : `${parent}/${definition.id}`;
    states.push({
      id: path,
      name: definition.id,
      parent,
      fields: readFields(state) ?? [],
      isFinal: finals.has(state),
      ...(definition.type === "compound" && { initial: getPath(definition.initial) }),
    });
    if (definition.type === "atomic") return;
    for (const child of definition.onDone) finals.add(child);
    for (const child of definition.states) readState(child, path);
  }
  if (root.definition.type === "atomic") readState(root, null);
  else for (const child of root.definition.states) readState(child, null);

  const programs = new Map<string, BlueprintProgram>();
  const outcomes = new Map<string, Trigger>();
  const messages = readNames(definition.messages);
  for (const { triggers } of edges) {
    if (!triggers || programs.has(triggers.definition.id)) continue;
    const { id, input, onDone = [], onError, outgoing } = triggers.definition;
    programs.set(id, {
      name: id,
      input: readFields(input) ?? [],
      outcomes: onDone.map((outcome) => ({
        name: outcome.definition.id,
        fields: readFields(outcome) ?? [],
      })),
      canFail: onError !== undefined,
      accepts: triggers.forward ?? [],
      emits: readNames(outgoing).filter((name) => messages.includes(name)),
    });
    outcomes.set(outcomeTag(id), { type: "failure", program: id });
    for (const { definition: outcome } of onDone)
      outcomes.set(outcomeTag(id, outcome.id), {
        type: "outcome",
        program: id,
        outcome: outcome.id,
      });
  }

  function readTrigger({ onDone, tag, after }: (typeof edges)[number]): Trigger {
    if (onDone) return { type: "completion", child: getPath(onDone) };
    return (
      outcomes.get(tag) ?? {
        type: "message",
        message: tag,
        ...(after !== undefined && {
          after: typeof after === "number" ? `${after / 1000} seconds` : after,
        }),
        // The engine sends this one itself as soon as the actor runs.
        ...(tag === definition.start && { after: "0 seconds" }),
      }
    );
  }

  const transitions = new Map<string, BlueprintTransition>();
  for (const edge of edges) {
    const from = getPath(edge.from);
    const id = `${from}:${edge.tag}`;
    const known = transitions.get(id);
    const starts = edge.triggers?.definition.id;
    const branch = {
      to: getPath(edge.to),
      values: {},
      ...(starts !== undefined && { starts }),
    };
    transitions.set(id, {
      id,
      from,
      on: known?.on ?? readTrigger(edge),
      branches: [...(known?.branches ?? []), branch],
    });
  }

  return {
    name: definition.id,
    rootName: root.definition.id,
    states,
    initial: findInitial(definition, getPath),
    messages: [
      ...(definition.start === undefined ? [] : [{ name: definition.start, payload: [] }]),
      ...definition.messages.messages.map(({ type, payload }) => ({
        name: type,
        payload: readPayload(payload),
      })),
    ],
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
