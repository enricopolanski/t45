import { PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import {
  type Blueprint,
  type BlueprintMessage,
  type BlueprintProgram,
  type BlueprintState,
  type BlueprintTransition,
  type Branch,
  type Field,
  fieldTypes,
  findState,
  getProgramsOf,
  getStatePath,
  inferValue,
} from "../model/blueprint.ts";
import {
  addProgram,
  addState,
  canStartProgram,
  getDescendants,
  makeBranch,
  makeOutcomeName,
  makeUnique,
  removeMessage,
  removeProgram,
  removeState,
  removeTransition,
  setInitial,
  setProgramOf,
  updateMessage,
  updateProgram,
  updateState,
  updateTransition,
} from "../model/editBlueprint.ts";
import { editDraft, select, type Selection } from "../store.ts";
import { Button, Checkbox, Labeled, Section, Select, TextInput } from "./controls.tsx";

const NONE = "";
const none = (label: string) => ({ value: NONE, label });
const toOptions = (names: readonly string[]) => names.map((name) => ({ value: name, label: name }));

/** Text that takes effect once it is finished, so that a whole change is one step to undo. */
function CodeInput({
  value,
  placeholder,
  onFinish,
}: {
  readonly value: string;
  readonly placeholder?: string;
  readonly onFinish: (value: string) => void;
}) {
  const [typed, setTyped] = useState<string>();
  const finish = () => {
    if (typed !== undefined && typed.trim() !== value) onFinish(typed.trim());
    setTyped(undefined);
  };
  return (
    <TextInput
      isCode
      placeholder={placeholder}
      value={typed ?? value}
      onChange={({ target }) => setTyped(target.value)}
      onBlur={finish}
      onKeyDown={({ key }) => {
        if (key === "Enter") finish();
        if (key === "Escape") setTyped(undefined);
      }}
    />
  );
}

/** A name that changes everything using it. */
function NameInput({
  name,
  onRename,
}: {
  readonly name: string;
  readonly onRename: (name: string) => void;
}) {
  return (
    <CodeInput
      value={name}
      onFinish={(next) => {
        if (next !== "") onRename(next);
      }}
    />
  );
}

function FieldList({
  fields,
  onChange,
}: {
  readonly fields: readonly Field[];
  readonly onChange: (fields: readonly Field[]) => void;
}) {
  const replace = (index: number, patch: Partial<Field>) =>
    onChange(fields.map((field, at) => (at === index ? { ...field, ...patch } : field)));
  return (
    <div className="grid gap-1.5">
      {fields.map(({ name, type }, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- a field has no identity but its place
        <div key={index} className="grid grid-cols-[1fr_6rem_1.75rem] gap-1">
          <NameInput name={name} onRename={(name) => replace(index, { name })} />
          <Select
            aria-label={`Type of ${name}`}
            options={toOptions(fieldTypes) as { value: Field["type"]; label: string }[]}
            value={type}
            onSelect={(type) => replace(index, { type })}
          />
          <Button
            tone="quiet"
            className="px-0!"
            aria-label={`Remove ${name}`}
            onClick={() => onChange(fields.filter((_, at) => at !== index))}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      ))}
      <Button
        tone="quiet"
        className="justify-self-start"
        onClick={() => {
          const name = makeUnique(
            "field",
            fields.map(({ name }) => name),
          );
          onChange([...fields, { name, type: "string" }]);
        }}
      >
        <PlusIcon className="size-3.5" /> Field
      </Button>
    </div>
  );
}

function RemoveButton({
  label,
  onRemove,
}: {
  readonly label: string;
  readonly onRemove: () => void;
}) {
  return (
    <Button
      tone="quiet"
      className="px-1.5! hover:text-fail"
      aria-label={label}
      onClick={() => {
        onRemove();
        select(null);
      }}
    >
      <Trash2Icon className="size-3.5" />
    </Button>
  );
}

function StateDetails({
  blueprint,
  state,
}: {
  readonly blueprint: Blueprint;
  readonly state: BlueprintState;
}) {
  const { id, name, parent, fields, isFinal, initial } = state;
  const change = (patch: Parameters<typeof updateState>[2]) =>
    editDraft((blueprint) => updateState(blueprint, id, patch));
  const inside = getDescendants(blueprint, id);
  const program = getProgramsOf(blueprint, id)[0];
  const isEntered = blueprint.transitions.some(
    (transition) => canStartProgram(transition) && transition.branches.some(({ to }) => to === id),
  );
  const isInitial =
    parent === null ? blueprint.initial === id : findState(blueprint, parent).initial === id;
  return (
    <>
      <Section
        title="State"
        action={
          <RemoveButton
            label={`Delete ${name}`}
            onRemove={() => editDraft((blueprint) => removeState(blueprint, id))}
          />
        }
      >
        <Labeled label="Name">
          <NameInput key={id} name={name} onRename={(name) => change({ name })} />
        </Labeled>
        <Labeled label="Inside">
          <Select
            options={[
              none("The actor itself"),
              ...blueprint.states
                .filter((other) => other.id !== id && !inside.has(other.id))
                .map(({ id }) => ({ value: id, label: getStatePath(blueprint, id) })),
            ]}
            value={parent ?? NONE}
            onSelect={(parent) => change({ parent: parent === NONE ? null : parent })}
          />
        </Labeled>
        <div>
          <Checkbox
            label="Starts here"
            isChecked={isInitial}
            isDisabled={isInitial}
            onCheck={() => editDraft((blueprint) => setInitial(blueprint, id))}
          />
          <Checkbox
            label={
              parent === null ? "Final: the actor is done" : "Final: completes the state around it"
            }
            isChecked={isFinal}
            onCheck={(isFinal) => change({ isFinal })}
          />
        </div>
      </Section>
      <Section title="Fields">
        <FieldList key={id} fields={fields} onChange={(fields) => change({ fields })} />
      </Section>
      {isFinal ? null : (
        <Section title="Runs a program">
          {isEntered ? (
            <Select
              options={[
                none("None"),
                ...toOptions(blueprint.programs.map(({ name }) => name)),
                { value: "+", label: "New program…" },
              ]}
              value={program?.name ?? NONE}
              onSelect={(choice) =>
                editDraft((blueprint) => {
                  if (choice !== "+")
                    return setProgramOf(blueprint, id, choice === NONE ? undefined : choice);
                  const added = addProgram(blueprint);
                  return setProgramOf(added.blueprint, id, added.name);
                })
              }
            />
          ) : (
            <p className="text-dim">
              Programs start when a message leads into a state. Connect one to {name} first.
            </p>
          )}
          {program ? (
            <Button onClick={() => select({ type: "program", name: program.name })}>
              Edit {program.name}
            </Button>
          ) : null}
        </Section>
      )}
      <Section title="States inside">
        <Button
          className="justify-self-start"
          onClick={() => editDraft((blueprint) => addState(blueprint, id).blueprint)}
        >
          <PlusIcon className="size-3.5" /> {initial === undefined ? "Nest a state" : "State"}
        </Button>
      </Section>
    </>
  );
}

const payloadKinds = [
  { value: "none", label: "Nothing" },
  { value: "fields", label: "Fields" },
  ...toOptions(fieldTypes),
] as const;

function MessageFields({
  message,
  onRename,
}: {
  readonly message: BlueprintMessage;
  readonly onRename?: (name: string) => void;
}) {
  const { name, payload } = message;
  const change = (patch: Partial<BlueprintMessage>) =>
    editDraft((blueprint) => updateMessage(blueprint, name, patch));
  const kind = typeof payload === "string" ? payload : payload.length === 0 ? "none" : "fields";
  return (
    <>
      <Labeled label="Message">
        <NameInput
          key={name}
          name={name}
          onRename={(next) => {
            change({ name: next });
            onRename?.(next);
          }}
        />
      </Labeled>
      <Labeled label="Carries">
        <Select
          options={payloadKinds}
          value={kind}
          onSelect={(kind) => {
            if (kind === "none") change({ payload: [] });
            else if (kind === "fields") change({ payload: [{ name: "value", type: "string" }] });
            else change({ payload: fieldTypes.find((type) => type === kind) ?? [] });
          }}
        />
      </Labeled>
      {typeof payload !== "string" && payload.length > 0 ? (
        <FieldList fields={payload} onChange={(payload) => change({ payload })} />
      ) : null}
    </>
  );
}

function MessageDetails({ message }: { readonly message: BlueprintMessage }) {
  return (
    <Section
      title="Message"
      action={
        <RemoveButton
          label={`Delete ${message.name}`}
          onRemove={() => editDraft((blueprint) => removeMessage(blueprint, message.name))}
        />
      }
    >
      <MessageFields message={message} onRename={(name) => select({ type: "message", name })} />
    </Section>
  );
}

function TransitionDetails({
  blueprint,
  transition,
}: {
  readonly blueprint: Blueprint;
  readonly transition: BlueprintTransition;
}) {
  const { id, from, on, branches } = transition;
  const change = (patch: Parameters<typeof updateTransition>[2]) =>
    editDraft((blueprint) => updateTransition(blueprint, id, patch));
  const replaceBranch = (index: number, next: Branch) =>
    change({ branches: branches.map((branch, at) => (at === index ? next : branch)) });
  const message =
    on.type === "message" ? blueprint.messages.find(({ name }) => name === on.message) : undefined;
  const targets = blueprint.states
    .filter(({ initial }) => initial === undefined)
    .map(({ id }) => ({ value: id, label: getStatePath(blueprint, id) }));
  return (
    <>
      <Section
        title={`From ${findState(blueprint, from).name}`}
        action={
          <RemoveButton
            label="Delete transition"
            onRemove={() => editDraft((blueprint) => removeTransition(blueprint, id))}
          />
        }
      >
        {on.type === "message" && message ? (
          <>
            <MessageFields message={message} />
            <Labeled label="Sent by itself after">
              <CodeInput
                key={id}
                placeholder="never, or like 30 seconds"
                value={on.after ?? ""}
                onFinish={(after) =>
                  change({
                    on: { type: "message", message: on.message, ...(after !== "" && { after }) },
                  })
                }
              />
            </Labeled>
          </>
        ) : null}
        {on.type === "outcome" ? (
          <p>
            When {on.program} ends with {on.outcome}.
          </p>
        ) : null}
        {on.type === "failure" ? <p>When {on.program} fails.</p> : null}
        {on.type === "completion" ? (
          <p>When it completes with {findState(blueprint, on.child).name}.</p>
        ) : null}
      </Section>
      {branches.map((branch, index) => {
        const { name, fields } = findState(blueprint, branch.to);
        const isLast = index === branches.length - 1;
        const { starts, ...rest } = branch;
        const program = canStartProgram(transition) ? getProgramsOf(blueprint, branch.to)[0] : null;
        return (
          <Section
            // oxlint-disable-next-line react/no-array-index-key -- a branch is its place in the order
            key={`${id}/${index}`}
            title={
              branches.length === 1 ? `To ${name}` : isLast ? `Otherwise ${name}` : `To ${name}`
            }
            action={
              branches.length > 1 ? (
                <Button
                  tone="quiet"
                  className="px-1.5!"
                  aria-label={`Remove the branch to ${name}`}
                  onClick={() => change({ branches: branches.filter((_, at) => at !== index) })}
                >
                  <XIcon className="size-3.5" />
                </Button>
              ) : null
            }
          >
            <Select
              aria-label="Target state"
              options={targets}
              value={branch.to}
              onSelect={(to) =>
                replaceBranch(index, {
                  ...makeBranch(blueprint, transition, to),
                  ...(branch.when !== undefined && { when: branch.when }),
                })
              }
            />
            {program && branch.to === from ? (
              <Checkbox
                label={`Starts ${program.name} again`}
                isChecked={starts !== undefined}
                onCheck={(isOn) =>
                  replaceBranch(index, { ...rest, ...(isOn && { starts: program.name }) })
                }
              />
            ) : program ? (
              <p className="text-dim">Starts {program.name}.</p>
            ) : null}
            {isLast ? null : (
              <Labeled label="When">
                <CodeInput
                  placeholder="state.count > 3"
                  value={branch.when ?? ""}
                  onFinish={(when) => replaceBranch(index, { ...branch, when })}
                />
              </Labeled>
            )}
            {fields.map((field) => (
              <Labeled key={field.name} label={`${field.name} =`}>
                <CodeInput
                  placeholder={inferValue(blueprint, transition, branch.to, field)}
                  value={branch.values[field.name] ?? ""}
                  onFinish={(expression) => {
                    const { [field.name]: _previous, ...others } = branch.values;
                    replaceBranch(index, {
                      ...branch,
                      values: expression === "" ? others : { ...others, [field.name]: expression },
                    });
                  }}
                />
              </Labeled>
            ))}
          </Section>
        );
      })}
      {on.type === "message" ? (
        <div className="px-3 py-3">
          <Button
            onClick={() =>
              change({ branches: [{ to: from, when: "false", values: {} }, ...branches] })
            }
          >
            <PlusIcon className="size-3.5" /> Branch
          </Button>
        </div>
      ) : null}
    </>
  );
}

function ProgramDetails({
  blueprint,
  program,
}: {
  readonly blueprint: Blueprint;
  readonly program: BlueprintProgram;
}) {
  const { name, input, outcomes, canFail, accepts, emits } = program;
  const change = (patch: Partial<BlueprintProgram>) =>
    editDraft((blueprint) => updateProgram(blueprint, name, patch));
  const states = new Set(blueprint.states.map((state) => state.name));
  const toggle = (names: readonly string[], name: string, isOn: boolean) =>
    isOn ? [...names, name] : names.filter((other) => other !== name);
  return (
    <>
      <Section
        title="Program"
        action={
          <RemoveButton
            label={`Delete ${name}`}
            onRemove={() => editDraft((blueprint) => removeProgram(blueprint, name))}
          />
        }
      >
        <Labeled label="Name">
          <NameInput
            key={name}
            name={name}
            onRename={(next) => {
              change({ name: next });
              select({ type: "program", name: next });
            }}
          />
        </Labeled>
        <Checkbox label="Can fail" isChecked={canFail} onCheck={(canFail) => change({ canFail })} />
      </Section>
      <Section title="Input, taken from the state">
        <FieldList fields={input} onChange={(input) => change({ input })} />
      </Section>
      <Section
        title="Outcomes"
        action={
          <Button
            tone="quiet"
            onClick={() =>
              change({
                outcomes: [
                  ...outcomes,
                  { name: makeOutcomeName(blueprint, `${name}Outcome`), fields: [] },
                ],
              })
            }
          >
            <PlusIcon className="size-3.5" /> Outcome
          </Button>
        }
      >
        {outcomes.map((outcome, index) => {
          const replace = (patch: Partial<typeof outcome>) =>
            change({
              outcomes: outcomes.map((other, at) =>
                at === index ? { ...other, ...patch } : other,
              ),
            });
          return (
            // oxlint-disable-next-line react/no-array-index-key -- renaming must not remount the input
            <div key={index} className="grid gap-1.5 rounded border border-line p-2">
              <div className="grid grid-cols-[1fr_1.75rem] gap-1">
                <NameInput name={outcome.name} onRename={(name) => replace({ name })} />
                <Button
                  tone="quiet"
                  className="px-0!"
                  aria-label={`Remove ${outcome.name}`}
                  onClick={() => change({ outcomes: outcomes.filter((_, at) => at !== index) })}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
              {states.has(outcome.name) ? (
                <p className="text-dim">The program returns this state itself.</p>
              ) : (
                <FieldList fields={outcome.fields} onChange={(fields) => replace({ fields })} />
              )}
            </div>
          );
        })}
      </Section>
      <Section title="Messages">
        {blueprint.messages.map((message) => (
          <div key={message.name} className="grid grid-cols-[1fr_auto_auto] gap-3">
            <span className="truncate py-0.5 font-mono text-xs">{message.name}</span>
            <Checkbox
              label="sends"
              isChecked={emits.includes(message.name)}
              onCheck={(isOn) => change({ emits: toggle(emits, message.name, isOn) })}
            />
            <Checkbox
              label="gets"
              isChecked={accepts.includes(message.name)}
              onCheck={(isOn) => change({ accepts: toggle(accepts, message.name, isOn) })}
            />
          </div>
        ))}
      </Section>
    </>
  );
}

function ChartDetails({ blueprint }: { readonly blueprint: Blueprint }) {
  return (
    <>
      <Section title="Actor">
        <Labeled label="Name">
          <NameInput
            name={blueprint.name}
            onRename={(name) =>
              editDraft((blueprint) => ({ ...blueprint, name, rootName: `${name}State` }))
            }
          />
        </Labeled>
      </Section>
      <Section title="On the canvas">
        <ul className="grid gap-1.5 text-dim">
          <li>Double-click to add a state.</li>
          <li>Drag a pin to a state to connect them, or to nothing to make a new one.</li>
          <li>Double-click inside a container to add a state there.</li>
          <li>Give a wire the name of another message to reuse that message.</li>
          <li>Delete removes what's selected. Ctrl+Z takes it back.</li>
        </ul>
      </Section>
    </>
  );
}

/** The form for what's selected. On a chart from code it only shows. */
export function Details({
  blueprint,
  selection,
  isEditable,
}: {
  readonly blueprint: Blueprint;
  readonly selection: Selection | null;
  readonly isEditable: boolean;
}) {
  const renderSelection = () => {
    if (selection?.type === "state") {
      const state = blueprint.states.find(({ id }) => id === selection.id);
      return state && <StateDetails blueprint={blueprint} state={state} />;
    }
    if (selection?.type === "transition") {
      const transition = blueprint.transitions.find(({ id }) => id === selection.id);
      return transition && <TransitionDetails blueprint={blueprint} transition={transition} />;
    }
    if (selection?.type === "message") {
      const message = blueprint.messages.find(({ name }) => name === selection.name);
      return message && <MessageDetails message={message} />;
    }
    const program = blueprint.programs.find(({ name }) => name === selection?.name);
    return program && <ProgramDetails blueprint={blueprint} program={program} />;
  };
  return (
    <fieldset disabled={!isEditable} className="min-w-0">
      {renderSelection() ??
        (isEditable ? (
          <ChartDetails blueprint={blueprint} />
        ) : (
          <p className="px-3 py-3 text-dim">
            Select a state, a wire, a message or a program to see it. This chart comes from code:
            edit a copy to change it.
          </p>
        ))}
    </fieldset>
  );
}
