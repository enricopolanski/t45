import { PlayIcon, SendIcon, SquareIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  type Blueprint,
  type BlueprintMessage,
  type BlueprintProgram,
  findState,
  getOutcomeFields,
  getStatePath,
} from "../model/blueprint.ts";
import { resolveEntry } from "../model/editBlueprint.ts";
import type { ProgramControls } from "../run/startRun.ts";
import { describeError, type Frame, rootActor } from "../run/trace.ts";
import { runChart, type RunView, sendMessage, showFrame, stopRun } from "../store.ts";
import { Button, Section, TextInput } from "./controls.tsx";
import { type Entries, PayloadForm, readFieldEntries, readPayloadEntries } from "./PayloadForm.tsx";

const formatValue = (value: unknown) => {
  if (value instanceof Error) return describeError(value);
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "";
  const { _tag, ...fields } = value as Readonly<Record<string, unknown>>;
  return Object.keys(fields).length === 0 ? "" : JSON.stringify(fields, null, 2);
};

export function getInitialFields(blueprint: Blueprint) {
  const start = blueprint.states.find(({ id }) => id === blueprint.initial);
  return start ? findState(blueprint, resolveEntry(blueprint, start.id)).fields : [];
}

export const START_FORM = "start";

/** Starts the actor. A state with fields needs their values first. */
function StartForm({
  blueprint,
  initial,
  isRestart,
  isBlocked,
}: {
  readonly blueprint: Blueprint;
  readonly initial: Readonly<Record<string, unknown>> | undefined;
  readonly isRestart: boolean;
  readonly isBlocked: boolean;
}) {
  const [entries, setEntries] = useState<Entries>(initial ?? {});
  const fields = getInitialFields(blueprint);
  return (
    <form
      id={START_FORM}
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        runChart(readFieldEntries(fields, entries));
      }}
    >
      <PayloadForm payload={fields} entries={entries} onChange={setEntries} />
      <Button type="submit" tone="primary" disabled={isBlocked}>
        <PlayIcon className="size-3.5 fill-current" /> {isRestart ? "Run again" : "Run"}
      </Button>
      {isBlocked ? <p className="text-dim">Solve the chart's problems to run it.</p> : null}
    </form>
  );
}

function MessageForm({
  message,
  asked,
}: {
  readonly message: BlueprintMessage;
  /** Set when someone picked the message on the canvas, and new for every time they do. */
  readonly asked: object | undefined;
}) {
  const { name, payload } = message;
  const [entries, setEntries] = useState<Entries>({});
  const [refusal, setRefusal] = useState<string>();
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (asked) form.current?.querySelector("input")?.focus();
  }, [asked]);
  return (
    <form
      ref={form}
      className="grid gap-1.5 rounded border border-line bg-raised/40 p-1.5"
      onSubmit={async (event) => {
        event.preventDefault();
        setRefusal(await sendMessage(name, readPayloadEntries(payload, entries)));
      }}
    >
      <div className="flex items-center justify-between gap-2 pl-1">
        <span className="truncate font-mono text-xs">{name}</span>
        <Button type="submit" aria-label={`Send ${name}`}>
          <SendIcon className="size-3.5 text-live" /> Send
        </Button>
      </div>
      <PayloadForm payload={payload} entries={entries} onChange={setEntries} />
      {refusal === undefined ? null : <p className="text-fail">{refusal}</p>}
    </form>
  );
}

/** Plays the part of a program that has no code yet. */
function ProgramForm({
  blueprint,
  program,
  controls,
}: {
  readonly blueprint: Blueprint;
  readonly program: BlueprintProgram;
  readonly controls: ProgramControls;
}) {
  const [entries, setEntries] = useState<Readonly<Record<string, Entries>>>({});
  const [reason, setReason] = useState("");
  const renderForm = (
    key: string,
    payload: BlueprintMessage["payload"],
    label: string,
    act: (value: unknown) => void,
  ) => (
    <form
      key={key}
      className="grid gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        act(readPayloadEntries(payload, entries[key] ?? {}));
      }}
    >
      <PayloadForm
        payload={payload}
        entries={entries[key] ?? {}}
        onChange={(next) => setEntries({ ...entries, [key]: next })}
      />
      <Button type="submit" className="justify-start">
        {label}
      </Button>
    </form>
  );
  return (
    <Section title={`${program.name} is running`}>
      <p className="text-dim">It has no code yet. Choose what it does next.</p>
      {program.outcomes.map(({ name }) =>
        renderForm(
          name,
          getOutcomeFields(blueprint, program.name, name),
          `End with ${name}`,
          (fields) => controls.complete(name, (fields ?? {}) as object),
        ),
      )}
      {program.emits.flatMap((name) => {
        const message = blueprint.messages.find((message) => message.name === name);
        return message
          ? renderForm(`send ${name}`, message.payload, `Send ${name}`, (payload) =>
              controls.emit(name, payload),
            )
          : [];
      })}
      {program.canFail ? (
        <form
          className="grid grid-cols-[1fr_auto] gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            controls.fail(reason || `${program.name} failed`);
          }}
        >
          <TextInput
            aria-label="Why it fails"
            placeholder="Why it fails"
            value={reason}
            onChange={({ target }) => setReason(target.value)}
          />
          <Button type="submit" className="text-fail">
            Fail
          </Button>
        </form>
      ) : null}
    </Section>
  );
}

