import { getTryAgainTag } from "@t45/contracts/models/ChartRun";
import * as Core from "@t45/execution-engine/core";
import type { ReduceRequest } from "@t45/execution-engine/guest";
import { decodeJson, encodeJson } from "@t45/execution-engine/saved";
import * as Schema from "effect/Schema";

import { makeFields, makeType } from "./types.ts";
import {
  type Blueprint,
  type BlueprintState,
  type BlueprintTransition,
  type Branch,
  type Field,
  findState,
  getChildren,
  getProgramsOf,
  hasNamedFields,
  isEnd,
  isFromProgram,
  makeValueReader,
  type Payload,
  type Scope,
  type Stop,
  stops,
  toAnswers,
} from "./blueprint.ts";
import { type Contract, findStartMessage, getAnswerName } from "./programs.ts";

const makeClass = (name: string, fields: readonly Field[], options: object) =>
  Core.State()(name, makeFields(fields), options as never) as Core.State;

function makeMessage(name: string, payload: Payload) {
  if (!hasNamedFields(payload)) return Core.Message.make(name, { payload: makeType(payload) });
  return payload.length === 0
    ? Core.Message.make(name)
    : Core.Message.make(name, { payload: makeFields(payload) });
}

/** What a program gets and answers with, as the engine takes it. */
export const compileContract = ({ input, answers }: Contract) => ({
  ...(input.length > 0 && { input: Schema.Struct(makeFields(input)) }),
  outgoing: Core.MessageGroup.make(
    ...answers.map(({ name, payload }) => makeMessage(name, payload)),
  ),
});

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

type ProgramContract = Core.Program["definition"];

export type CompileOptions = {
  /** What does the work of a program: code, or a chart. */
  readonly implementProgram?: (name: string, contract: ProgramContract) => unknown;
  /** Answers a question that has no code yet. */
  readonly getAnswer?: (question: string) => string | undefined;
  /** Runs the expressions that authors wrote for values. Without it, a drawing can't have any. */
  readonly parseExpression?: (expression: string) => (scope: Scope) => unknown;
  /** Has the reducers that people wrote choose every next state, instead of the drawing. */
  readonly callReducer?: (request: ReduceRequest) => Schema.Json;
  /** The program of another chart that this one does the work of. */
  readonly program?: { readonly name: string; readonly contract: ProgramContract };
  /** Lets a person have work done again that went wrong, where the drawing doesn't say what to do. */
  readonly canTryAgain?: boolean;
};

