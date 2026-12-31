import { ReactFlowProvider } from "@xyflow/react";
import { getTryAgainTag, type RunActor } from "@t45/contracts/models/ChartRun";
import type * as Schema from "effect/Schema";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { type ReactNode, use, useEffect, useMemo, useRef, useState } from "react";

import { getContract } from "../model/programs.ts";
import { type BlueprintMessage, findState, getFields, getProgramsOf } from "../model/blueprint.ts";
import { type ActiveState, type ChartProgress, listAwaited, type Move } from "../model/readRun.ts";
import { BrowserSteps } from "./BrowserSteps.tsx";
import { EntryForm } from "./EntryForm.tsx";
import { diamonds } from "./graph.ts";
import { getProgramLook } from "./programLooks.ts";
import { ReadingView, type Standing } from "./ReadingView.tsx";
import { listNow, nameEntry, type Now, readPayload, tellMove, tellNow } from "./runWords.ts";
import { Sheet, useShowStep } from "./Sheet.tsx";
import { DataSlotsContext, Values } from "./Values.tsx";
import { toTitle } from "./words.ts";

/** What nobody has decided about a drawing says nothing about a run of it. */
const style = { ...diamonds, isSettled: true } as const;
const grey = { color: "#616e7c" };
const line = { borderColor: "#dde3ea" };
const wrong = { color: "#b3432f" };

type Actions = {
  /** Sends a message to one of the run's actors. Answers why it was refused, if it was. */
  readonly onSend: (
    actor: string,
    message: string,
    payload: Schema.Json,
  ) => Promise<string | undefined>;
  /** Shows the run of the statechart that does the work of a step. */
  readonly onShowChart: (actor: string) => void;
};

/**
 * One drawing of a run: where it stands and the way it came, with what happens beside it. It fills
 * its parent. The files and records in its data are shown by `DataSlotsContext`.
 */
export function RunView({
  charts,
  actor,
  renderAgent,
  ...actions
}: Actions & {
  /** What happened in each drawing of the run, from `readRun`. */
  readonly charts: ReadonlyMap<string, ChartProgress>;
  /** Whose drawing is shown. */
  readonly actor: string;
  /** What an agent did, or does. */
  readonly renderAgent: (agent: RunActor) => ReactNode;
}) {
  const progress = charts.get(actor);
  return progress ? (
    <ReactFlowProvider key={actor}>
      <OpenRunView progress={progress} charts={charts} renderAgent={renderAgent} {...actions} />
    </ReactFlowProvider>
  ) : null;
}

function OpenRunView({
  progress,
  charts,
  renderAgent,
  ...actions
}: Actions & {
  readonly progress: ChartProgress;
  readonly charts: ReadonlyMap<string, ChartProgress>;
  readonly renderAgent: (agent: RunActor) => ReactNode;
}) {
  const { blueprint } = progress.drawing;
  /** The step that people look at; without one, they see what happens. */
  const [looked, setLooked] = useState<string>();
  const canvas = useRef<HTMLDivElement>(null);
  const show = useShowStep(canvas);
  const standing = useMemo(() => findStanding(progress, charts), [progress, charts]);
  const current = progress.active.at(-1)?.state;
  const showCurrent = () => {
    if (current !== undefined) show(current, false);
  };
  // The drawing follows the run.
  useEffect(() => {
    if (current !== undefined) show(current, false);
  }, [current, show]);
  return (
    <div
      className="@container h-full min-h-0"
      style={{
        background: "#f7f9fb",
        color: "#1f2933",
        fontFamily: "Segoe UI, system-ui, sans-serif",
        fontSize: 13,
        colorScheme: "light",
      }}
    >
      <div className="grid h-full grid-cols-[minmax(0,1fr)_minmax(20rem,38%)] grid-rows-[minmax(0,1fr)] @max-[44rem]:grid-cols-[minmax(0,1fr)] @max-[44rem]:grid-rows-[minmax(0,1fr)_minmax(0,1fr)]">
        <div ref={canvas} className="flex min-h-0 min-w-0 flex-col">
          <Sheet isOverview onReady={showCurrent}>
            <ReadingView
              blueprint={blueprint}
              style={style}
              standing={standing}
              onShowStep={setLooked}
              marked={looked}
            />
          </Sheet>
        </div>
        <aside
          className="min-h-0 overflow-y-auto border-l p-4 @max-[44rem]:border-t @max-[44rem]:border-l-0"
          style={{ ...line, background: "#fff" }}
        >
          {/* Hidden, not gone, while people look at a step: they may have typed half an answer. */}
          <div className={looked === undefined ? "grid gap-5" : "hidden"}>
            <WhatIsHappening progress={progress} charts={charts} {...actions} />
            <History progress={progress} />
          </div>
          {looked === undefined ? null : (
            <Step
              key={looked}
              progress={progress}
              state={looked}
              renderAgent={renderAgent}
              onClose={() => setLooked(undefined)}
              {...actions}
            />
          )}
        </aside>
      </div>
    </div>
  );
}

