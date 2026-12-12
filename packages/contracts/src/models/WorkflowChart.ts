import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as DateTime from "effect/DateTime";
import { initialTransition, setup, transition } from "xstate";

import { acceptsValue, type Program } from "./Program.ts";
import { checkValue } from "./Protocol.ts";
import { restoreSnapshot, snapshotOf } from "./Statechart.ts";
import {
  type Binding,
  type WorkflowChart,
  WorkflowMessage,
  type WorkflowState,
  type WorkflowTransition,
} from "./WorkflowDefinition.ts";
import {
  Step,
  type StepDefinition,
  type Ticket,
  type WorkflowVersion,
  putTicketStep,
  stepNodes,
  ancestorSteps,
  ownFields,
  isLive,
  isActionable,
  recordReviewsOf,
} from "./Workflow.ts";

type Views = ReadonlyArray<StepDefinition>;

/** The editor's shorthand for a sequence with concurrent subviews. */
export const defaultChart = (views: Views): WorkflowChart | undefined => {
  if (views.length === 0) return undefined;
  const states: WorkflowState[] = stepNodes(views).map(({ step, parentId }) => ({
    viewId: step.id,
    transitions: [
      {
        on: "complete",
        target: parentId === null ? (views[views.indexOf(step) + 1]?.id ?? null) : null,
      },
    ],
  }));
  return { initial: views[0]!.id, states: [states[0]!, ...states.slice(1)] };
};

const regionsOf = (state: WorkflowState, view: StepDefinition) =>
  state.regions ?? view.subSteps.map(({ id }) => [id] as const);

export const readBinding = (
  binding: Binding | undefined,
  step: Step,
  message = step.message,
): Schema.Json => {
  if (!binding) return null;
  if ("value" in binding) return binding.value;
  const get = (key: string) =>
    Object.hasOwn(step.values, key) ? (step.values[key] ?? null) : null;
  if ("field" in binding) return get(binding.field);
  if ("fields" in binding)
    return Object.fromEntries(
      Object.entries(binding.fields).map(([name, key]) => [name, get(key)]),
    );
  return message?.data ?? null;
};

/** A view sees its own calls and only the spawned programs it explicitly addresses. */
export const callsFor = (version: WorkflowVersion, ticket: Ticket, step: Step) => {
  const calls = new Map(Object.entries(step.programCalls ?? {}));
  const state = version.chart?.states.find(({ viewId }) => viewId === step.stepDefinitionId);
  for (const { on, send, stop } of state?.transitions ?? []) {
    for (const slot of [
      stop,
      send?.slot,
      typeof on === "object" && "slot" in on ? on.slot : undefined,
    ]) {
      if (!slot || calls.has(slot)) continue;
      const source = version.chart?.states.find(({ programs }) =>
        programs?.some((program) => program.slot === slot && program.isSpawned),
      );
      if (!source) continue;
      const id = ticket.steps.findLast(
        (visit) =>
          visit.stepDefinitionId === source.viewId && Object.hasOwn(visit.programCalls ?? {}, slot),
      )?.programCalls?.[slot];
      if (id) calls.set(slot, id);
    }
  }
  return [...calls.values()];
};