/** Makes the engine chart a blueprint describes. The engine refuses an invalid one by throwing. */
export function compileChart(
  blueprint: Blueprint,
  {
    implementProgram = () => undefined,
    getAnswer = () => undefined,
    parseExpression = () => {
      throw new Error("The drawing has values written as code.");
    },
    callReducer,
    program: own,
    canTryAgain = false,
  }: CompileOptions = {},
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

  function makeBranch(transition: BlueprintTransition, branch: Branch) {
    const { to, path = [], values } = branch;
    const fields = findState(blueprint, to).fields.map((field) => {
      const expression = values[field.name];
      return [
        field.name,
        expression === undefined
          ? makeValueReader(blueprint, transition, branch, field)
          : parseExpression(expression),
      ] as const;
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

  /** The engine keeps one reducer per tag, so it picks the transition by the current state. */
  function makeDrawnReducer(isSame: (transition: BlueprintTransition) => boolean) {
    const candidates = blueprint.transitions.filter(isSame).map((transition) => ({
      // A transition from several states gets a list of them.
      from: transition.all ? Array : classOf(transition.from),
      run: reduce(transition),
    }));
    return (scope: Scope) =>
      candidates.find(({ from }) => from === Core.stateConstructor(scope.state))?.run(scope);
  }
  const encodeState = (value: unknown) =>
    encodeJson(Core.stateConstructor(value) as Core.State, value);
  function readState(json: Schema.Json) {
    const name = (json as Readonly<Record<string, Schema.Json>> | null)?._tag;
    const state = blueprint.states.find((state) => state.name === name);
    const decoded = state && decodeJson(classOf(state.id), json);
    if (decoded?._tag !== "Success")
      throw new Error(`The code returned something else than one of the steps: ${String(name)}.`);
    return decoded.value;
  }
  function makeReducer(
    { program, name }: Pick<ReduceRequest, "program" | "name">,
    isSame: (transition: BlueprintTransition) => boolean,
  ) {
    if (callReducer === undefined) return makeDrawnReducer(isSame);
    return ({ state, payload }: Scope) => {
      const isJoin = Array.isArray(state);
      const schema =
        program === null ? messages.get(name)!.payload : Core.stateConstructor(payload);
      return readState(
        callReducer({
          program,
          name,
          states: (isJoin ? state : [state]).map(encodeState),
          isJoin,
          payload: encodeJson(schema as Schema.Top, payload),
        }),
      );
    };
  }
  const start = own && findStartMessage(blueprint);
  const reducers: Record<string, unknown> = {};
  for (const { name } of blueprint.messages)
    reducers[name] = makeReducer(
      { program: null, name },
      ({ on }) => on.type === "message" && on.message === name,
    );
  for (const { name } of blueprint.programs) {
    reducers[name] = Object.fromEntries(
      stops.map((stop: Stop) => [
        stop,
        makeReducer(
          { program: name, name: stop },
          ({ on }) => on.type === "stop" && on.program === name && on.stop === stop,
        ),
      ]),
    );
  }
  // Targets that start different programs need transitions of their own.
  const transitions: object[] = blueprint.transitions.flatMap(({ from, all, on, branches }) =>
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

  const retries = canTryAgain ? findUndecidedStops(blueprint) : [];
  for (const { state, program } of retries) {
    const tag = getTryAgainTag(program);
    transitions.push({
      from: classOf(state),
      tag,
      to: classOf(state),
      triggers: makeInvocation(program),
    });
    reducers[tag] = ({ state }: Scope) => state;
  }
  const incoming = Core.MessageGroup.make(
    ...group(
      blueprint.messages
        .map(({ name }) => name)
        .filter((name) => name !== start?.name && !isFromProgram(blueprint, name)),
    ).messages,
    ...[...new Set(retries.map(({ program }) => program))].map((program) =>
      Core.Message.make(getTryAgainTag(program)),
    ),
  );

  /** The ends that answer the chart that started this one, each with what it says. */
  const answers = new Map(
    blueprint.states.flatMap(({ id, name, fields }) => {
      const answer = own?.contract.outgoing?.messages.find(
        ({ type }) => type === getAnswerName(name),
      );
      return answer && isEnd(blueprint, id) ? [[classOf(id), { answer, fields }] as const] : [];
    }),
  );
  const emit = (state: unknown) => {
    const end = answers.get(Core.stateConstructor(state) as Core.State);
    if (!end) return undefined;
    const held = state as Readonly<Record<string, unknown>>;
    const data = Object.fromEntries(end.fields.map(({ name }) => [name, held[name]]));
    const isEmpty = end.answer.payload === Schema.Void;
    return { tag: end.answer.type, payload: isEmpty ? undefined : data };
  };

  const contract = own
    ? Core.Program()(own.name, {
        ...(own.contract.input && { input: own.contract.input }),
        ...(own.contract.outgoing && { outgoing: own.contract.outgoing }),
        incoming,
      } as never)
    : Core.Actor()(blueprint.name, { incoming });
  const chart = contract.statechart({
    state: root,
    transitions,
    ...(start && { start: start.name }),
  } as never);

  return chart.implement({
    reducers,
    ...(own && { emit }),
    programs: Object.fromEntries(
      blueprint.programs.map(({ name }) => [
        name,
        implementProgram(name, contracts.get(name)!.definition as ProgramContract),
      ]),
    ),
  } as never) as Core.Statechart;
}

/** The steps that stay where they are, with nobody at work, when a program of theirs stops. */
const findUndecidedStops = (blueprint: Blueprint) => {
  const found = blueprint.transitions.flatMap(({ from, on, branches }) =>
    on.type === "stop" &&
    getProgramsOf(blueprint, from).some(({ name }) => name === on.program) &&
    branches.some(({ to, starts }) => to === from && starts === undefined)
      ? [{ state: from, program: on.program }]
      : [],
  );
  return found.filter(
    ({ state, program }, index) =>
      found.findIndex((one) => one.state === state && one.program === program) === index,
  );
};

// The expressions are the author's own code, run in the author's own browser.
function parseExpression(expression: string): (scope: Scope) => unknown {
  try {
    const run = new Function("state", "payload", `"use strict"; return (${expression});`);
    return ({ state, payload }) => run(state, payload);
  } catch (cause) {
    throw new Error(`"${expression}" isn't a valid expression.`, { cause });
  }
}

/** The chart of a drawing for its author's browser, also of one that isn't finished. */
export const compileBlueprint = (
  blueprint: Blueprint,
  implementProgram: (name: string) => unknown = () => undefined,
  getAnswer: (question: string) => string | undefined = () => undefined,
) => compileChart(blueprint, { implementProgram, getAnswer, parseExpression });
