import * as Core from "@t45/execution-engine/core";
import * as Schema from "effect/Schema";

import {
  type Blueprint,
  type BlueprintState,
  type BlueprintTransition,
  type Branch,
  type Field,
  findState,
  type FieldType,
  getChildren,
  inferValue,
  isFromProgram,
  hasNamedFields,
  type Payload,
  type SimpleType,
  stops,
  toAnswers,
} from "./blueprint.ts";

const schemas = {
  string: Schema.String,
  number: Schema.Number,
  boolean: Schema.Boolean,
  unknown: Schema.Unknown,
} satisfies Record<SimpleType, Schema.Top>;

function makeType(type: FieldType): Schema.Top {
  if (typeof type === "string") return schemas[type];
  return type.type === "list"
    ? Schema.Array(makeType(type.of))
    : Schema.Struct(makeFields(type.fields));
}

const makeFields = (fields: readonly Field[]): Schema.Struct.Fields =>
  Object.fromEntries(fields.map(({ name, type }) => [name, makeType(type)]));

const makeClass = (name: string, fields: readonly Field[], options: object) =>
  Core.State()(name, makeFields(fields), options as never) as Core.State;

function makeMessage(name: string, payload: Payload) {
  if (!hasNamedFields(payload)) return Core.Message.make(name, { payload: makeType(payload) });
  return payload.length === 0
    ? Core.Message.make(name)
    : Core.Message.make(name, { payload: makeFields(payload) });
}

function makeClasses(blueprint: Blueprint) {
  const classes = new Map<string, Core.State>();
  function define(state: BlueprintState) {
    const children = getChildren(blueprint, state.id);
    children.forEach(define);
    const { name, fields, isParallel, description } = state;
    const regions = { parallel: children.map(({ id }) => classes.get(id)!) };
    const options = {
      ...(description !== undefined && { description }),
      ...(children.length > 0 && (isParallel ? regions : nest(state))),
    };
    classes.set(state.id, makeClass(name, fields, options));
  }
  const nest = ({ id, initial = "" }: { id: string | null; initial?: string | undefined }) => ({
    states: getChildren(blueprint, id).map((child) => classes.get(child.id)!),
    initial: classes.get(initial)!,
  });
  getChildren(blueprint, null).forEach(define);
  const root = makeClass(blueprint.rootName, [], nest({ id: null, initial: blueprint.initial }));
  return { root, classOf: (id: string) => classes.get(id)! };
}

type Scope = { readonly state: unknown; readonly payload: unknown };

// The expressions are the author's own code, run in the author's own browser.
function parseExpression(expression: string): (scope: Scope) => unknown {
  try {
    const run = new Function("state", "payload", `"use strict"; return (${expression});`);
    return ({ state, payload }) => run(state, payload);
  } catch (cause) {
    throw new Error(`"${expression}" isn't a valid expression.`, { cause });
  }
}

/** Makes the engine chart a blueprint describes. The engine refuses an invalid one by throwing. */
export function compileBlueprint(
  blueprint: Blueprint,
  implementProgram: (name: string) => unknown = () => undefined,
  /** Answers a question that has no code yet. */
  getAnswer: (question: string) => string | undefined = () => undefined,
) {
  const { root, classOf } = makeClasses(blueprint);
  const messages = new Map(
    blueprint.messages.map(({ name, payload }) => [name, makeMessage(name, payload)]),
  );
  const group = (names: readonly string[]) =>
    Core.MessageGroup.make(...names.flatMap((name) => messages.get(name) ?? []));

  const contracts = new Map(
    blueprint.programs.map(({ name, input, accepts, emits }) => [
      name,
      Core.Program()(name, {
        ...(input.length > 0 && { input: Schema.Struct(makeFields(input)) }),
        ...(accepts.length > 0 && { incoming: group(accepts) }),
        ...(emits.length > 0 && { outgoing: group(emits) }),
      } as never),
    ]),
  );

  function makeInvocation(name: string) {
    const { accepts } = blueprint.programs.find((program) => program.name === name)!;
    return {
      definition: contracts.get(name)!.definition,
      ...(accepts.length > 0 && { forward: accepts }),
    };
  }

  function makeBranch(transition: BlueprintTransition, { to, path = [], values }: Branch) {
    const fields = findState(blueprint, to).fields.map((field) => {
      const expression = values[field.name] ?? inferValue(blueprint, transition, to, field);
      return [field.name, parseExpression(expression)] as const;
    });
    return {
      // A draft has no code: whoever tries it answers the questions.
      isTaken: () =>
        path.length > 0 && path.every(({ question, answer }) => getAnswer(question) === answer),
      makeState: (scope: Scope) =>
        classOf(to).make(Object.fromEntries(fields.map(([name, read]) => [name, read(scope)]))),
    };
  }
  function reduce(transition: BlueprintTransition) {
    const branches = transition.branches.map((branch) => makeBranch(transition, branch));
    return (scope: Scope) =>
      (branches.find(({ isTaken }) => isTaken()) ?? branches.at(-1)!).makeState(scope);
  }

  const reducers: Record<string, unknown> = {};
  /** The engine keeps one reducer per tag, so it picks the transition by the current state. */
  function makeReducer(isSame: (transition: BlueprintTransition) => boolean) {
    const candidates = blueprint.transitions.filter(isSame).map((transition) => ({
      // A transition from several states gets a list of them.
      from: transition.all ? Array : classOf(transition.from),
      run: reduce(transition),
    }));
    return (scope: Scope) =>
      candidates.find(({ from }) => from === Core.stateConstructor(scope.state))?.run(scope);
  }
  for (const { name } of blueprint.messages)
    reducers[name] = makeReducer(({ on }) => on.type === "message" && on.message === name);
  for (const { name } of blueprint.programs) {
    reducers[name] = Object.fromEntries(
      stops.map((stop) => [
        stop,
        makeReducer(({ on }) => on.type === "stop" && on.program === name && on.stop === stop),
      ]),
    );
  }
  // Targets that start different programs need transitions of their own.
  const transitions = blueprint.transitions.flatMap(({ from, all, on, branches }) =>
    [...Map.groupBy(branches, ({ starts }) => starts)].map(([starts, branches]) => {
      const targets = [...new Set(branches.map(({ to }) => to))];
      const description = Object.fromEntries(
        targets.flatMap((target) => {
          const reasons = branches.flatMap(({ to, path = [] }) =>
            to === target && path.length > 0 ? [toAnswers(path)] : [],
          );
          return reasons.length > 0 ? [[findState(blueprint, target).name, reasons]] : [];
        }),
      );
      return {
        from: all ? all.map(classOf) : classOf(from),
        ...(on.type === "stop"
          ? { when: contracts.get(on.program)![on.stop] }
          : { tag: on.message, ...(on.after !== undefined && { after: on.after }) }),
        to: targets.map(classOf),
        ...(Object.keys(description).length > 0 && { description }),
        ...(starts !== undefined && { triggers: makeInvocation(starts) }),
      };
    }),
  );

  const incoming = blueprint.messages.filter(({ name }) => !isFromProgram(blueprint, name));
  const chart = Core.Actor()(blueprint.name, {
    incoming: group(incoming.map(({ name }) => name)),
  }).statechart({ state: root, transitions } as never);

  return chart.implement({
    reducers,
    programs: Object.fromEntries(
      blueprint.programs.map(({ name }) => [name, implementProgram(name)]),
    ),
  } as never) as Core.Statechart;
}