/** A view belongs to just one region. Parallel siblings cannot jump into each other's regions. */
export const chartProblem = (chart: WorkflowChart, views: Views): string | null => {
  const nodes = stepNodes(views);
  const known = new Map(nodes.map(({ step }) => [step.id, step]));
  if (!views.some(({ id }) => id === chart.initial)) return "Choose a top-level initial view.";
  if (views[0]?.providedInputs.length && views[0].id !== chart.initial)
    return "The view with starting inputs must be initial.";
  if (
    new Set(chart.states.map(({ viewId }) => viewId)).size !== nodes.length ||
    chart.states.length !== nodes.length
  )
    return "Give each view one state.";
  const paths = new Map<string, Map<string, number>>();
  for (const { step, parentId } of nodes) {
    const state = chart.states.find(({ viewId }) => step.id === viewId);
    if (!state) return "A state refers to a missing view.";
    const regions = regionsOf(state, step);
    const children = regions.flat();
    if (
      new Set(children).size !== children.length ||
      children.length !== step.subSteps.length ||
      step.subSteps.some(({ id }) => !children.includes(id))
    )
      return "Place each nested view in exactly one region of its parent.";
    const path = new Map(parentId === null ? [] : paths.get(parentId));
    if (parentId !== null) {
      const parent = chart.states.find(({ viewId }) => viewId === parentId)!;
      path.set(
        parentId,
        regionsOf(parent, known.get(parentId)!).findIndex((region) => region.includes(step.id)),
      );
    }
    paths.set(step.id, path);
  }
  const spawned = chart.states.flatMap(
    (state) => state.programs?.filter((program) => program.isSpawned).map(({ slot }) => slot) ?? [],
  );
  const shared = new Set(spawned);
  if (shared.size !== spawned.length) return "Give each spawned program a unique ticket slot.";
  for (const { viewId, transitions, programs = [], automations = [] } of chart.states) {
    const view = known.get(viewId)!;
    const fields = new Set(ownFields(view).map((field) => field.id));
    const valid = (source: Binding | undefined) =>
      !source ||
      ("field" in source
        ? fields.has(source.field)
        : !("fields" in source) || Object.values(source.fields).every((key) => fields.has(key)));
    if (programs.some((program) => !valid(program.input)))
      return "Choose program inputs from this view.";
    const slots = new Set([
      ...shared,
      ...programs.filter((program) => !program.isSpawned).map(({ slot }) => slot),
    ]);
    if (
      slots.size !== shared.size + programs.filter((program) => !program.isSpawned).length ||
      view.automationIds.some((id) => slots.has(id))
    )
      return "Child slots must be distinct.";
    if (
      new Set(automations.map(({ automationId }) => automationId)).size !== automations.length ||
      automations.some(({ automationId }) => !view.automationIds.includes(automationId))
    )
      return "Choose an attached automation once per view.";
    if (transitions.filter(({ on }) => on === "joined").length > 1)
      return "Give the join one unconditional target.";
    for (const { on, target, history, send, stop, guard } of transitions) {
      if (stop && (!slots.has(stop) || on === "joined" || send))
        return "Choose one program to stop on this event.";
      if (guard && "property" in guard && typeof on === "string")
        return "Test message properties only on messages and child replies.";
      if (target != null) {
        const path = paths.get(target);
        if (!path) return "Choose an existing transition target.";
        for (const [parent, region] of paths.get(viewId)!) {
          if (path.has(parent) && path.get(parent) !== region)
            return "A transition cannot cross parallel regions.";
        }
      }
      if (target && paths.get(target)?.has(viewId) && (on === "complete" || on === "joined"))
        return "Enter nested views through their region.";
      if (history && target == null) return "Choose a state to resume.";
      if (on === "complete" && target === undefined) return "Completion must leave its view.";
      if (on === "joined" && (guard || target === undefined))
        return "Give the join one unconditional target.";
      if (on === "joined" && history && target === viewId)
        return "A finished region cannot immediately resume its own history.";
      if (on === "joined" && !view.subSteps.length) return "A join needs nested views.";
      if (guard && "field" in guard && !fields.has(guard.field))
        return "Choose a field of this view.";
      if (
        typeof on === "object" &&
        "slot" in on &&
        !slots.has(on.slot) &&
        !view.automationIds.some((id) => id === on.slot)
      )
        return "Choose a child slot of this state.";
      if (send && (on === "joined" || !slots.has(send.slot) || !valid(send.data)))
        return "Send a message from this view to one of its programs.";
    }
  }
  return null;
};

/** Wiring is checked at publication. Dynamic values and grants are checked again at delivery. */
export const protocolProblem = (chart: WorkflowChart, catalog: ReadonlyArray<Program>) => {
  const definitions = new Map(catalog.map((program) => [program.id, program.protocol]));
  const shared = chart.states.flatMap(
    (state) => state.programs?.filter((program) => program.isSpawned) ?? [],
  );
  for (const state of chart.states) {
    const calls = [...shared, ...(state.programs ?? [])];
    for (const call of state.programs ?? []) {
      const protocol = definitions.get(call.programId);
      if (!protocol) return "Choose an available program.";
      if (
        (!call.input || "value" in call.input) &&
        !acceptsValue(protocol.input, call.input?.value ?? null)
      )
        return "The input for " + call.slot + " does not match the program.";
    }
    const protocolFor = (slot: string) =>
      definitions.get(calls.find((call) => call.slot === slot)?.programId ?? "");
    for (const { on, send } of state.transitions) {
      if (send && !Object.hasOwn(protocolFor(send.slot)?.incoming ?? {}, send.event))
        return "The program does not accept " + send.event + ".";
      if (
        typeof on === "object" &&
        "emitted" in on &&
        !Object.hasOwn(protocolFor(on.slot)?.outgoing ?? {}, on.emitted)
      )
        return "The program does not emit " + on.emitted + ".";
    }
  }
  return null;
};