function describeFrame({ event }: Frame) {
  switch (event.type) {
    case "started":
      return { title: `started in ${event.state}`, tone: "text-ink" };
    case "moved":
      return event.isUpdate
        ? { title: `${event.tag} updated ${event.to}`, tone: "text-dim" }
        : { title: `${event.tag} → ${event.to}`, tone: "text-ink" };
    case "ignored":
      return event.forwardedTo === undefined
        ? { title: `${event.tag} ignored`, tone: "text-dim" }
        : { title: `${event.tag} passed to ${event.forwardedTo}`, tone: "text-dim" };
    case "programEnded":
      return {
        title: `${event.program} ${event.status}${event.error === undefined ? "" : `: ${event.error}`}`,
        tone: event.status === "failed" ? "text-fail" : "text-program",
      };
  }
}

function History({ run }: { readonly run: RunView }) {
  const { startedAt, frames, cursor, isFollowing } = run;
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const step = list.current?.querySelector<HTMLElement>('[aria-current="step"]');
    // Scrolling the step into view would move the forms above the list too.
    if (list.current && step)
      list.current.scrollTop = step.offsetTop - list.current.clientHeight / 2;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the frame on screen is the trigger
  }, [cursor]);
  return (
    <Section
      title="History"
      action={
        isFollowing ? null : (
          <Button tone="quiet" className="text-live" onClick={() => showFrame("latest")}>
            Back to now
          </Button>
        )
      }
    >
      <ol ref={list} className="relative max-h-72 overflow-y-auto">
        {frames.map((frame, index) => {
          const { title, tone } = describeFrame(frame);
          const { actor } = frame.event;
          return (
            <li key={frame.number}>
              <button
                type="button"
                aria-current={index === cursor ? "step" : undefined}
                className={`grid w-full grid-cols-[3.25rem_1fr] gap-1 rounded px-1.5 py-1 text-left hover:bg-raised aria-[current]:bg-live/15 ${
                  index > cursor ? "opacity-40" : ""
                }`}
                onClick={() => showFrame(index)}
              >
                <span className="text-dim tabular-nums">
                  {((frame.at - startedAt) / 1000).toFixed(1)} s
                </span>
                <span className={`min-w-0 break-words ${tone}`}>
                  {actor === rootActor ? null : <span className="mr-1 text-program">{actor}</span>}
                  {title}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </Section>
  );
}

export function RunPanel({
  blueprint,
  initial,
  actor,
  run,
  hasProblems,
  askedMessage,
}: {
  /** The running actor's chart, whichever child is on screen. */
  readonly blueprint: Blueprint;
  readonly initial: Readonly<Record<string, unknown>> | undefined;
  /** The actor on screen, whose state the panel shows. */
  readonly actor: string;
  readonly run: RunView | undefined;
  readonly hasProblems: boolean;
  /** A message picked on the canvas that needs a payload first. */
  readonly askedMessage: { readonly name: string } | undefined;
}) {
  const latest = run?.frames.at(-1)?.actors[rootActor];
  const shown = run?.frames[run.cursor]?.actors[actor];
  const state = blueprint.states.find(({ id }) => getStatePath(blueprint, id) === latest?.state);
  const program = blueprint.programs.find(
    ({ name }) => latest?.program?.status === "running" && name === latest.program.name,
  );
  const accepted = new Set([
    ...blueprint.transitions.flatMap(({ from, on }) =>
      on.type === "message" && from === state?.id ? [on.message] : [],
    ),
    ...(program?.accepts ?? []),
  ]);
  const messages = blueprint.messages.filter(({ name }) => accepted.has(name));
  if (!run) {
    return (
      <Section title="Run">
        <StartForm
          blueprint={blueprint}
          initial={initial}
          isRestart={false}
          isBlocked={hasProblems}
        />
      </Section>
    );
  }
  return (
    <>
      <Section
        title={shown?.state ?? "Not started"}
        action={
          run.isActive ? (
            <Button onClick={stopRun}>
              <SquareIcon className="size-3 fill-current" /> Stop
            </Button>
          ) : (
            <span className="text-dim">
              {run.error === undefined ? (state?.isFinal ? "Finished" : "Stopped") : "Crashed"}
            </span>
          )
        }
      >
        {shown && formatValue(shown.value) !== "" ? (
          <pre className="overflow-x-auto rounded bg-field p-2 font-mono text-xs">
            {formatValue(shown.value)}
          </pre>
        ) : null}
        {run.error === undefined ? null : <p className="text-fail">{run.error}</p>}
        {run.isActive ? null : (
          <StartForm blueprint={blueprint} initial={initial} isRestart isBlocked={hasProblems} />
        )}
      </Section>
      {run.isActive ? (
        <>
          {Object.entries(run.controls).map(([name, controls]) => {
            const program = blueprint.programs.find((program) => program.name === name);
            return program ? (
              <ProgramForm key={name} blueprint={blueprint} program={program} controls={controls} />
            ) : null;
          })}
          <Section title="Send a message">
            {messages.map((message) => (
              <MessageForm
                key={message.name}
                message={message}
                asked={message.name === askedMessage?.name ? askedMessage : undefined}
              />
            ))}
            {messages.length === 0 ? (
              <p className="text-dim">
                {latest === undefined ? "Starting…" : `${latest.state} takes no messages.`}
              </p>
            ) : null}
          </Section>
        </>
      ) : null}
      <History run={run} />
    </>
  );
}
