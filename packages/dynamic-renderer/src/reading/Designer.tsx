import "@xyflow/react/base.css";

import {
  Controls,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  ViewportPortal,
} from "@xyflow/react";
import { type LucideIcon, PanelRight, PanelRightClose } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  type Blueprint,
  type BlueprintTransition,
  getQuestions,
  getStatePath,
  getTag,
  isAnswer,
  isEnd,
} from "../model/blueprint.ts";
import { type Frame, rootActor } from "../run/trace.ts";
import {
  answerDecision,
  editDraft,
  type OpenChart,
  openChart,
  type RunnableChart,
  runChart,
  type RunView,
  sendMessage,
  showFrame,
  stopRun,
  undo,
  useStore,
} from "../store.ts";
import type { Linkable } from "../model/blueprint.ts";
import type { NamedType } from "../model/dataTypes.ts";
import { type Creating, type ShownCollection, DataChoicesContext } from "./DataEditor.tsx";
import { EntryForm } from "./EntryForm.tsx";
import { describeValue, type Entries } from "../run/entries.ts";
import type { ActorView } from "../run/trace.ts";
import { findProblems } from "../model/findProblems.ts";
import { Legend, Outline, ReadingView, type Standing } from "./ReadingView.tsx";
import type { Style } from "./graph.ts";
import { toDuration, toLabel, toName, toTitle, toWords } from "./words.ts";
import { Words } from "./WordsInput.tsx";
import { WriteView } from "./WriteView.tsx";

/** One line into each step, where a reader first meets it. Every other way there is named. */
const drawing = { loops: "wire", names: true, isTree: true } as const;
/** The same process three ways: drawn with a diamond where a decision parts, drawn with the decisions inside the step, or in writing. */
const views = {
  Diamonds: { ...drawing, decisions: "diamond", messages: "arrows" },
  Steps: { ...drawing, decisions: "rows" },
  Text: undefined,
  Code: undefined,
} as const satisfies Record<string, Style | undefined>;

/**
 * The drawing on a sheet to drag and zoom. It starts as wide as there is room, between 55% and full
 * size so the words stay readable, from the top.
 */
function Sheet({ children }: { readonly children: ReactNode }) {
  const { setViewport } = useReactFlow();
  // The portal shows up a moment after the drawing mounts.
  const [sheet, setSheet] = useState<HTMLDivElement | null>(null);
  const fit = useCallback(() => {
    const pane = sheet?.closest(".react-flow");
    if (!pane || !sheet) return;
    const { offsetWidth: width } = sheet;
    const zoom = Math.max(Math.min(pane.clientWidth / width, 1), 0.55);
    void setViewport({ x: Math.max((pane.clientWidth - width * zoom) / 2, 0), y: 0, zoom });
  }, [sheet, setViewport]);
  useEffect(() => {
    if (!sheet) return;
    // The drawing is laid out after it mounts: fit it once it has a size, and leave it to the reader after that.
    const observer = new ResizeObserver(() => {
      if (sheet.offsetHeight === 0) return;
      observer.disconnect();
      fit();
    });
    observer.observe(sheet);
    return () => observer.disconnect();
  }, [sheet, fit]);
  return (
    <>
      <ViewportPortal>
        <div ref={setSheet} style={{ width: "max-content", pointerEvents: "all" }}>
          {children}
        </div>
      </ViewportPortal>
      <Controls
        showInteractive={false}
        onFitView={fit}
        className="overflow-hidden rounded border"
        style={{ borderColor: "#dde3ea", background: "#fff" }}
      />
    </>
  );
}

/** Shows or hides a side panel. */
export function PanelToggle({
  label,
  icon: Icon,
  onClick,
}: {
  readonly label: string;
  readonly icon: LucideIcon;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      className="rounded p-1 hover:bg-[#eef2f6]"
      style={{ color: "#52606d" }}
      onClick={onClick}
    >
      <Icon size={16} />
    </button>
  );
}

/** Why it went where it went, as its description says: one line per way, with each question and its answer. */
const explain = (blueprint: Blueprint, { branches }: BlueprintTransition, to: string) =>
  branches.flatMap(({ to: target, path = [] }) =>
    getStatePath(blueprint, target) === to && path.length > 0
      ? [path.map(({ question, answer }) => `${question} ${answer}`).join(", ")]
      : [],
  );