const reply = { slot: Schema.String, message: WorkflowMessage, isOutcome: Schema.Boolean };
export const TicketEvent = Schema.Union([
  Schema.Struct({ verb: Schema.Literal("start") }),
  Schema.Struct({ verb: Schema.Literal("cancel"), reason: Schema.UndefinedOr(Schema.String) }),
  Schema.Struct({
    verb: Schema.Literals([
      "changed",
      "confirmed",
      "calculated",
      "recorded",
      "assigned",
      "complete",
      "unblock",
      "run",
      "stop",
    ]),
    step: Step,
  }),
  Schema.Struct({ verb: Schema.Literal("block"), step: Step, reason: Schema.String }),
  Schema.Struct({ verb: Schema.Literal("message"), step: Step, message: WorkflowMessage }),
  Schema.Struct({ verb: Schema.Literal("child"), step: Step, ...reply }),
  Schema.Struct({ verb: Schema.Literal("spawned"), ...reply }),
]);
export type TicketEvent = typeof TicketEvent.Type;

type Action = {
  readonly type: "enter" | "leave" | "complete" | "accept" | "block" | "unblock" | "tryComplete";
  readonly viewId: string;
  readonly send?: WorkflowTransition["send"];
  readonly stop?: WorkflowTransition["stop"];
};
// XState resolves a participant message from the addressed view outwards. A parallel
// sibling cannot consume a message intended for a different review.
const messageScope = (ticket: Ticket, step: Step) =>
  [step, ...ancestorSteps(ticket, step)].filter(isActionable);
type Frame = { type: string; input: TicketEvent; scope: ReadonlyArray<Step> };
const machine = setup({
  types: {} as { events: Frame },
  actions: { apply: (_frame, _action: Action) => {} },
});
type State = Parameters<typeof machine.createStateConfig>[0];

const matches = ({ on, guard }: WorkflowTransition, input: TicketEvent, step: Step) => {
  if (typeof on === "object") {
    if ("message" in on) {
      if (
        input.verb !== "message" ||
        on.message !== input.message.type ||
        (on.schema && !Result.isSuccess(checkValue(on.schema, input.message.data)))
      )
        return false;
    } else if (
      (input.verb !== "child" && input.verb !== "spawned") ||
      input.slot !== on.slot ||
      ("outcome" in on
        ? !input.isOutcome || on.outcome !== input.message.type
        : input.isOutcome || on.emitted !== input.message.type)
    )
      return false;
  }
  if (!guard) return true;
  if ("field" in guard) return Equal.equals(step.values[guard.field], guard.equals);
  const data = "message" in input ? input.message.data : null;
  return (
    !!data &&
    typeof data === "object" &&
    Object.hasOwn(data, guard.property) &&
    Equal.equals((data as Record<string, Schema.Json>)[guard.property], guard.equals)
  );
};

