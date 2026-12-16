import {
  FileCodeIcon,
  MailIcon,
  PencilRulerIcon,
  PlusIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { type CodeChart, codeCharts, exampleCharts } from "../charts.ts";
import type { Blueprint } from "../model/blueprint.ts";
import { addMessage, addProgram } from "../model/editBlueprint.ts";
import {
  addDraft,
  type Draft,
  editDraft,
  openChart,
  removeDraft,
  select,
  type Selection,
} from "../store.ts";
import { Button } from "./controls.tsx";

function Group({
  title,
  onAdd,
  addLabel,
  children,
}: {
  readonly title: string;
  readonly onAdd?: (() => void) | undefined;
  readonly addLabel?: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="border-b border-line px-2 py-3 last:border-b-0">
      <header className="mb-1 flex h-7 items-center justify-between pl-2">
        <h2 className="text-dim">{title}</h2>
        {onAdd ? (
          <Button tone="quiet" className="px-1.5!" aria-label={addLabel} onClick={onAdd}>
            <PlusIcon className="size-3.5" />
          </Button>
        ) : null}
      </header>
      {children}
    </section>
  );
}

function Row({
  icon,
  label,
  isSelected,
  isCode = false,
  isRunning = false,
  onSelect,
  action,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly isSelected: boolean;
  readonly isCode?: boolean;
  readonly isRunning?: boolean;
  readonly onSelect: () => void;
  readonly action?: ReactNode;
}) {
  return (
    <div
      className={`group flex items-center rounded ${isSelected ? "bg-raised text-ink" : "text-ink/85 hover:bg-raised/60"}`}
    >
      <button
        type="button"
        aria-pressed={isSelected}
        className="flex h-7 min-w-0 flex-1 items-center gap-2 px-2 text-left"
        onClick={onSelect}
      >
        <span className={isRunning ? "text-live" : "text-dim"}>{icon}</span>
        <span className={`truncate ${isCode ? "font-mono text-xs" : ""}`}>{label}</span>
        {isRunning ? <span className="ml-auto size-1.5 rounded-full bg-live" /> : null}
      </button>
      {action}
    </div>
  );
}

export function Sidebar({
  chart,
  drafts,
  blueprint,
  isEditable,
  selection,
  runningChart,
}: {
  readonly chart: string;
  readonly drafts: readonly Draft[];
  readonly blueprint: Blueprint;
  readonly isEditable: boolean;
  readonly selection: Selection | null;
  readonly runningChart: string | undefined;
}) {
  const renderCodeChart = ({ name }: CodeChart) => {
    const key = `code:${name}`;
    return (
      <Row
        key={key}
        icon={<FileCodeIcon className="size-3.5" />}
        label={name}
        isSelected={chart === key}
        isRunning={runningChart === key}
        onSelect={() => openChart(key)}
      />
    );
  };
  return (
    <nav
      className="flex h-full flex-col overflow-y-auto border-r border-line bg-panel"
      aria-label="Charts"
    >
      <Group title="From code">
        {codeCharts.map(renderCodeChart)}
        {exampleCharts.length > 0 ? (
          <details open={exampleCharts.some(({ name }) => chart === `code:${name}`)}>
            <summary className="flex h-7 cursor-pointer items-center px-2 text-dim hover:text-ink">
              {exampleCharts.length} XState examples
            </summary>
            {exampleCharts.map(renderCodeChart)}
          </details>
        ) : null}
      </Group>
      <Group title="Drafts" onAdd={() => addDraft()} addLabel="New draft">
        {drafts.map(({ id, blueprint }) => {
          const key = `draft:${id}`;
          return (
            <Row
              key={key}
              icon={<PencilRulerIcon className="size-3.5" />}
              label={blueprint.name}
              isSelected={chart === key}
              isRunning={runningChart === key}
              onSelect={() => openChart(key)}
              action={
                <Button
                  tone="quiet"
                  className="px-1.5! opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                  aria-label={`Delete ${blueprint.name}`}
                  onClick={() => removeDraft(id)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              }
            />
          );
        })}
        {drafts.length === 0 ? (
          <Button className="mx-2 mt-1" onClick={() => addDraft()}>
            <PlusIcon className="size-3.5" /> New actor
          </Button>
        ) : null}
      </Group>
      <Group
        title="Messages"
        addLabel="New message"
        onAdd={
          isEditable
            ? () => {
                let created = "";
                editDraft((blueprint) => {
                  const added = addMessage(blueprint);
                  created = added.name;
                  return added.blueprint;
                });
                select({ type: "message", name: created });
              }
            : undefined
        }
      >
        {blueprint.messages.map(({ name }) => (
          <Row
            key={name}
            isCode
            icon={<MailIcon className="size-3.5" />}
            label={name}
            isSelected={selection?.type === "message" && selection.name === name}
            onSelect={() => select({ type: "message", name })}
          />
        ))}
      </Group>
      <Group
        title="Programs"
        addLabel="New program"
        onAdd={
          isEditable
            ? () => {
                let created = "";
                editDraft((blueprint) => {
                  const added = addProgram(blueprint);
                  created = added.name;
                  return added.blueprint;
                });
                select({ type: "program", name: created });
              }
            : undefined
        }
      >
        {blueprint.programs.map(({ name }) => (
          <Row
            key={name}
            isCode
            icon={<ZapIcon className="size-3.5" />}
            label={name}
            isSelected={selection?.type === "program" && selection.name === name}
            onSelect={() => select({ type: "program", name })}
          />
        ))}
        {blueprint.programs.length === 0 ? <p className="px-2 text-dim">None yet</p> : null}
      </Group>
    </nav>
  );
}