function findStanding(
  progress: ChartProgress,
  charts: ReadonlyMap<string, ChartProgress>,
): Standing {
  const { drawing, active, moves, visits } = progress;
  const { transitions } = drawing.blueprint;
  const taken = moves.flatMap(({ transition, branches, isUpdate }) => {
    const all = transitions.find(({ id }) => id === transition)?.branches ?? [];
    return transition === null || isUpdate
      ? []
      : [{ transition, branches: branches.map((branch) => all.indexOf(branch)) }];
  });
  /** The active steps in which something is so, also inside the statechart that does their work. */
  const pick = (isSo: (now: Now) => boolean) =>
    new Set(
      active
        .filter((step) => listNow({ ...progress, active: [step] }, charts).some(isSo))
        .map(({ state }) => state),
    );
  return {
    active: new Set(active.map(({ state }) => state)),
    failed: pick(({ step }) => step.failure !== undefined),
    working: pick(({ progress, step: { working } }) => {
      const does = working && progress.drawing.programs[working.program];
      return does !== undefined && does.type !== "user";
    }),
    visits,
    taken,
    last: taken.at(-1),
  };
}

/** What is happening now, wherever in the run, and what people can do about it. */
function WhatIsHappening({
  progress,
  charts,
  ...actions
}: Actions & {
  readonly progress: ChartProgress;
  readonly charts: ReadonlyMap<string, ChartProgress>;
}) {
  const { stop, isAtEnd } = progress.actor;
  if (stop !== null && stop._tag !== "Ended")
    return (
      <p style={{ fontSize: 15 }}>
        {stop._tag === "Failed" ? (
          <span style={wrong}>It went wrong: {stop.error}</span>
        ) : (
          "It was stopped."
        )}
      </p>
    );
  if (isAtEnd) {
    const [end] = progress.active;
    return (
      <section className="grid gap-2">
        <p style={{ fontSize: 15, fontWeight: 600, color: "#13703b" }}>
          Done{end && `: ${toTitle(findState(progress.drawing.blueprint, end.state).name)}`}
        </p>
        {end && Object.keys(end.data).length > 0 ? (
          <Values
            fields={findState(progress.drawing.blueprint, end.state).fields}
            values={end.data}
          />
        ) : null}
      </section>
    );
  }
  return (
    <section aria-label="What is happening" className="grid gap-4">
      {listNow(progress, charts).map((now) => {
        const { actor, drawing, place } = now.progress;
        return (
          <div key={`${actor.id} ${now.step.state}`} className="grid gap-2">
            {now.progress === progress ? null : (
              <button
                type="button"
                className="-ml-1 inline-flex items-center justify-self-start rounded px-1 hover:bg-[#eef2f6]"
                style={{ color: "#2458b8" }}
                onClick={() => actions.onShowChart(actor.id)}
              >
                {drawing.title}
                {place ? `, ${place.nth} of ${place.most}` : ""}
                <ChevronRight aria-hidden size={15} />
              </button>
            )}
            <CurrentWork {...now} {...actions} />
          </div>
        );
      })}
    </section>
  );
}