/** Use stable internal keys. View ids are user data and can contain XState path delimiters. */
const compile = (views: Views, chart: WorkflowChart) => {
  const nodes = stepNodes(views);
  const keys = new Map(nodes.map(({ step }, index) => [step.id, "v" + index]));
  const keyOf = (id: string) => keys.get(id)!;
  const stateOf = (id: string) => chart.states.find(({ viewId }) => viewId === id)!;
  const stateFor = (view: StepDefinition, end: string): State => {
    const viewId = view.id;
    const key = keyOf(viewId);
    const state = stateOf(viewId);
    const apply = (type: Action["type"], edge?: WorkflowTransition) => ({
      type: "apply" as const,
      params: { type, viewId, send: edge?.send, stop: edge?.stop },
    });
    const edges = (verb: string) =>
      state.transitions
        .filter(
          ({ on }) =>
            (typeof on === "string" ? on : "message" in on ? "message" : "child") === verb,
        )
        .map((edge) => ({
          ...(edge.target === undefined
            ? {}
            : {
                target:
                  edge.target === null
                    ? end
                    : "#" + keyOf(edge.target) + (edge.history ? ".memory" : ""),
                reenter: true,
              }),
          guard: ({ event }: { event: Frame }) => {
            const step = event.scope.find((visit) => visit.stepDefinitionId === viewId);
            return step !== undefined && matches(edge, event.input, step);
          },
          actions: [
            apply(
              verb === "complete" || verb === "joined" || edge.target === null
                ? "complete"
                : "accept",
              edge,
            ),
          ],
        }));
    const regions = regionsOf(state, view);
    const parts: State = {
      type: "parallel",
      states: Object.fromEntries(
        regions.map((region, index) => {
          const done = key + "r" + index;
          return [
            "r" + index,
            {
              initial: keyOf(region[0]),
              states: {
                ...Object.fromEntries(
                  region.map((id) => [
                    keyOf(id),
                    stateFor(
                      view.subSteps.find((child) => child.id === id)!,
                      "#" + done,
                    ),
                  ]),
                ),
                done: { id: done, type: "final" },
              },
            },
          ];
        }),
      ),
      onDone: edges("joined").map(({ target, actions }) => ({
        target: target!,
        actions,
        reenter: true,
      })),
    };
    const accepted = { actions: apply("accept") };
    const working: State = {
      id: key + "work",
      on: {
        spawned: edges("child"),
        [key + ":complete"]: edges("complete"),
        [key + ":block"]: { target: "#" + key + "blocked", actions: apply("block") },
        [key + ":run"]: accepted,
        [key + ":stop"]: accepted,
        [key + ":recorded"]: accepted,
        [key + ":confirmed"]: [
          ...edges("confirmed"),
          ...(view.isDoneWhenApproved
            ? [
                {
                  guard: ({ event }: { event: Frame }) =>
                    event.input.verb === "confirmed" &&
                    recordReviewsOf(view.fields, event.input.step).every(({ entries }) =>
                      entries.every(({ isConfirmed }) => isConfirmed),
                    ),
                  actions: apply("tryComplete"),
                },
              ]
            : []),
          accepted,
        ],
        ...Object.fromEntries(
          ["changed", "calculated", "child"].map((verb) => [
            key + ":" + verb,
            [...edges(verb), accepted],
          ]),
        ),
      },
    };
    return {
      id: key,
      initial: "active",
      on: { message: edges("message") },
      entry: apply("enter"),
      exit: apply("leave"),
      states: {
        memory: { type: "history", history: "deep" },
        active: {
          type: "parallel",
          states: {
            self: {
              initial: "working",
              states: {
                working,
                blocked: {
                  id: key + "blocked",
                  tags: key + "blocked",
                  on: {
                    [key + ":unblock"]: { target: "#" + key + "work", actions: apply("unblock") },
                  },
                },
              },
            },
            ...(regions.length ? { parts } : {}),
          },
        },
      },
    };
  };
  return {
    keyOf,
    logic: machine.createMachine({
      id: "ticket",
      initial: "open",
      states: {
        open: {
          initial: keyOf(chart.initial),
          on: {
            cancel: "#cancelled",
            assigned: { actions: { type: "apply", params: { type: "accept", viewId: "" } } },
          },
          states: Object.fromEntries(
            views.map((view) => [keyOf(view.id), stateFor(view, "#done")]),
          ),
        },
        done: { id: "done", type: "final" },
        cancelled: { id: "cancelled", type: "final" },
      },
    }),
  };
};

const machines = new WeakMap<WorkflowVersion, ReturnType<typeof compile>>();
const machineOf = (version: WorkflowVersion) => {
  const cached = machines.get(version);
  if (cached) return cached;
  const compiled = compile(version.steps, version.chart ?? defaultChart(version.steps)!);
  machines.set(version, compiled);
  return compiled;
};

