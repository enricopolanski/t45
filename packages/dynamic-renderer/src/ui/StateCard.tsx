import { Handle, type Node, type NodeProps, Position, useUpdateNodeInternals } from "@xyflow/react";
import * as Duration from "effect/Duration";
import { FlagIcon, PlusIcon, TimerIcon, WorkflowIcon, ZapIcon } from "lucide-react";
import { useEffect, useState } from "react";

import type { BlueprintProgram, BlueprintState, Pin, Trigger } from "../model/blueprint.ts";
import type { ActorView } from "../run/trace.ts";
import { FIELD_ROW, HEADER, PIN_ROW } from "./geometry.ts";

/** The pin that starts a transition with a new message. */
export const NEW_PIN = "+";

export type StateNode = Node<{
  readonly state: BlueprintState;
  readonly exits: readonly Pin[];
  readonly programs: readonly {
    readonly program: BlueprintProgram;
    readonly pins: readonly Pin[];
  }[];
  readonly isInitial: boolean;
  readonly isEditable: boolean;
  readonly hasProblem: boolean;
  /** How the actor stands, when it is in this state in the frame on screen. */
  readonly view: ActorView | undefined;
  readonly isAroundActive: boolean;
  /** Whether the run is still going and the frame on screen is its latest. */
  readonly isLive: boolean;
  /** Whether the run is over and the frame on screen is its last. */
  readonly hasStopped: boolean;
  readonly onSend: (message: string) => void;
  /** Opens the child chart a program runs, for programs that are charts. */
  readonly onOpenProgram: (program: string) => (() => void) | undefined;
}>;

const describePin = (on: Trigger, childName: string) => {
  switch (on.type) {
    case "message":
      return on.message;
    case "outcome":
      return on.outcome;
    case "failure":
      return "fails";
    case "completion":
      return childName;
  }
};

const pinColor = (on: Trigger) =>
  on.type === "failure" ? "text-fail" : on.type === "message" ? "text-wire" : "text-program";

function PinShape({ isFilled }: { readonly isFilled: boolean }) {
  return (
    <svg viewBox="0 0 14 14" className="pointer-events-none size-3.5" aria-hidden>
      <path
        d="M2 2.5h5.5L12.5 7 7.5 11.5H2z"
        strokeLinejoin="round"
        strokeWidth={1.5}
        stroke="currentColor"
        fill={isFilled ? "currentColor" : "none"}
      />
    </svg>
  );
}

const handleClass =
  "top-1/2! size-3.5! min-h-0! min-w-0! transform-none! -translate-y-1/2 rounded-none! border-0! bg-transparent!";

/** Fills while a delayed message waits. It starts where the timer already is. */
function Countdown({ after, enteredAt }: { readonly after: string; readonly enteredAt: number }) {
  const [elapsed] = useState(() => Date.now() - enteredAt);
  return (
    <span
      className="absolute inset-y-1 right-5 left-2 origin-left animate-elapse rounded-sm bg-live/25"
      style={{
        animationDuration: `${Duration.toMillis(after as Duration.Input)}ms`,
        animationDelay: `${-elapsed}ms`,
      }}
    />
  );
}

function PinRow({ pin, data }: { readonly pin: Pin; readonly data: StateNode["data"] }) {
  const { on, tag, isConnected } = pin;
  const { view, isLive, isEditable, onSend } = data;
  const isTaken = view !== undefined;
  const label = describePin(on, tag.split(".").at(-1) ?? tag);
  const canSend = isLive && isTaken && on.type === "message";
  return (
    <div
      className={`relative flex items-center justify-end gap-2 pr-5.5 pl-3 ${pinColor(on)}`}
      style={{ height: PIN_ROW }}
    >
      {on.type === "message" && on.after !== undefined ? (
        <>
          {isLive && view ? (
            <Countdown key={view.enteredAt} after={on.after} enteredAt={view.enteredAt} />
          ) : null}
          <span className="relative flex items-center gap-1 text-[11px] text-dim">
            <TimerIcon className="size-3" aria-hidden />
            {on.after}
          </span>
        </>
      ) : null}
      {canSend ? (
        <button
          type="button"
          className="nodrag relative max-w-full truncate rounded-sm bg-live/15 px-1.5 font-mono text-xs leading-5 text-live hover:bg-live hover:text-black"
          onClick={(event) => {
            event.stopPropagation();
            onSend(on.message);
          }}
        >
          {label}
        </button>
      ) : (
        <span className="relative truncate font-mono text-xs">{label}</span>
      )}
      <Handle
        id={tag}
        type="source"
        position={Position.Right}
        isConnectable={isEditable}
        className={`${handleClass} right-0.5!`}
      >
        <PinShape isFilled={isConnected} />
      </Handle>
    </div>
  );
}

const statusLabels = {
  running: "running",
  succeeded: "done",
  failed: "failed",
  interrupted: "interrupted",
} as const;

