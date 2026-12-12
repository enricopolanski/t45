import { Actor, Call, Fn } from "shem";
import type { Wire } from "shem/provider";
import { openActor } from "./ActorHost.ts";
import * as Schema from "effect/Schema";
import { AutomationId } from "@t45/contracts/models/Automation";

const Phase = Schema.Struct({ automationId: AutomationId, phase: Schema.Int });
const Outcome = Schema.Struct({
  ...Phase.fields,
  status: Schema.Literals(["completed", "stopped", "failed"]),
  hasNext: Schema.Boolean,
});
const RunPhase = Fn.define("runPhase", { argument: Phase, result: Outcome });
const Joined = Fn.define("joined", {});
const Visit = Actor.define("visit", {
  make: { stepId: Schema.String },
  methods: {
    run: { argument: { automationId: AutomationId, entries: Schema.Array(AutomationId) } },
    abandon: { argument: { handle: Schema.String } },
  },
});

/** One call per running phase. The actor remembers the entry runs still owed a successful end. */
const visit = Actor.implement(Visit)({
  state: Schema.Struct({ remaining: Schema.Array(AutomationId), hasStarted: Schema.Boolean }),
  calls: { phase: Call.many(RunPhase), joined: Call.many(Joined) },
  methods: {
    run: ({ argument: { automationId, entries }, state, request }) => {
      const remaining = new Set(state.hasStarted ? state.remaining : entries);
      if (entries.includes(automationId)) remaining.add(automationId);
      return {
        state: { remaining: [...remaining], hasStarted: true },
        do: [request.phase({ automationId, phase: 1 })],
      };
    },
    abandon: ({ argument, calls, interrupt }) => {
      const call = calls.phase[argument.handle];
      return call ? [interrupt(call)] : [];
    },
  },
  on: {
    start: () => ({ state: { remaining: [], hasStarted: false } }),
    response: {
      phase: ({ state, response, request, trigger }) => {
        if (response._tag !== "Success") return [];
        const { automationId, phase, status, hasNext } = response.value;
        if (status === "completed" && hasNext)
          return [request.phase({ automationId, phase: phase + 1 })];
        if (status !== "completed" || !state.remaining.includes(automationId)) return [];
        const remaining = state.remaining.filter((id) => id !== automationId);
        return {
          state: { ...state, remaining },
          do: remaining.length === 0 ? [trigger.joined()] : [],
        };
      },
      joined: () => [],
    },
  },
});

const decodePhase = Schema.decodeUnknownSync(Phase);
const commandsOf = (sent: ReadonlyArray<Wire>) => {
  const phase = sent.find((wire) => wire.t === "call" && wire.name === "runPhase");
  return {
    phase:
      phase?.t === "call" ? { handle: phase.handle, ...decodePhase(phase.argument) } : undefined,
    joined: sent.some((wire) => wire.t === "call" && wire.name === "joined"),
  };
};

export const openAutomation = (stepId: string, saved: string | null | undefined) => {
  const host = openActor(visit, Actor.idFor(Visit)({ stepId }), saved);
  const invoke = (method: "run" | "abandon", argument: unknown) => {
    const handle = stepId + ":" + host.turn();
    return host.receive({
      t: "invoke",
      handle,
      key: handle,
      method,
      argument,
      replyTo: { kind: "void" },
    });
  };
  return {
    run: (automationId: AutomationId, entries: ReadonlyArray<AutomationId>) =>
      commandsOf(invoke("run", { automationId, entries })).phase!,
    abandon: (handle: string) => {
      invoke("abandon", { handle });
    },
    end: (handle: string, value: typeof Outcome.Type) => {
      if (!host.waits(handle)) return null;
      return commandsOf(
        host.receive({ t: "end", handle, toCaller: true, exit: { _tag: "Success", value } }),
      );
    },
    snapshot: host.snapshot,
  };
};