const findTransition = (
  blueprint: Blueprint,
  move: { readonly from: string; readonly tag: string },
) =>
  blueprint.transitions.find(
    ({ from, on }) => getStatePath(blueprint, from) === move.from && getTag(on) === move.tag,
  );

const titleOf = (path: string) => toTitle(path.split("/").at(-1) ?? path);

function describe(blueprint: Blueprint, { event }: Frame) {
  switch (event.type) {
    case "started":
      return {
        title: `Starts in ${Object.keys(event.active).slice(-1).map(titleOf).join("")}`,
        reasons: [],
      };
    case "ignored":
      return { title: `“${toWords(event.tag)}” changes nothing here`, reasons: [] };
    case "moved": {
      const transition = findTransition(blueprint, event);
      const on = transition?.on;
      const cause =
        event.stopped === undefined
          ? on?.type === "message" && on.after !== undefined
            ? toDuration(on.after)
            : `“${toWords(event.tag)}”`
          : `${toWords(event.stopped)} ${(event.payload as { _tag: string })._tag.toLowerCase()}`;
      const result =
        event.from === event.to
          ? event.isUpdate
            ? "stays here"
            : "starts this step again"
          : `→ ${titleOf(event.to)}`;
      return {
        title: `${cause} ${result}`,
        reasons: transition ? explain(blueprint, transition, event.to) : [],
      };
    }
  }
}

function History({ blueprint, run }: { readonly blueprint: Blueprint; readonly run: RunView }) {
  const end = useRef<HTMLDivElement>(null);
  const count = run.frames.length;
  useEffect(() => {
    if (count > 0) end.current?.scrollIntoView({ block: "nearest" });
  }, [count]);
  return (
    <ol style={{ display: "grid", gap: 2 }}>
      {run.frames
        .filter(({ event }) => event.actor === rootActor)
        .map((frame) => {
          const { title, reasons } = describe(blueprint, frame);
          const index = run.frames.indexOf(frame);
          return (
            <li key={frame.number}>
              <button
                type="button"
                className="w-full rounded px-2 py-1 text-left hover:bg-[#eef2f6]"
                style={{ background: index === run.cursor ? "#fff0d9" : undefined }}
                onClick={() => showFrame(index)}
              >
                {title}
                {reasons.map((reason, index) => (
                  <span key={reason} className="block pl-4" style={{ color: "#8a3fa0" }}>
                    {index > 0 ? "or " : ""}
                    {reason}
                  </span>
                ))}
              </button>
            </li>
          );
        })}
      <div ref={end} />
    </ol>
  );
}

/** The values of what each step the process is in has. */
function KeptData({
  blueprint,
  view,
}: {
  readonly blueprint: Blueprint;
  readonly view: ActorView;
}) {
  const kept = blueprint.states.flatMap(({ id, fields }) => {
    const value = view.states[getStatePath(blueprint, id)]?.value as Entries | undefined;
    return value ? fields.map((field) => ({ ...field, id, value: value[field.name] })) : [];
  });
  if (kept.length === 0) return null;
  return (
    <section aria-label="What it knows" className="rounded p-2" style={{ background: "#f7f9fb" }}>
      <p style={{ color: "#616e7c" }}>What it knows:</p>
      {kept.map(({ id, value, ...field }) => (
        <p key={`${id}.${field.name}`}>
          {toLabel(field)}: {describeValue(field.type, value)}
        </p>
      ))}
    </section>
  );
}

/** Time passes only once for a step that stays where it is: until the step begins again, its timer is spent. */
function findSpent(frames: readonly Frame[]) {
  const spent = new Set<string>();
  for (const { event } of frames) {
    if (event.actor !== rootActor || event.type !== "moved") continue;
    if (event.isUpdate) spent.add(`${event.from} ${event.tag}`);
    else
      for (const key of spent)
        if (event.active[key.split(" ")[0]!] === undefined || key.startsWith(`${event.to} `))
          spent.delete(key);
  }
  return spent;
}

const noDataTypes: readonly NamedType[] = [];
const noCollections: readonly Linkable[] = [];

type Slots = {
  /** What comes before the name, and after it. */
  readonly start?: ReactNode;
  readonly actions?: ReactNode;
  /** The chart as code, for a view of its own. */
  readonly code?: ReactNode;
  readonly isTryOpenAtFirst?: boolean;
};