/** What goes on in one step, and what people can answer there. */
function CurrentWork({ progress, step, onSend }: Now & Pick<Actions, "onSend">) {
  const { actor, drawing } = progress;
  const { state, data, working, failure, enteredAt } = step;
  const { blueprint } = drawing;
  const program = working && blueprint.programs.find(({ name }) => name === working.program);
  const type = working && drawing.programs[working.program]?.type;
  const { Icon, color } = getProgramLook(type);
  const answers =
    type === "user" && working
      ? blueprint.messages.filter(({ name }) => program?.emits.includes(name))
      : [];
  const asked = new Set(
    answers.flatMap(({ payload }) => getFields(payload).map(({ name }) => name)),
  );
  // What the person gets and isn't asked for says what to do, such as what is missing.
  const given = (program?.input ?? []).filter(({ name }) => !asked.has(name));
  return (
    <>
      {failure ? (
        <div className="grid gap-2">
          <p style={{ fontSize: 15, ...wrong }}>It went wrong: {failure.error}</p>
          <TryAgain onTry={() => onSend(actor.id, getTryAgainTag(failure.program), null)} />
        </div>
      ) : (
        <p className="flex items-start gap-2" style={{ fontSize: 15, lineHeight: "20px" }}>
          {type === undefined ? null : (
            <Icon aria-hidden size={17} color={color} className="mt-0.5 shrink-0" />
          )}
          <span>
            <span style={{ fontWeight: 600 }}>{tellNow({ progress, step })}</span>{" "}
            <span className="whitespace-nowrap tabular-nums" style={grey}>
              · <Elapsed since={enteredAt} />
            </span>
          </span>
        </p>
      )}
      {answers.length > 0 && given.length > 0 ? (
        <div className="rounded p-2" style={{ background: "#fff8ec" }}>
          <Values fields={given} values={data} />
        </div>
      ) : null}
      {answers.map((message, index) => (
        <Answer
          key={`${working?.run} ${message.name}`}
          message={message}
          isMain={index === 0}
          values={data}
          onSend={(payload) => onSend(working!.run, message.name, payload)}
        />
      ))}
      {listAwaited(progress, state).map((message) => (
        <Answer
          key={`${enteredAt} ${message.name}`}
          message={message}
          isMain={!working && !failure}
          values={data}
          onSend={(payload) => onSend(actor.id, message.name, payload)}
        />
      ))}
    </>
  );
}

const Answer = ({
  message,
  isMain,
  values,
  onSend,
}: {
  readonly message: BlueprintMessage;
  readonly isMain: boolean;
  readonly values: ActiveState["data"];
  readonly onSend: (payload: Schema.Json) => Promise<string | undefined>;
}) => (
  <EntryForm
    message={message}
    text={toTitle(message.name)}
    tone={
      isMain
        ? { background: "#2458b8", color: "#fff" }
        : { background: "#e3edfb", color: "#2458b8" }
    }
    values={values}
    onSend={(payload) => onSend((payload ?? null) as Schema.Json)}
  />
);

function TryAgain({ onTry }: { readonly onTry: () => Promise<string | undefined> }) {
  const [isSending, setIsSending] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  return (
    <div>
      <button
        type="button"
        disabled={isSending}
        className="rounded px-3 py-1"
        style={{ background: "#2458b8", color: "#fff", opacity: isSending ? 0.5 : 1 }}
        onClick={async () => {
          setIsSending(true);
          setRefusal(await onTry());
          setIsSending(false);
        }}
      >
        Try again
      </button>
      {refusal === undefined ? null : <p style={wrong}>{refusal}</p>}
    </div>
  );
}