/** A transition never reads the clock or storage. The host supplies facts and commits its effects. */
export const advanceTicket = (
  version: WorkflowVersion,
  ticket: Ticket,
  snapshot: string | null,
  input: TicketEvent,
) => {
  if ((input.verb === "start") !== (snapshot === null) || ticket.status.type !== "open")
    return null;
  const { logic, keyOf } = machineOf(version);
  if ("step" in input && input.verb !== "assigned") {
    const current = ticket.steps.findLast(
      (step) => step.stepDefinitionId === input.step.stepDefinitionId,
    );
    if (current?.id !== input.step.id || !isLive(current)) return null;
  }
  if (input.verb === "message" && !isActionable(input.step)) return null;
  const scope =
    input.verb === "spawned"
      ? ticket.steps.filter(isActionable)
      : input.verb === "message"
        ? messageScope(ticket, input.step)
        : "step" in input
          ? [input.step]
          : [];
  const type =
    "step" in input && input.verb !== "assigned" && input.verb !== "message"
      ? keyOf(input.step.stepDefinitionId) + ":" + input.verb
      : input.verb;
  const [next, actions] =
    input.verb === "start"
      ? initialTransition(logic)
      : transition(logic, restoreSnapshot(logic, snapshot!), { type, input, scope });
  if (!actions.length && input.verb !== "start") return null;
  const changes = actions.flatMap((action: { type: string; params: Action }) =>
    action.type === "apply" ? [action.params] : [],
  );
  const status: Ticket["status"] =
    next.value === "done"
      ? { type: "done" }
      : next.value === "cancelled"
        ? {
            type: "cancelled",
            ...(input.verb === "cancel" && input.reason ? { reason: input.reason } : {}),
          }
        : { type: "open" };
  const entered = changes
    .filter((change) => change.type === "enter")
    .map(({ viewId }) => {
      const previous = ticket.steps.findLast((step) => step.stepDefinitionId === viewId)?.status;
      const blockedReason =
        previous?.type === "left"
          ? previous.blockedReason
          : previous?.type === "blocked"
            ? previous.reason
            : undefined;
      return {
        viewId,
        blockedReason: next.hasTag(keyOf(viewId) + "blocked") ? blockedReason : undefined,
      };
    });
  const completed = new Set(
    changes.filter((change) => change.type === "complete").map((change) => change.viewId),
  );
  // Resolve a visit once, before a self-transition can enter the same view again.
  const exits = new Map<string, "leave" | "block">();
  for (const { type, viewId } of changes) {
    if (type !== "leave" && type !== "block") continue;
    const visit = ticket.steps.findLast((step) => step.stepDefinitionId === viewId);
    if (visit && isLive(visit)) exits.set(visit.id, type);
  }
  // Check the source configuration. Closing a parent would otherwise mark unfinished children as left.
  const unfinished = ticket.steps.some(
    (step) =>
      isLive(step) &&
      completed.has(step.stepDefinitionId) &&
      (!isActionable(step) ||
        ticket.steps.some(
          (child) =>
            child.parentStepId === step.id &&
            isLive(child) &&
            !completed.has(child.stepDefinitionId),
        )),
  );
  return {
    snapshot: snapshotOf(logic, next),
    commands: changes.flatMap(({ send, stop, viewId }) => {
      const slot = send?.slot ?? stop;
      if (!slot) return [];
      const source = scope.find((step) => step.stepDefinitionId === viewId)!;
      const event = send
        ? {
            type: send.event,
            data: readBinding(
              send.data,
              source,
              "message" in input ? input.message : source.message,
            ),
          }
        : null;
      return [{ stepId: source.id, slot, event }];
    }),
    changes,
    exits,
    entered,
    status,
    completed,
    refusal: unfinished ? ("step_incomplete" as const) : null,
  };
};

export type TicketTurn = NonNullable<ReturnType<typeof advanceTicket>>;

/** Project the chart's exits and in-place updates into visits. Re-entry always gets a new id. */
export const applyTicketEvent = (
  ticket: Ticket,
  input: TicketEvent,
  turn: TicketTurn,
  at: DateTime.Utc,
): Ticket => {
  if ("step" in input) {
    const step = input.step;
    ticket = putTicketStep(ticket, "message" in input ? { ...step, message: input.message } : step);
  }
  return {
    ...ticket,
    status: turn.status,
    steps: ticket.steps.map((step): Step => {
      if (!isLive(step) || input.verb === "cancel") return step;
      const exit = turn.exits.get(step.id);
      if (turn.completed.has(step.stepDefinitionId))
        return { ...step, status: { type: "completed", at } };
      if (exit === "leave")
        return {
          ...step,
          status: {
            type: "left",
            at,
            ...(step.status.type === "blocked" ? { blockedReason: step.status.reason } : {}),
          },
        };
      if (exit === "block" && input.verb === "block")
        return { ...step, status: { type: "blocked", at, reason: input.reason.trim() } };
      if (input.verb === "unblock" && step.id === input.step.id)
        return { ...step, status: { type: "working", at } };
      return step;
    }),
  };
};

/** What the current field values allow the participant to attempt. Message data is checked on send. */
export const operationsFor = (version: WorkflowVersion, ticket: Ticket, step: Step) => {
  const available = (source: Step) =>
    version.chart?.states
      .find((state) => state.viewId === source.stepDefinitionId)
      ?.transitions.filter(
        ({ guard }) =>
          !guard || !("field" in guard) || Equal.equals(source.values[guard.field], guard.equals),
      );
  const messages = messageScope(ticket, step).flatMap(
    (source) =>
      available(source)?.flatMap(({ on }) =>
        typeof on === "object" && "message" in on ? [on.message] : [],
      ) ?? [],
  );
  return {
    messages: [...new Set(messages)],
    canComplete: available(step)?.some(({ on }) => on === "complete") ?? true,
  };
};

/** A benchmark creates a fresh execution starting at the recorded view, without running entry effects. */
export const replaySnapshot = (version: WorkflowVersion, ticket: Ticket) => {
  const { logic, keyOf } = machineOf(version);
  const root = ticket.steps.findLast((visit) => visit.parentStepId === null)!;
  return snapshotOf(
    logic,
    logic.resolveState({ value: { open: keyOf(root.stepDefinitionId) }, context: {} }),
  );
};