/**
 * A process to read and to try out, without the parts that only concern whoever writes it. With
 * `onChange` it can also be edited, and hears of each change; the blueprint it gets back is the one
 * it goes on with. It fills its parent. Only one can be on screen at a time.
 */
export function Designer({
  id,
  blueprint,
  onChange,
  implementation,
  dataTypes = noDataTypes,
  collections = noCollections,
  creating,
  renderCollection,
  ...slots
}: Slots & {
  /** Tells one chart from another. */
  readonly id: string;
  readonly blueprint: Blueprint;
  readonly onChange?: (blueprint: Blueprint) => void;
  /** What runs. Without it, whoever watches the run plays the part of the code. */
  readonly implementation?: RunnableChart;
  /** The data types to choose from while editing. */
  readonly dataTypes?: readonly NamedType[];
  /** The collections whose records data can link. */
  readonly collections?: readonly Linkable[];
  /** Makes the data types and collections that people describe while they draw. */
  readonly creating?: Creating;
  /** Shows what a collection holds, before people choose it. */
  readonly renderCollection?: (shown: ShownCollection) => ReactNode;
}) {
  const open = useStore(({ open }) => open);
  useLayoutEffect(
    () => openChart({ id, blueprint, onChange, implementation }),
    [id, blueprint, onChange, implementation],
  );
  useEffect(() => stopRun, []);
  const choices = useMemo(
    () => ({ dataTypes, collections, creating, renderCollection }),
    [dataTypes, collections, creating, renderCollection],
  );
  return open ? (
    <ReactFlowProvider>
      <DataChoicesContext value={choices}>
        <OpenDesigner open={open} {...slots} />
      </DataChoicesContext>
    </ReactFlowProvider>
  ) : null;
}

