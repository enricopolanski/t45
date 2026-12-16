import { ReactFlowProvider } from "@xyflow/react";
import {
  CopyIcon,
  LayoutGridIcon,
  PencilIcon,
  PlayIcon,
  SquareIcon,
  Undo2Icon,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";

import type { Blueprint } from "../model/blueprint.ts";
import { removeState, removeTransition } from "../model/editBlueprint.ts";
import { findProblems, type Problem } from "../model/findProblems.ts";
import { writeSource } from "../model/writeSource.ts";
import { rootActor } from "../run/trace.ts";
import {
  addDraft,
  editDraft,
  getOpenChart,
  openActor,
  type Panel,
  resetPositions,
  runChart,
  select,
  sendMessage,
  showPanel,
  stopRun,
  undo,
  useStore,
} from "../store.ts";
import { Canvas } from "./Canvas.tsx";
import { Button } from "./controls.tsx";
import { Details } from "./Details.tsx";
import { getInitialFields, RunPanel, START_FORM } from "./RunPanel.tsx";
import { Sidebar } from "./Sidebar.tsx";

function Breadcrumbs({ name, actor }: { readonly name: string; readonly actor: string }) {
  const programs = actor === rootActor ? [] : actor.split("/");
  const crumbs = [name, ...programs].map((label, index) => ({
    label,
    actor: programs.slice(0, index).join("/"),
  }));
  return (
    <h1 className="flex min-w-0 items-center gap-2 text-sm">
      {crumbs.map(({ label, actor }, index) => (
        <Fragment key={actor}>
          {index > 0 ? <span className="text-dim">›</span> : null}
          {index === crumbs.length - 1 ? (
            <span className="truncate font-semibold">{label}</span>
          ) : (
            <button
              type="button"
              className="truncate text-dim hover:text-ink"
              onClick={() => openActor(actor)}
            >
              {label}
            </button>
          )}
        </Fragment>
      ))}
    </h1>
  );
}

function Problems({ problems }: { readonly problems: readonly Problem[] }) {
  if (problems.length === 0) return null;
  return (
    <ul className="absolute bottom-3 left-14 grid max-w-lg gap-1 rounded border border-fail/60 bg-panel px-3 py-2">
      {problems.slice(0, 4).map(({ message, state }) => (
        <li key={`${state}:${message}`}>
          {state === undefined ? (
            message
          ) : (
            <button
              type="button"
              className="text-left underline decoration-fail underline-offset-3"
              onClick={() => select({ type: "state", id: state })}
            >
              {message}
            </button>
          )}
        </li>
      ))}
      {problems.length > 4 ? <li className="text-dim">and {problems.length - 4} more</li> : null}
    </ul>
  );
}

function CodePanel({
  blueprint,
  hasProblems,
}: {
  readonly blueprint: Blueprint;
  readonly hasProblems: boolean;
}) {
  const source = useMemo(() => writeSource(blueprint), [blueprint]);
  const [isCopied, setIsCopied] = useState(false);
  return (
    <div className="grid h-full grid-rows-[auto_1fr]">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <Button
          onClick={async () => {
            await navigator.clipboard.writeText(source);
            setIsCopied(true);
          }}
          onBlur={() => setIsCopied(false)}
        >
          <CopyIcon className="size-3.5" /> {isCopied ? "Copied" : "Copy TypeScript"}
        </Button>
        {hasProblems ? <span className="text-fail">It has problems to solve first.</span> : null}
      </div>
      <pre className="overflow-auto p-3 font-mono text-xs leading-5">{source}</pre>
    </div>
  );
}

const panelLabels = { details: "Details", run: "Run", code: "Code" } satisfies Record<
  Panel,
  string
>;

export function App() {
  const store = useStore();
  const { chart, actor, drafts, positions, selection, past, run, panel } = store;
  const open = useMemo(() => getOpenChart({ chart, actor, drafts }), [chart, actor, drafts]);
  const { key, blueprint, draft, code } = open;
  const root = useMemo(
    () => getOpenChart({ chart, actor: rootActor, drafts }).blueprint,
    [chart, drafts],
  );
  const isEditable = draft !== undefined;
  const problems = useMemo(
    () => (isEditable ? findProblems(blueprint) : []),
    [blueprint, isEditable],
  );
  const [askedMessage, setAskedMessage] = useState<{ readonly name: string }>();

  const current = run?.chart === chart ? run : undefined;
  const isAtLatest = current !== undefined && current.cursor === current.frames.length - 1;
  const view = current?.frames[current.cursor]?.actors[actor];
  const hasStopped = isAtLatest && !current.isActive;
  const panels = (["details", "run", "code"] as const).filter(
    (panel) => panel !== "code" || isEditable,
  );
  const shownPanel = panels.includes(panel) ? panel : "details";

  const onSend = (name: string) => {
    const message = root.messages.find((message) => message.name === name);
    if (message?.payload.length === 0) void sendMessage(name, undefined);
    else {
      showPanel("run");
      setAskedMessage({ name });
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const isTyping =
        event.target instanceof Element && event.target.closest("input:not([type=checkbox])");
      if (isTyping) return;
      if (event.key === "z" && (event.ctrlKey || event.metaKey)) undo();
      if (event.key === "Escape") select(null);
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const { selection } = useStore.getState();
      if (selection?.type === "state")
        editDraft((blueprint) => removeState(blueprint, selection.id));
      else if (selection?.type === "transition")
        editDraft((blueprint) => removeTransition(blueprint, selection.id));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="grid h-full grid-cols-[13.5rem_1fr_21rem]">
      <Sidebar
        chart={chart}
        drafts={drafts}
        blueprint={blueprint}
        isEditable={isEditable}
        selection={selection}
        runningChart={run?.isActive ? run.chart : undefined}
      />
      <main className="grid min-w-0 grid-rows-[auto_1fr]">
        <header className="flex h-12 items-center gap-2 border-b border-line bg-panel px-4">
          <Breadcrumbs name={root.name} actor={actor} />
          <div className="ml-auto flex items-center gap-1.5">
            {isEditable ? (
              <Button tone="quiet" disabled={past.length === 0} onClick={undo}>
                <Undo2Icon className="size-3.5" /> Undo
              </Button>
            ) : null}
            <Button tone="quiet" onClick={resetPositions}>
              <LayoutGridIcon className="size-3.5" /> Tidy up
            </Button>
            {code ? (
              <Button onClick={() => addDraft(blueprint)}>
                <PencilIcon className="size-3.5" /> Edit a copy
              </Button>
            ) : null}
            {current?.isActive ? (
              <Button onClick={stopRun}>
                <SquareIcon className="size-3 fill-current" /> Stop
              </Button>
            ) : (
              <Button
                tone="primary"
                disabled={problems.length > 0}
                onClick={() => {
                  // A state with fields needs their values first, which the panel asks for.
                  const form = document.forms.namedItem(START_FORM);
                  if (form) form.requestSubmit();
                  else if (code?.initial || getInitialFields(root).length === 0)
                    runChart(code?.initial ?? {});
                  else showPanel("run");
                }}
              >
                <PlayIcon className="size-3.5 fill-current" /> Run
              </Button>
            )}
          </div>
        </header>
        <div className="relative min-h-0">
          <ReactFlowProvider key={key}>
            <Canvas
              blueprint={blueprint}
              placed={positions[key]}
              isEditable={isEditable}
              selection={selection}
              problems={problems}
              actor={actor}
              view={view}
              isLive={current?.isActive === true && isAtLatest}
              hasStopped={hasStopped}
              step={current?.frames[current.cursor]?.number}
              canOpenProgram={(program) => {
                const child = code?.chart.programs?.[program];
                return typeof child === "object" && child !== null;
              }}
              onSend={onSend}
            />
          </ReactFlowProvider>
          <Problems problems={problems} />
        </div>
      </main>
      <aside className="grid min-h-0 grid-rows-[auto_1fr] border-l border-line bg-panel">
        <div className="flex h-12 items-center gap-1 border-b border-line px-2" role="tablist">
          {panels.map((name) => (
            <button
              key={name}
              type="button"
              role="tab"
              aria-selected={shownPanel === name}
              className="h-7 rounded px-3 text-dim hover:text-ink aria-selected:bg-raised aria-selected:text-ink"
              onClick={() => showPanel(name)}
            >
              {panelLabels[name]}
            </button>
          ))}
        </div>
        <div className="min-h-0 overflow-y-auto">
          {shownPanel === "details" ? (
            <Details blueprint={blueprint} selection={selection} isEditable={isEditable} />
          ) : null}
          {shownPanel === "run" ? (
            <RunPanel
              key={chart}
              blueprint={current?.blueprint ?? root}
              initial={code?.initial}
              actor={actor}
              run={current}
              hasProblems={problems.length > 0}
              askedMessage={askedMessage}
            />
          ) : null}
          {shownPanel === "code" ? (
            <CodePanel blueprint={blueprint} hasProblems={problems.length > 0} />
          ) : null}
        </div>
      </aside>
    </div>
  );
}