/** What happened in the drawing, the latest first. */
function History({ progress: { drawing, moves } }: { readonly progress: ChartProgress }) {
  if (moves.length === 0) return null;
  return (
    <section aria-label="What happened">
      <h3 className="mb-1" style={grey}>
        What happened
      </h3>
      <ol className="grid">
        {moves.toReversed().map((move) => (
          <Happened key={`${move.seq} ${move.to}`} move={move} drawing={drawing} />
        ))}
      </ol>
    </section>
  );
}

function Happened({
  move,
  drawing,
}: {
  readonly move: Move;
  readonly drawing: ChartProgress["drawing"];
}) {
  const slots = use(DataSlotsContext);
  const { title, reasons, isWrong, fields, values } = tellMove(drawing.blueprint, move);
  const words = (
    <span className="grid grid-cols-[4.5rem_1fr]">
      <time dateTime={new Date(move.at).toISOString()} className="tabular-nums" style={grey}>
        {toTime(move.at)}
      </time>
      <span className="min-w-0 wrap-anywhere">
        <span style={isWrong ? wrong : undefined}>{title}</span>
        {reasons.map((reason, index) => (
          <span key={reason} className="block" style={isWrong ? grey : { color: "#8a3fa0" }}>
            {index > 0 && !isWrong ? "or " : ""}
            {reason}
          </span>
        ))}
      </span>
    </span>
  );
  return (
    <li className="border-t first:border-t-0" style={{ borderColor: "#eef2f6" }}>
      {fields.length === 0 ? (
        <div className="py-1.5">{words}</div>
      ) : (
        <details className="group">
          <summary className="flex cursor-pointer list-none items-start justify-between gap-2 py-1.5 hover:bg-[#f7f9fb]">
            {words}
            <ChevronRight
              aria-hidden
              size={15}
              color="#9aa5b1"
              className="mt-0.5 shrink-0 group-open:rotate-90"
            />
          </summary>
          <div className="rounded p-2" style={{ background: "#f7f9fb" }}>
            <Values fields={fields} values={values} />
          </div>
        </details>
      )}
      {move.stuckPage && slots ? (
        <div className="pb-2 pl-[4.5rem]">{slots.renderStuckPage(move.stuckPage)}</div>
      ) : null}
    </li>
  );
}

