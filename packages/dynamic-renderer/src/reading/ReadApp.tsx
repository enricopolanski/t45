import { Controls, ReactFlow, useReactFlow, ViewportPortal } from "@xyflow/react";
import {
  type LucideIcon,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  PanelRightClose,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { type CodeChart, codeCharts, exampleFolders } from "../charts.ts";
import {
  type Blueprint,
  type BlueprintMessage,
  type BlueprintTransition,
  getQuestions,
  getStatePath,
  getTag,
  isAnswer,
  isEnd,
} from "../model/blueprint.ts";
import { type Frame, rootActor } from "../run/trace.ts";
import {
  addDraft,
  answerDecision,
  editDraft,
  getOpenChart,
  openChart,
  removeDraft,
  runChart,
  type RunView,
  sendMessage,
  showFrame,
  stopRun,
  undo,
  useStore,
} from "../store.ts";
import { type Entries, readPayloadEntries } from "../run/payloadEntries.ts";
import { findProblems } from "../model/findProblems.ts";
import { writeSource } from "../model/writeSource.ts";
import { highlight } from "./highlight.ts";
import { Legend, Outline, ReadingView, type Standing } from "./ReadingView.tsx";
import type { Style } from "./graph.ts";
import { toDuration, toTitle, toWords } from "./words.ts";
import { toName, Words, WriteView } from "./WriteView.tsx";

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

/** The code, plain until its colours are ready. */
function Code({ source }: { readonly source: string }) {
  const [done, setDone] = useState<{ readonly source: string; readonly html: string }>();
  useEffect(() => {
    void highlight(source).then((html) => setDone({ source, html }));
  }, [source]);
  return (
    <div
      className="font-mono [&_pre]:m-0 [&_pre]:px-5 [&_pre]:py-4"
      style={{ fontSize: 12, lineHeight: "18px" }}
    >
      {done?.source === source ? (
        <div dangerouslySetInnerHTML={{ __html: done.html }} />
      ) : (
        <pre>{source}</pre>
      )}
    </div>
  );
}

/** Shows or hides a side panel, like the sidebar button in T3. */
function PanelToggle({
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

function Say({
  message,
  text = toWords(message.name),
}: {
  readonly message: BlueprintMessage;
  readonly text?: string | undefined;
}) {
  const [entries, setEntries] = useState<Entries>({});
  const [refusal, setRefusal] = useState<string>();
  return (
    <form
      className="grid gap-1.5 rounded border p-2"
      style={{ borderColor: "#cbd2d9", background: "#fff" }}
      onSubmit={async (event) => {
        event.preventDefault();
        setRefusal(await sendMessage(message.name, readPayloadEntries(message.payload, entries)));
      }}
    >
      {(typeof message.payload === "string"
        ? [{ name: "value", type: message.payload }]
        : message.payload
      ).map(({ name, type }) => {
        const change = (entry: unknown) => setEntries({ ...entries, [name]: entry });
        return type === "boolean" ? (
          <label key={name} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={entries[name] === true}
              onChange={({ target }) => change(target.checked)}
            />
            {toWords(name)}
          </label>
        ) : (
          <label key={name} className="grid grid-cols-[7rem_1fr] items-center gap-2">
            {toWords(name)}
            <input
              type={type === "number" ? "number" : "text"}
              step="any"
              className="min-w-0 rounded border px-2 py-0.5"
              style={{ borderColor: "#cbd2d9", background: "#fff" }}
              value={String(entries[name] ?? "")}
              onChange={({ target }) => change(target.value)}
            />
          </label>
        );
      })}
      <button
        type="submit"
        className="rounded px-2 py-1 text-left"
        style={{ background: "#e3edfb", color: "#2458b8" }}
      >
        {text}
      </button>
      {refusal === undefined ? null : <p style={{ color: "#b3432f" }}>{refusal}</p>}
    </form>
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

/** A process to read and to try out, without the parts that only concern whoever writes it. */
export function ReadApp() {
  const { chart, drafts, run, answers, past } = useStore();
  const { blueprint, code, draft } = useMemo(
    () => getOpenChart({ chart, drafts }),
    [chart, drafts],
  );
  const [look, setLook] = useState<keyof typeof views>("Diamonds");
  const [isListOpen, setIsListOpen] = useState(true);
  const [isTryOpen, setIsTryOpen] = useState(true);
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
  const problems = useMemo(() => (draft ? findProblems(blueprint) : []), [draft, blueprint]);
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
  if (draft && current?.isActive) for (const { id } of blueprint.states) if (isIn(id)) ask(id);
  const open = [...getQuestions(blueprint)].filter(([question]) => asked.has(question));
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
  const list = (title: string, charts: readonly CodeChart[]) => (
    <section className="mb-4">
      <h2 className="mb-1 px-2" style={{ color: "#7b8794" }}>
        {title}
      </h2>
      {charts.map(({ name }) => (
        <button
          key={name}
          type="button"
          className="block w-full rounded px-2 py-1 text-left hover:bg-[#eef2f6]"
          style={{ background: chart === `code:${name}` ? "#e3edfb" : undefined }}
          onClick={() => openChart(`code:${name}`)}
        >
          {toTitle(name)}
        </button>
      ))}
    </section>
  );
  return (
    <div
      className="grid h-full"
      style={{
        gridTemplateColumns: `${isListOpen ? "13rem " : ""}1fr${isTryOpen ? " 20rem" : ""}`,
        background: "#f7f9fb",
        color: "#1f2933",
        fontFamily: "Segoe UI, system-ui, sans-serif",
        fontSize: 13,
        colorScheme: "light",
      }}
    >
      <nav
        className={`${isListOpen ? "" : "hidden "}overflow-y-auto border-r p-3`}
        style={{ borderColor: "#dde3ea", background: "#fff" }}
      >
        <section className="mb-4">
          <h2 className="mb-1 px-2" style={{ color: "#7b8794" }}>
            Mine
          </h2>
          {drafts.map(({ id, blueprint }) => (
            <button
              key={id}
              type="button"
              className="block w-full rounded px-2 py-1 text-left hover:bg-[#eef2f6]"
              style={{ background: chart === `draft:${id}` ? "#e3edfb" : undefined }}
              onClick={() => openChart(`draft:${id}`)}
            >
              {toTitle(blueprint.name)}
            </button>
          ))}
          <button
            type="button"
            className="block w-full rounded px-2 py-1 text-left hover:bg-[#eef2f6]"
            style={{ color: "#2458b8" }}
            onClick={() => addDraft()}
          >
            + A new process
          </button>
        </section>
        {exampleFolders.map(({ title, charts }) => (
          <div key={title}>{list(toTitle(title), charts)}</div>
        ))}
        {list("Others", codeCharts)}
      </nav>
      <main className="grid min-w-0 overflow-hidden" style={{ gridTemplateRows: "auto 1fr auto" }}>
        <header
          className="flex items-center gap-3 border-b px-5 py-2"
          style={{ borderColor: "#dde3ea", background: "#fff" }}
        >
          <PanelToggle
            label={isListOpen ? "Hide the processes" : "Show the processes"}
            icon={isListOpen ? PanelLeftClose : PanelLeft}
            onClick={() => setIsListOpen(!isListOpen)}
          />
          <h1 style={{ fontSize: 16, fontWeight: 650 }}>
            {draft ? (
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
          {draft ? (
            <>
              <button
                type="button"
                className="rounded px-3 py-1"
                disabled={past.length === 0}
                style={{ background: "#eef2f6", opacity: past.length === 0 ? 0.5 : 1 }}
                onClick={undo}
              >
                Undo
              </button>
              <button
                type="button"
                className="rounded px-3 py-1"
                style={{ color: "#b3432f" }}
                onClick={() =>
                  window.confirm(`Delete “${toTitle(blueprint.name)}”?`) && removeDraft(draft.id)
                }
              >
                Delete
              </button>
            </>
          ) : (
            <button
              type="button"
              className="rounded px-3 py-1"
              style={{ background: "#eef2f6" }}
              onClick={() => addDraft(blueprint)}
            >
              Change a copy
            </button>
          )}
          <span className="ml-auto flex gap-1">
            {(["Diamonds", "Steps", "Text", "Code"] as const).map((label) => (
              <button
                key={label}
                type="button"
                className="rounded px-3 py-1"
                style={{ background: label === look ? "#e3edfb" : undefined }}
                onClick={() => setLook(label)}
              >
                {label}
              </button>
            ))}
          </span>
          <PanelToggle
            label={isTryOpen ? "Hide Try it" : "Show Try it"}
            icon={isTryOpen ? PanelRightClose : PanelRight}
            onClick={() => setIsTryOpen(!isTryOpen)}
          />
        </header>
        <div className="grid min-h-0" style={{ gridTemplateColumns: draft ? "30rem 1fr" : "1fr" }}>
          {draft ? (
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
              // A draft has no file yet: it shows the code it would be.
              <Code source={code?.source ?? writeSource(blueprint)} />
            ) : (
              <Outline blueprint={blueprint} />
            )}
          </div>
        </div>
        {look === "Code" ? null : (
          <footer className="border-t pt-3" style={{ borderColor: "#dde3ea", background: "#fff" }}>
            <Legend blueprint={blueprint} style={style} isWriting={draft !== undefined} />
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
            onClick={() => runChart(code?.initial ?? {})}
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
        {open.length > 0 ? (
          <section className="rounded p-2" style={{ background: "#f8effb" }}>
            <p style={{ color: "#8a3fa0" }}>
              How would you answer right now? Pick before you go on.
            </p>
            {open.map(([question, options]) => (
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
        {Object.entries(current?.isActive ? current.controls : {}).map(([run, controls]) => (
          <section key={run} className="grid gap-1.5 rounded p-2" style={{ background: "#eefaf6" }}>
            <p style={{ color: "#0f7a64" }}>
              ⚙ {toWords(controls.program)} is at work. What does it say?
            </p>
            {blueprint.programs
              .find((program) => program.name === controls.program)
              ?.emits.map((message) => (
                <button
                  key={message}
                  type="button"
                  className="rounded px-2 py-1 text-left"
                  style={{ background: "#d5f0e8", color: "#0f7a64" }}
                  onClick={() => controls.emit(message, undefined)}
                >
                  {toWords(message)}
                </button>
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
                <Say key={message.name} message={message} text={accepted.get(message.name)} />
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
