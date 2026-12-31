import { ReactFlowProvider } from "@xyflow/react";
import { ChevronLeft, type LucideIcon, Maximize2, X } from "lucide-react";
import type { ReactNode } from "react";

import type { Each } from "@t45/contracts/models/Blueprint";

import type { Blueprint, BlueprintProgram, ProgramImplementation } from "../model/blueprint.ts";
import { getFields } from "../model/blueprint.ts";
import type { Contract } from "../model/programs.ts";
import { tellEach } from "./browserWords.ts";
import { diamonds } from "./graph.ts";
import { getProgramLook } from "./programLooks.ts";
import { ReadingView } from "./ReadingView.tsx";
import { Sheet } from "./Sheet.tsx";
import { toLabel, toList, toTitle, toWords } from "./words.ts";

const line = { borderColor: "#dde3ea" };
const grey = { color: "#616e7c" };

/**
 * What is in a program, beside the chart that starts it: what it gets and answers with, whoever does
 * it, then how, which is different for each kind.
 */
export function ProgramPanel({
  program,
  contract,
  before,
  gaps,
  onTakeOver,
  onOpen,
  onChange,
  onClose,
  children,
}: {
  /** Undefined while it loads, and once the step does nothing any more. */
  readonly program?: BlueprintProgram;
  readonly contract?: Contract;
  /** The program that people looked into to get here. */
  readonly before?: { readonly title: string; readonly onBack: () => void } | undefined;
  /** Where the chart expects something else than what does the work, and what sets that right. */
  readonly gaps?: readonly string[];
  readonly onTakeOver?: (() => void) | undefined;
  /** Goes to the page of what does the work, if it has one. */
  readonly onOpen?: (() => void) | undefined;
  /** Has something else do the work. */
  readonly onChange?: (() => void) | undefined;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const { Icon, color, words } = getProgramLook(program?.implementation?.type);
  const title = program ? toTitle(program.name) : "Program";
  return (
    <aside
      aria-label={title}
      className="flex min-h-0 min-w-0 flex-col border-l"
      style={{ ...line, background: "#fff" }}
    >
      <header className="flex flex-wrap items-center gap-2 border-b px-4 py-2" style={line}>
        {before ? (
          <button
            type="button"
            aria-label={`Back to ${before.title}`}
            className="-ml-2 inline-flex min-w-0 items-center rounded py-1 pr-2 hover:bg-[#eef2f6]"
            style={grey}
            onClick={before.onBack}
          >
            <ChevronLeft aria-hidden size={16} className="shrink-0" />
            <span className="truncate">{before.title}</span>
          </button>
        ) : null}
        <h2 className="truncate" style={{ fontSize: 15, fontWeight: 650 }}>
          {title}
        </h2>
        {program ? (
          <span
            className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 whitespace-nowrap"
            style={{ color, borderColor: color, fontSize: 12 }}
          >
            <Icon aria-hidden size={13} />
            {words}
          </span>
        ) : null}
        <span className="ml-auto flex items-center gap-1">
          {onChange ? <HeaderButton onClick={onChange}>Change</HeaderButton> : null}
          {onOpen ? (
            <HeaderButton onClick={onOpen}>
              <Maximize2 aria-hidden size={14} />
              Open
            </HeaderButton>
          ) : null}
          <HeaderButton label="Close" onClick={onClose}>
            <X aria-hidden size={16} />
          </HeaderButton>
        </span>
      </header>
      {contract ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-b px-4 py-2.5" style={line}>
          <dt style={grey}>Gets</dt>
          <dd>{toList(contract.input.map(toLabel)) || "nothing"}</dd>
          <dt style={grey}>Answers</dt>
          <dd>
            {contract.answers
              .map(({ name, payload }) => {
                const data = getFields(payload).map(toLabel);
                return toWords(name) + (data.length > 0 ? ` (${data.join(", ")})` : "");
              })
              .join(", or ") || "nothing"}
          </dd>
        </dl>
      ) : null}
      {gaps && gaps.length > 0 ? (
        <section
          aria-label="What doesn't fit"
          className="flex items-end gap-3 border-b px-4 py-2.5"
          style={{ ...line, background: "#fff8ec", color: "#7a4b00" }}
        >
          <div className="flex-1">
            {gaps.map((gap) => (
              <p key={gap}>{gap}</p>
            ))}
          </div>
          {onTakeOver ? (
            <button
              type="button"
              className="shrink-0 rounded px-3 py-1"
              style={{ background: "#fdeeda" }}
              onClick={onTakeOver}
            >
              Add what is missing here
            </button>
          ) : null}
        </section>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
    </aside>
  );
}

function HeaderButton({
  label,
  onClick,
  children,
}: {
  readonly label?: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      className="inline-flex items-center gap-1.5 rounded px-2 py-1 hover:bg-[#eef2f6]"
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** Another statechart that does the work, whose own programs can be looked into in turn. */
export function ProgramDrawing({
  blueprint,
  each,
  contract,
  onShowProgram,
}: {
  readonly blueprint: Blueprint;
  /** It does its work for one entry of a list after the other. */
  readonly each?: Each | undefined;
  readonly contract: Contract;
  readonly onShowProgram: (step: string) => void;
}) {
  return (
    <>
      {each ? (
        <p className="border-b px-4 py-2.5" style={line}>
          {tellEach(each, contract)}
        </p>
      ) : null}
      <ReactFlowProvider>
        <Sheet>
          <ReadingView blueprint={blueprint} style={diamonds} onShowProgram={onShowProgram} />
        </Sheet>
      </ReactFlowProvider>
    </>
  );
}

export function ProgramAgent({
  name,
  model,
  instructions,
}: {
  readonly name: string;
  readonly model: string;
  readonly instructions: string;
}) {
  return (
    <div className="px-4 py-3">
      <p>
        <b>{name}</b> <span style={grey}>{model}</span>
      </p>
      <h3 className="mt-3 mb-1" style={{ fontWeight: 650 }}>
        Its instructions
      </h3>
      <p className="wrap-anywhere whitespace-pre-wrap" style={{ lineHeight: "19px" }}>
        {instructions}
      </p>
    </div>
  );
}

export function ProgramCode({
  path,
  source,
  colored,
}: {
  readonly path: string;
  /** Undefined as long as nobody has written it. */
  readonly source: string | undefined;
  /** The same in colour, as HTML, once that is there. */
  readonly colored: string | undefined;
}) {
  if (source === undefined)
    return (
      <ProgramNote>
        Nobody has written {path} yet. A programmer adds it on the Code tab.
      </ProgramNote>
    );
  return (
    <div className="px-4 py-3">
      <p className="mb-2" style={grey}>
        {path}
      </p>
      <pre className="overflow-x-auto" style={{ font: "12px/18px ui-monospace, Menlo, monospace" }}>
        {colored === undefined ? source : <code dangerouslySetInnerHTML={{ __html: colored }} />}
      </pre>
    </div>
  );
}

export const ProgramNote = ({ children }: { readonly children: ReactNode }) => (
  <p className="px-4 py-3">{children}</p>
);

type Named = { readonly id: string; readonly title: string };

/** The option of an agent that isn't written yet, among the ids of those that are. */
const NEW_AGENT = "new";

/** Who or what can do the work. */
export function ProgramChoices({
  statecharts,
  agents,
  isBusy,
  onDraw,
  onWriteAgent,
  onChoose,
}: {
  readonly statecharts: readonly Named[];
  readonly agents: readonly Named[];
  readonly isBusy: boolean;
  /** Makes a statechart for it. */
  readonly onDraw: () => void;
  /** Goes on to write an agent for it. */
  readonly onWriteAgent: () => void;
  readonly onChoose: (implementation: ProgramImplementation) => void;
}) {
  return (
    <div className="grid gap-2 px-4 py-3">
      <p>How is this done?</p>
      <Choice
        type="statechart"
        title="Draw it"
        says="It has steps of its own that people should see."
        isBusy={isBusy}
        onChoose={onDraw}
      />
      {statecharts.length > 0 ? (
        <Choice
          type="statechart"
          title="Use a statechart that is there"
          says="Other statecharts can use the same one."
          options={statecharts}
          onChoose={(id) => onChoose({ type: "statechart", id })}
        />
      ) : null}
      <Choice
        type="agent"
        title="Give it to an agent"
        says="It works from written instructions."
        options={[{ id: NEW_AGENT, title: "Write a new one…" }, ...agents]}
        onChoose={(id) => (id === NEW_AGENT ? onWriteAgent() : onChoose({ type: "agent", id }))}
      />
      <Choice
        type="code"
        title="Write it in code"
        says="A programmer writes it on the Code tab."
        onChoose={() => onChoose({ type: "code" })}
      />
      <Choice
        type="user"
        title="Ask a user"
        says="T45 sends them what this gets, and their reply is the answer."
        onChoose={() => onChoose({ type: "user" })}
      />
    </div>
  );
}

/** One way to do the work: chosen by a click, or with one of its options. */
function Choice({
  type,
  title,
  says,
  options,
  isBusy = false,
  onChoose,
}: {
  readonly type: ProgramImplementation["type"];
  readonly title: string;
  readonly says: string;
  readonly options?: readonly Named[];
  readonly isBusy?: boolean;
  readonly onChoose: (id: string) => void;
}) {
  const { Icon, color }: { Icon: LucideIcon; color: string } = getProgramLook(type);
  const words = (
    <>
      <Icon aria-hidden size={20} color={color} className="shrink-0" />
      <span className="grid flex-1">
        <b>{title}</b>
        <span style={grey}>{says}</span>
      </span>
    </>
  );
  const className = "flex items-center gap-3 rounded border p-3 text-left";
  if (!options)
    return (
      <button
        type="button"
        disabled={isBusy}
        className={`${className} hover:bg-[#f7f9fb]`}
        style={line}
        onClick={() => onChoose("")}
      >
        {words}
      </button>
    );
  return (
    <label className={className} style={line}>
      {words}
      <select
        aria-label={title}
        className="max-w-44 rounded border px-2 py-1"
        style={line}
        value=""
        onChange={({ target }) => onChoose(target.value)}
      >
        <option value="" disabled>
          Choose…
        </option>
        {options.map(({ id, title }) => (
          <option key={id} value={id}>
            {title}
          </option>
        ))}
      </select>
    </label>
  );
}