/** One step: what it has, who does its work, and what that answered. */
function Step({
  progress,
  state,
  renderAgent,
  onClose,
  ...actions
}: Actions & {
  readonly progress: ChartProgress;
  readonly state: string;
  readonly renderAgent: (agent: RunActor) => ReactNode;
  readonly onClose: () => void;
}) {
  const { drawing, active, moves, visits } = progress;
  const { blueprint, programs } = drawing;
  const { name, description } = findState(blueprint, state);
  const [program] = getProgramsOf(blueprint, state);
  const work = program && programs[program.name];
  const now = active.find((step) => step.state === state);
  const entry = moves.findLast(({ to, isUpdate }) => to === state && !isUpdate);
  const update = moves.findLast(({ to }) => to === state);
  const answer = moves.findLast(
    ({ from, tag, seq }) =>
      from === state && seq > (entry?.seq ?? 0) && program?.emits.includes(tag) === true,
  );
  const answered = answer && blueprint.messages.find(({ name }) => name === answer.tag);
  const { Icon, color, words } = getProgramLook(work?.type);
  const title = toTitle(name);
  return (
    <section aria-label={title} className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <header>
        <button
          type="button"
          className="-ml-1 inline-flex items-center rounded py-0.5 pr-2 hover:bg-[#eef2f6]"
          style={grey}
          onClick={onClose}
        >
          <ChevronLeft aria-hidden size={16} />
          What is happening
        </button>
        <h2 style={{ fontSize: 16, fontWeight: 650 }}>{title}</h2>
        {description === undefined ? null : <p style={grey}>{description}</p>}
        {work && program ? (
          <p className="mt-1 flex items-center gap-1.5">
            <Icon aria-hidden size={14} color={color} />
            {work.type === "agent"
              ? work.name
              : work.type === "statechart"
                ? work.drawing.title
                : words}
            {work.type === "statechart" && entry?.started ? (
              <button
                type="button"
                className="ml-1 rounded px-2 py-0.5"
                style={{ background: "#e3edfb", color: "#2458b8" }}
                onClick={() => actions.onShowChart(entry.started!.id)}
              >
                Look inside
              </button>
            ) : null}
          </p>
        ) : null}
      </header>
      {visits.has(state) ? null : <p style={grey}>The run hasn't been here.</p>}
      {now && progress.actor.stop === null && !progress.actor.isAtEnd ? (
        <button
          type="button"
          className="-ml-1 inline-flex items-center justify-self-start rounded px-1 text-left hover:bg-[#eef2f6]"
          style={now.failure ? wrong : { color: "#2458b8" }}
          onClick={onClose}
        >
          {now.failure ? `It went wrong: ${now.failure.error}` : tellNow({ progress, step: now })}
          <ChevronRight aria-hidden size={15} className="shrink-0" />
        </button>
      ) : null}
      {answer && answered ? (
        <Part title={`Answered: ${toTitle(answer.tag)}`}>
          <Values {...readPayload(answered, answer.payload)} />
        </Part>
      ) : null}
      {update && work?.type !== "user" ? (
        <StepData progress={progress} state={state} data={now?.data ?? update.data} />
      ) : null}
      {entry?.tries && entry.tries.length > 0 ? (
        <Part title="One after the other">
          <ol className="grid">
            {entry.tries.map(({ actor, entry, answer }, index) => (
              <li key={actor.id}>
                <button
                  type="button"
                  className="grid w-full grid-cols-[1.5rem_1fr] rounded py-1 text-left hover:bg-[#eef2f6]"
                  onClick={() => actions.onShowChart(actor.id)}
                >
                  <span style={grey}>{index + 1}.</span>
                  <span className="min-w-0">
                    <span className="block truncate">{nameEntry(entry)}</span>
                    <span style={answer === null ? wrong : grey}>
                      {answer === undefined
                        ? "At work"
                        : answer === null
                          ? "Went wrong"
                          : toTitle(answer)}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </Part>
      ) : null}
      {program?.implementation?.type === "browser" ? (
        <Part title="In the browser">
          <BrowserSteps
            step={program.implementation.step}
            contract={getContract(blueprint, program)}
          />
        </Part>
      ) : null}
      {work?.type === "agent" && entry?.started ? (
        <Part title="What the agent did">{renderAgent(entry.started)}</Part>
      ) : null}
    </section>
  );
}

function StepData({
  progress,
  state,
  data,
}: {
  readonly progress: ChartProgress;
  readonly state: string;
  readonly data: ActiveState["data"];
}) {
  const { fields } = findState(progress.drawing.blueprint, state);
  return fields.length === 0 ? null : (
    <Part title="What it has">
      <Values fields={fields} values={data} />
    </Part>
  );
}

const Part = ({ title, children }: { readonly title: string; readonly children: ReactNode }) => (
  <div className="min-w-0">
    <h3 className="mb-1" style={{ fontWeight: 600 }}>
      {title}
    </h3>
    {children}
  </div>
);

/** How long something goes on: "0:42", "1:05:09", "3 days". */
function Elapsed({ since }: { readonly since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const days = Math.floor(seconds / 86_400);
  if (days > 0) return days === 1 ? "1 day" : `${days} days`;
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  const pad = (number: number) => String(number).padStart(2, "0");
  return `${hours > 0 ? `${hours}:${pad(minutes)}` : minutes}:${pad(seconds % 60)}`;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { month: "numeric", day: "numeric" });
const toTime = (at: number) =>
  day.format(at) === day.format(Date.now())
    ? clock.format(at)
    : `${day.format(at)} ${clock.format(at)}`;