function OpenDesigner({
  open: { id: chart, blueprint, onChange, implementation },
  start,
  actions,
  code,
  isTryOpenAtFirst = true,
}: Slots & { readonly open: OpenChart }) {
  const { run, answers, past } = useStore();
  const isEditable = onChange !== undefined;
  const [look, setLook] = useState<keyof typeof views>("Diamonds");
  const [isTryOpen, setIsTryOpen] = useState(isTryOpenAtFirst);
  const style = views[look];
  const canvas = useRef<HTMLDivElement>(null);
  const { getZoom, screenToFlowPosition, setCenter } = useReactFlow();
  /** Puts a step in the middle of the drawing; unless it must, only when the step is out of sight. */
  const show = useCallback(
    (id: string, isAlways: boolean) => {
      const pane = canvas.current?.querySelector(".react-flow")?.getBoundingClientRect();
      const card = canvas.current
        ?.querySelector(`[data-card="${CSS.escape(id)}"]`)
        ?.getBoundingClientRect();
      if (!pane || !card) return;
      const isInSight =
        card.left >= pane.left &&
        card.right <= pane.right &&
        card.top >= pane.top &&
        card.bottom <= pane.bottom;
      if (isInSight && !isAlways) return;
      const { x, y } = screenToFlowPosition({
        x: card.left + card.width / 2,
        y: card.top + card.height / 2,
      });
      void setCenter(x, y, { zoom: getZoom(), duration: 300, interpolate: "linear" });
    },
    [getZoom, screenToFlowPosition, setCenter],
  );
  const problems = useMemo(
    () => (isEditable ? findProblems(blueprint) : []),
    [isEditable, blueprint],
  );
  const current = run?.chart === chart ? run : undefined;
  const view = current?.frames[current.cursor]?.actors[rootActor];
  const latest = current?.frames.at(-1)?.actors[rootActor];
  const idOf = new Map(blueprint.states.map(({ id }) => [getStatePath(blueprint, id), id]));
  const standing: Standing | undefined = view && {
    active: new Set(Object.keys(view.states).flatMap((path) => idOf.get(path) ?? [])),
    ...(view.lastMove && {
      transition: findTransition(blueprint, view.lastMove)?.id ?? "",
      branches: (findTransition(blueprint, view.lastMove)?.branches ?? []).flatMap(
        ({ to }, index) => (getStatePath(blueprint, to) === view.lastMove!.to ? [index] : []),
      ),
    }),
  };
  const isIn = (id: string) => latest?.states[getStatePath(blueprint, id)] !== undefined;
  /** The questions that can come up with the next thing that happens, as far as no code answers them. */
  const asked = new Set<string>();
  const ask = (id: string, seen: readonly string[] = []) => {
    for (const { from, on, branches } of blueprint.transitions) {
      if (
        from !== id ||
        (seen.length > 0 && !(on.type === "message" && on.after?.startsWith("0 ")))
      )
        continue;
      for (const { to, path = [] } of branches) {
        for (const { question } of path) asked.add(question);
        if (!seen.includes(to)) ask(to, [...seen, id]);
      }
    }
  };
  if (!implementation && current?.isActive)
    for (const { id } of blueprint.states) if (isIn(id)) ask(id);
  const questions = [...getQuestions(blueprint)].filter(([question]) => asked.has(question));
  const spent = findSpent(current?.frames ?? []);
  /** What can happen now, by message. For a timer, with how long it takes. */
  const accepted = new Map(
    blueprint.transitions.flatMap(({ from, on }): [string, string | undefined][] => {
      if (!isIn(from) || on.type !== "message" || isAnswer(blueprint, from, on.message)) return [];
      if (on.after === undefined) return [[on.message, undefined]];
      const duration = toDuration(on.after).replace("after ", "");
      return spent.has(`${getStatePath(blueprint, from)} ${on.message}`)
        ? []
        : [[on.message, `${duration} ${duration.startsWith("1 ") ? "passes" : "pass"}`]];
    }),
  );
  const first = [...(standing?.active ?? [])].at(-1);
  // Each step of a run brings the step it is in into sight.
  const cursor = current?.cursor;
  useEffect(() => {
    if (first !== undefined && cursor !== undefined) show(first, false);
  }, [first, cursor, show]);
  const isOver =
    current &&
    !current.isActive &&
    [...(standing?.active ?? [])].some((id) => isEnd(blueprint, id));
  return (
    <div
      className="grid h-full"
      style={{
        gridTemplateColumns: `minmax(0, 1fr)${isTryOpen ? " 20rem" : ""}`,
        background: "#f7f9fb",
        color: "#1f2933",
        fontFamily: "Segoe UI, system-ui, sans-serif",
        fontSize: 13,
        colorScheme: "light",
      }}
    >
      <main className="grid min-w-0 overflow-hidden" style={{ gridTemplateRows: "auto 1fr auto" }}>
        <header
          className="flex items-center gap-3 border-b px-5 py-2"
          style={{ borderColor: "#dde3ea", background: "#fff" }}
        >
          {start}
          <h1 style={{ fontSize: 16, fontWeight: 650 }}>
            {isEditable ? (
              <Words
                label="Name of the process"
                isTitle
                value={toTitle(blueprint.name)}
                onFinish={(words) =>
                  editDraft((blueprint) => ({
                    ...blueprint,
                    name: toName(words),
                    rootName: `${toName(words)}State`,
                  }))
                }
              />
            ) : (
              toTitle(blueprint.name)
            )}
          </h1>
          {isEditable ? (
            <button
              type="button"
              className="rounded px-3 py-1"
              disabled={past.length === 0}
              style={{ background: "#eef2f6", opacity: past.length === 0 ? 0.5 : 1 }}
              onClick={undo}
            >
              Undo
            </button>
          ) : null}
          {actions}
          <span className="ml-auto flex gap-1">
            {(["Diamonds", "Steps", "Text", ...(code ? (["Code"] as const) : [])] as const).map(
              (label) => (
                <button
                  key={label}
                  type="button"
                  className="rounded px-3 py-1"
                  style={{ background: label === look ? "#e3edfb" : undefined }}
                  onClick={() => setLook(label)}
                >
                  {label}
                </button>
              ),
            )}
          </span>
          <PanelToggle
            label={isTryOpen ? "Hide Try it" : "Show Try it"}
            icon={isTryOpen ? PanelRightClose : PanelRight}
            onClick={() => setIsTryOpen(!isTryOpen)}
          />
        </header>
        <div
          className="grid min-h-0"
          style={{
            gridTemplateColumns: `${isEditable ? "clamp(20rem, 40%, 30rem) " : ""}minmax(0, 1fr)`,
          }}
        >
          {isEditable ? (
            <div className="min-h-0 overflow-auto border-r" style={{ borderColor: "#dde3ea" }}>
              <WriteView blueprint={blueprint} />
            </div>
          ) : null}
          <div ref={canvas} className="flex min-h-0 flex-col overflow-auto">
            {problems.map(({ message }) => (
              <p key={message} className="mx-5 mt-3" style={{ color: "#b3432f" }}>
                {message}
              </p>
            ))}
            {style ? (
              <ReactFlow
                key={`${chart} ${look}`}
                className="min-h-0 flex-1"
                style={{ background: "#f7f9fb" }}
                zoomOnDoubleClick={false}
                minZoom={0.2}
                maxZoom={1.75}
                proOptions={{ hideAttribution: true }}
              >
                <Sheet>
                  <ReadingView
                    blueprint={blueprint}
                    style={style}
                    onFollow={(to) => show(to, true)}
                    {...(standing && { standing })}
                  />
                </Sheet>
              </ReactFlow>
            ) : look === "Code" ? (
              code
            ) : (
              <Outline blueprint={blueprint} />
            )}
          </div>
        </div>
        {look === "Code" ? null : (
          <footer className="border-t pt-3" style={{ borderColor: "#dde3ea", background: "#fff" }}>
            <Legend blueprint={blueprint} style={style} isWriting={isEditable} />
          </footer>
        )}
      </main>
      <aside
        className={`${isTryOpen ? "grid" : "hidden"} content-start gap-3 overflow-y-auto border-l p-3`}
        style={{ borderColor: "#dde3ea", background: "#fff" }}
      >
        <div className="flex items-center gap-2">
          <h2 style={{ fontWeight: 650, fontSize: 14 }}>Try it</h2>
          <button
            type="button"
            className="ml-auto rounded px-3 py-1"
            style={{ background: "#1f9d55", color: "#fff" }}
            onClick={runChart}
          >
            {current ? "Start again" : "Start"}
          </button>
          {current?.isActive ? (
            <button
              type="button"
              className="rounded px-3 py-1"
              style={{ background: "#eef2f6" }}
              onClick={stopRun}
            >
              Stop
            </button>
          ) : null}
        </div>
        {questions.length > 0 ? (
          <section className="rounded p-2" style={{ background: "#f8effb" }}>
            <p style={{ color: "#8a3fa0" }}>
              How would you answer right now? Pick before you go on.
            </p>
            {questions.map(([question, options]) => (
              <fieldset key={question} className="py-0.5">
                <legend>{question}</legend>
                {options.map((option) => (
                  <label key={option} className="mr-3 inline-flex gap-1">
                    <input
                      type="radio"
                      name={question}
                      checked={answers[question] === option}
                      onChange={() => answerDecision(question, option)}
                    />
                    {option}
                  </label>
                ))}
              </fieldset>
            ))}
          </section>
        ) : null}
        {view ? <KeptData blueprint={blueprint} view={view} /> : null}
        {Object.entries(current?.isActive ? current.controls : {}).map(([run, controls]) => (
          <section key={run} className="grid gap-1.5 rounded p-2" style={{ background: "#eefaf6" }}>
            <p style={{ color: "#0f7a64" }}>
              ⚙ {toWords(controls.program)} is at work. What does it say?
            </p>
            {blueprint.messages
              .filter(({ name }) =>
                blueprint.programs
                  .find((program) => program.name === controls.program)
                  ?.emits.includes(name),
              )
              .map((message) => (
                <EntryForm
                  key={message.name}
                  message={message}
                  tone={{ background: "#d5f0e8", color: "#0f7a64" }}
                  onSend={(payload) => controls.emit(message.name, payload)}
                />
              ))}
            <button
              type="button"
              className="rounded px-2 py-1 text-left"
              style={{ background: "#fbe9e5", color: "#b3432f" }}
              onClick={() => controls.fail("it went wrong")}
            >
              it goes wrong
            </button>
          </section>
        ))}
        {current?.isActive ? (
          <>
            <p style={{ color: "#616e7c" }}>
              {accepted.size > 0 ? "What happens now?" : "Waiting…"}
            </p>
            {blueprint.messages
              .filter(({ name }) => accepted.has(name))
              .map((message) => (
                <EntryForm
                  key={message.name}
                  message={message}
                  text={accepted.get(message.name)}
                  tone={{ background: "#e3edfb", color: "#2458b8" }}
                  onSend={(payload) => sendMessage(message.name, payload)}
                />
              ))}
          </>
        ) : null}
        {isOver ? <p style={{ color: "#616e7c" }}>The process is over.</p> : null}
        {current?.error === undefined ? null : <p style={{ color: "#b3432f" }}>{current.error}</p>}
        {current ? <History blueprint={blueprint} run={current} /> : null}
      </aside>
    </div>
  );
}
