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
  getOutcomeFields,
  inferValue,
  type Payload,
  splitByProgram,
} from "./blueprint.ts";

const schemas = {
  string: Schema.String,
  number: Schema.Number,
  boolean: Schema.Boolean,
  unknown: Schema.Unknown,
} satisfies Record<FieldType, Schema.Top>;

const makeFields = (fields: readonly Field[]): Schema.Struct.Fields =>
  Object.fromEntries(fields.map(({ name, type }) => [name, schemas[type]]));

const makeClass = (
  name: string,
  fields: readonly Field[],
  options?: { states: Core.State[]; initial: Core.State; onDone: Core.State[] },
) => Core.State()(name, makeFields(fields), options as never) as Core.State;

function makeMessage(name: string, payload: Payload) {
  if (typeof payload === "string") return Core.Message.make(name, { payload: schemas[payload] });
  return payload.length === 0
    ? Core.Message.make(name)
    : Core.Message.make(name, { payload: makeFields(payload) });
}

function makeClasses(blueprint: Blueprint) {
  const classes = new Map<string, Core.State>();
  function define(state: BlueprintState) {
    const children = getChildren(blueprint, state.id);
    children.forEach(define);
    const { name, fields } = state;
    classes.set(state.id, makeClass(name, fields, children.length > 0 ? nest(state) : undefined));
  }
  const nest = ({ id, initial = "" }: { id: string | null; initial?: string | undefined }) => {
    const children = getChildren(blueprint, id);
    return {
      states: children.map((child) => classes.get(child.id)!),
      initial: classes.get(initial)!,
      // At the top level the chart itself declares its final states.
      onDone:
        id === null
          ? []
          : children.filter(({ isFinal }) => isFinal).map((child) => classes.get(child.id)!),
    };
  };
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
  implementProgram: (
    name: string,
    makeOutcome: (outcome: string, fields: object) => unknown,
  ) => unknown = () => undefined,
) {
  const { root, classOf } = makeClasses(blueprint);
  const outcomeClasses = new Map<string, Core.State>();
  for (const { name, outcomes } of blueprint.programs) {
    for (const outcome of outcomes) {
      const shared = blueprint.states.find((state) => state.name === outcome.name);
      outcomeClasses.set(
        Core.outcomeTag(name, outcome.name),
        shared
          ? classOf(shared.id)
          : makeClass(outcome.name, getOutcomeFields(blueprint, name, outcome.name)),
      );
    }
  }
  const classOfOutcome = (program: string, outcome: string) =>
    outcomeClasses.get(Core.outcomeTag(program, outcome))!;

  const messages = new Map(
    blueprint.messages.map(({ name, payload }) => [name, makeMessage(name, payload)]),
  );
  const group = (names: readonly string[]) =>
    Core.MessageGroup.make(...names.flatMap((name) => messages.get(name) ?? []));

  const contracts = new Map(
    blueprint.programs.map(({ name, input, outcomes, canFail, accepts, emits }) => [
      name,
      Core.Program()(name, {
        ...(input.length > 0 && { input: Schema.Struct(makeFields(input)) }),
        ...(outcomes.length > 0 && {
          onDone: outcomes.map((outcome) => classOfOutcome(name, outcome.name)),
        }),
        ...(canFail && { onError: Schema.Unknown }),
        ...(accepts.length > 0 && { incoming: group(accepts) }),
        ...(emits.length > 0 && { outgoing: group(emits) }),
      } as never),
    ]),
  );

  function findTarget(from: string, program: string, outcome?: string) {
    const transition = blueprint.transitions.find(
      ({ from: source, on }) =>
        source === from &&
        (outcome === undefined
          ? on.type === "failure" && on.program === program
          : on.type === "outcome" && on.program === program && on.outcome === outcome),
    );
    const target = transition?.branches[0]?.to;
    return target === undefined ? undefined : classOf(target);
  }

  function makeInvocation(name: string, state: string) {
    const { outcomes, accepts } = blueprint.programs.find((program) => program.name === name)!;
    const onDone = Object.fromEntries(
      outcomes.flatMap((outcome) => {
        const target = findTarget(state, name, outcome.name);
        return target ? [[outcome.name, target]] : [];
      }),
    );
    const onError = findTarget(state, name);
    return {
      definition: contracts.get(name)!.definition,
      ...(outcomes.length > 0 && { onDone }),
      ...(onError && { onError }),
      ...(accepts.length > 0 && { forward: accepts }),
    };
  }

  function makeBranch(transition: BlueprintTransition, { to, when, values }: Branch) {
    const fields = findState(blueprint, to).fields.map((field) => {
      const expression = values[field.name] ?? inferValue(blueprint, transition, to, field);
      return [field.name, parseExpression(expression)] as const;
    });
    return {
      isTaken: when === undefined ? () => false : parseExpression(when),
      makeState: (scope: Scope) =>
        classOf(to).make(Object.fromEntries(fields.map(([name, read]) => [name, read(scope)]))),
    };
  }
  function reduce(transition: BlueprintTransition) {
    const branches = transition.branches.map((branch) => makeBranch(transition, branch));
    return (scope: Scope) =>
      (branches.find(({ isTaken }) => isTaken(scope)) ?? branches.at(-1)!).makeState(scope);
  }

  const reducers: Record<string, unknown> = {};
  /** The engine keeps one reducer per tag, so it picks the transition by the current state. */
  function makeReducer(isSame: (transition: BlueprintTransition) => boolean) {
    const candidates = blueprint.transitions
      .filter(isSame)
      .map((transition) => ({ from: classOf(transition.from), run: reduce(transition) }));
    return (scope: Scope) =>
      candidates.find(({ from }) => from === Core.stateConstructor(scope.state))?.run(scope);
  }
  for (const { name } of blueprint.messages)
    reducers[name] = makeReducer(({ on }) => on.type === "message" && on.message === name);
  for (const { name, outcomes } of blueprint.programs) {
    reducers[name] = {
      onDone: Object.fromEntries(
        outcomes.map((outcome) => [
          outcome.name,
          makeReducer(
            ({ on }) => on.type === "outcome" && on.program === name && on.outcome === outcome.name,
          ),
        ]),
      ),
      onError: makeReducer(({ on }) => on.type === "failure" && on.program === name),
    };
  }
  const transitions: object[] = [];
  for (const transition of blueprint.transitions) {
    const { from, on } = transition;
    if (on.type === "completion") {
      const { name } = findState(blueprint, from);
      const known = reducers[name] as { onDone: object } | undefined;
      const child = findState(blueprint, on.child).name;
      reducers[name] = { onDone: { ...known?.onDone, [child]: reduce(transition) } };
    }
    // The engine derives outcome transitions from the invocation that starts the program.
    if (on.type === "outcome" || on.type === "failure") continue;
    for (const branches of splitByProgram(transition)) {
      const { to, starts } = branches[0]!;
      transitions.push({
        from: classOf(from),
        to: branches.map(({ to }) => classOf(to)),
        ...(on.type === "completion"
          ? { onDone: classOf(on.child) }
          : { tag: on.message, ...(on.after !== undefined && { after: on.after }) }),
        ...(starts !== undefined && { triggers: makeInvocation(starts, to) }),
      });
    }
  }

  const finals = getChildren(blueprint, null).filter(({ isFinal }) => isFinal);
  const chart = Core.Program()(blueprint.name, {
    incoming: group(blueprint.messages.map(({ name }) => name)),
    ...(finals.length > 0 && { onDone: finals.map(({ id }) => classOf(id)) }),
  } as never).statechart({ state: root, transitions } as never);

  return chart.implement({
    reducers,
    programs: Object.fromEntries(
      blueprint.programs.map(({ name }) => [
        name,
        implementProgram(name, (outcome, fields) => classOfOutcome(name, outcome).make(fields)),
      ]),
    ),
  } as never) as Core.Statechart;
}