export function StateCard({ id, data, selected }: NodeProps<StateNode>) {
  const {
    state,
    exits,
    programs,
    isInitial,
    isEditable,
    hasProblem,
    view,
    isAroundActive,
    hasStopped,
    onOpenProgram,
  } = data;
  const isCompound = state.initial !== undefined;
  const pins = [...exits, ...programs.flatMap(({ pins }) => pins)].map(({ tag }) => tag).join(" ");
  const updateNodeInternals = useUpdateNodeInternals();
  // Pins can move without the card changing size, and React Flow only measures on resize.
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- new pins are the trigger
  useEffect(() => updateNodeInternals(id), [id, pins, updateNodeInternals]);

  const header = isInitial
    ? "from-start"
    : state.isFinal
      ? "from-final"
      : isCompound
        ? "from-raised"
        : "from-state";
  const ring = view
    ? "border-live shadow-[0_0_0_1px_var(--color-live),0_0_28px_-4px_var(--color-live)]"
    : selected
      ? "border-ink shadow-[0_0_0_1px_var(--color-ink)]"
      : hasProblem
        ? "border-fail"
        : isAroundActive
          ? "border-live/60"
          : "border-black shadow-[0_3px_10px_rgb(0_0_0/45%)]";

  return (
    <div
      className={`group h-full w-full overflow-hidden rounded-lg border transition-[border-color,box-shadow] duration-200 ${ring} ${
        isCompound ? "bg-white/3" : "bg-[#101318]/95"
      }`}
      data-active={view !== undefined}
    >
      <header
        className={`relative flex items-center gap-2 bg-linear-to-r to-transparent pr-3 pl-5.5 ${header}`}
        style={{ height: HEADER }}
      >
        <Handle
          id="in"
          type="target"
          position={Position.Left}
          isConnectable={isEditable}
          className={`${handleClass} left-0.5! text-wire`}
        >
          <PinShape isFilled={!isInitial} />
        </Handle>
        <span className="truncate text-sm font-semibold">{state.name}</span>
        {isInitial ? <span className="ml-auto text-[11px] text-ink/80">start</span> : null}
        {state.isFinal ? (
          <FlagIcon className="ml-auto size-3.5 shrink-0 text-ink/80" aria-label="Final state" />
        ) : null}
      </header>
      {state.fields.length > 0 ? (
        <dl className="border-b border-white/6 px-3 py-1.5 text-xs">
          {state.fields.map(({ name, type }) => (
            <div key={name} className="flex items-center gap-2" style={{ height: FIELD_ROW }}>
              <dt className="text-dim">{name}</dt>
              <dd className={`ml-auto truncate font-mono ${view ? "text-live" : "text-dim/70"}`}>
                {view ? formatField(view.value, name) : type}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="py-1">
        {exits.map((pin) => (
          <PinRow key={pin.tag} pin={pin} data={data} />
        ))}
        {programs.map(({ program, pins }) => {
          const known = view?.program?.name === program.name ? view.program.status : undefined;
          // A child chart doesn't report that its actor was stopped.
          const status = known === "running" && hasStopped ? "interrupted" : known;
          const open = onOpenProgram(program.name);
          const Icon = open ? WorkflowIcon : ZapIcon;
          return (
            <div key={program.name}>
              <div
                className={`flex items-center gap-1.5 bg-program/20 px-3 text-xs ${
                  status === "running"
                    ? "animate-busy bg-[repeating-linear-gradient(115deg,transparent_0_8px,rgb(255_157_43/22%)_8px_16px)] bg-size-[24px_100%]"
                    : ""
                }`}
                style={{ height: PIN_ROW }}
              >
                <Icon className="size-3.5 shrink-0 text-program" aria-hidden />
                {open ? (
                  <button
                    type="button"
                    className="nodrag truncate font-semibold underline decoration-program underline-offset-3 hover:text-program"
                    onClick={open}
                  >
                    {program.name}
                  </button>
                ) : (
                  <span className="truncate font-semibold">{program.name}</span>
                )}
                {status ? (
                  <span className={`ml-auto ${status === "failed" ? "text-fail" : "text-live"}`}>
                    {statusLabels[status]}
                  </span>
                ) : (
                  <span className="ml-auto text-dim">program</span>
                )}
              </div>
              {pins.map((pin) => (
                <PinRow key={pin.tag} pin={pin} data={data} />
              ))}
            </div>
          );
        })}
        {isEditable && !isCompound && !state.isFinal ? (
          <div
            className="relative flex items-center justify-end gap-1 pr-5.5 text-xs text-dim"
            style={{ height: PIN_ROW }}
          >
            <span className={exits.length > 0 ? "opacity-0 group-hover:opacity-100" : ""}>
              drag to connect
            </span>
            <Handle
              id={NEW_PIN}
              type="source"
              position={Position.Right}
              className={`${handleClass} right-0.5! text-dim hover:text-live`}
            >
              <PlusIcon className="pointer-events-none size-3.5" aria-hidden />
            </Handle>
          </div>
        ) : null}
      </div>
    </div>
  );
}

const formatField = (value: unknown, name: string) => {
  const field = (value as Readonly<Record<string, unknown>>)[name];
  return typeof field === "string" ? field : (JSON.stringify(field) ?? "—");
};
