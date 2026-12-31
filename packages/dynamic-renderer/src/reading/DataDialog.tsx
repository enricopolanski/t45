import { isClassName } from "@t45/contracts/models/Blueprint";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";

import {
  describeType,
  type Field,
  type FieldType,
  getOptions,
  isSameType,
  isUndescribed,
} from "../model/blueprint.ts";
import { findFieldProblems, isTaken } from "../model/findFieldProblems.ts";
import { DataChoicesContext, DataEditor, readOptions } from "./DataEditor.tsx";
import { describeFields, Details, type DetailsView } from "./Details.tsx";
import { Small } from "./WordsInput.tsx";
import { nameField, toLabel, toName, toTitle } from "./words.ts";

const border = { borderColor: "#cbd2d9", background: "#fff" };

const getInside = (type: FieldType) =>
  typeof type !== "string" && type.type === "list" ? type.of : type;
/** Whether both say the same to people. Two data types can hold the same and still be two things. */
const isSameChoice = (one: FieldType, other: FieldType) =>
  describeType(one) === describeType(other) &&
  (typeof one === "string" || typeof other === "string" || one.type !== "link"
    ? true
    : isSameType(one, other));

const simple: readonly FieldType[] = ["string", "number", "boolean", "date", "file", "url"];

const tabs = { simple: "Simple", existing: "Existing", new: "New" } as const;
type Tab = keyof typeof tabs;

function Choice({
  name,
  isChosen,
  onChoose,
  children,
}: {
  readonly name: string;
  readonly isChosen: boolean;
  readonly onChoose: () => void;
  readonly children: ReactNode;
}) {
  return (
    <label className="flex items-baseline gap-2 rounded px-2 py-1 hover:bg-[#eef2f6] has-checked:bg-[#e8eefb]">
      <input type="radio" name={name} checked={isChosen} onChange={onChoose} />
      <span>{children}</span>
    </label>
  );
}

function TextBox({
  label,
  value,
  placeholder,
  isFirst = false,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly isFirst?: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <label className="grid gap-1">
      {label}
      <input
        autoFocus={isFirst}
        className="rounded border px-2 py-1"
        style={border}
        value={value}
        placeholder={placeholder}
        onChange={({ target }) => onChange(target.value)}
      />
    </label>
  );
}

/** Asks what some data is: something simple, something T45 knows already, or something new to describe. */
function DataDialog({
  field,
  others,
  onFinish,
  onClose,
}: {
  /** The data to change; without it, new data is added. */
  readonly field?: Field | undefined;
  /** The data beside it, whose names it can't have. */
  readonly others: readonly Field[];
  readonly onFinish: (field: Field) => void;
  readonly onClose: () => void;
}) {
  const { dataTypes, collections, creating, renderCollection } = useContext(DataChoicesContext);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    dialog.current?.querySelector("input[name=data]:checked")?.scrollIntoView({ block: "nearest" });
  }, []);

  const before = field && getInside(field.type);
  const [words, setWords] = useState(field ? toLabel(field) : "");
  const [isList, setIsList] = useState(field !== undefined && before !== field.type);
  const [type, setType] = useState<FieldType | undefined>(before);
  const [options, setOptions] = useState(getOptions(before ?? "string")?.join(", ") ?? "");
  const [tab, setTab] = useState<Tab>(
    before === undefined || simple.some((one) => one === before) || getOptions(before)
      ? "simple"
      : "existing",
  );
  const [view, setView] = useState<DetailsView>("example");
  const [kind, setKind] = useState("");
  const [fields, setFields] = useState<readonly Field[]>([]);
  const [hasCollection, setHasCollection] = useState(false);
  const [collection, setCollection] = useState<string>();
  const [key, setKey] = useState<string>();
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string>();

  const records = collections.map(({ id, title, dataType }) => {
    const known = dataTypes.find(({ name }) => name === dataType);
    const link: FieldType = {
      type: "link",
      collectionId: id,
      ...(known && { orNew: { type: "group", fields: known.fields, dataType: known.name } }),
    };
    return { title, type: link };
  });
  const groups = dataTypes.map(({ name, fields }) => ({
    title: toTitle(name),
    type: { type: "group", fields, dataType: name } satisfies FieldType,
  }));
  const isChosen = (one: FieldType) => type !== undefined && isSameChoice(type, one);
  const isChoice = typeof type === "object" && type.type === "choice";
  // Whatever was drawn some other way, such as by the assistant, stays possible.
  const isOther =
    before !== undefined &&
    getOptions(before) === undefined &&
    ![...simple, ...[...records, ...groups].map(({ type }) => type)].some((one) =>
      isSameChoice(before, one),
    );

  const kindName = toName(kind);
  const title = collection ?? (kind.trim() === "" ? "" : `${kind.trim()}s`);
  const keys = fields.filter(
    ({ type }) => type === "string" || (typeof type === "object" && type.type === "link"),
  );
  const keyName = keys.some(({ name }) => name === key) ? key : keys[0]?.name;
  const isSame = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
  const findMistake = () => {
    // A name is enough to go on with: what it is made of can be said later.
    if (kindName === "" || (hasCollection && fields.length === 0)) return "";
    if (!isClassName(kindName)) return "Use letters and numbers, starting with a letter.";
    if (dataTypes.some(({ name }) => isSame(name, kindName)))
      return "There is already a data type with this name.";
    if (hasCollection && keyName === undefined)
      return "Records are told apart by a text, so describe one, such as a name or a number.";
    if (hasCollection && collections.some((other) => isSame(other.title, title.trim())))
      return "There is already a collection with this name.";
    return findFieldProblems(fields, toTitle(kindName))[0];
  };
  const mistake = tab === "new" ? findMistake() : undefined;

  const chosenTitle = [...records, ...groups].find(({ type }) => isChosen(type))?.title;
  const suggested = tab === "new" ? kind.trim() : tab === "existing" ? (chosenTitle ?? "") : "";
  const called = words.trim() || suggested.toLowerCase();
  const isRepeated = called !== "" && isTaken(called, others);
  const isReady =
    toName(called) !== "" &&
    !isRepeated &&
    !isBusy &&
    (tab === "new"
      ? mistake === undefined && (!hasCollection || title.trim() !== "")
      : type !== undefined && (!isChoice || readOptions(options).length > 0));

  const finish = (inside: FieldType) => {
    const names = others.map(({ name }) => name);
    const { type: _, ...same } = field ?? { type: "", name: "" };
    onFinish({
      ...(field && called === toLabel(field) ? same : nameField(called, names)),
      type: isList ? { type: "list", of: inside } : inside,
    });
    onClose();
  };
  const create = async () => {
    if (!creating) return;
    const made: FieldType = { type: "group", fields, dataType: kindName };
    setIsBusy(true);
    setError(undefined);
    try {
      await creating.createDataType({ name: kindName, description: "", fields });
    } catch (cause) {
      setError(creating.describeFailure(cause));
      setIsBusy(false);
      return;
    }
    if (!hasCollection || keyName === undefined) return finish(made);
    try {
      const collectionId = await creating.createCollection({
        title: title.trim(),
        dataType: kindName,
        key: fields.find(({ name }) => name === keyName)!,
      });
      finish({ type: "link", collectionId, orNew: made });
    } catch (cause) {
      // The data type is there by now, so that is what to go on with.
      setType(made);
      setTab("existing");
      setError(
        `${toTitle(kindName)} is saved, but its collection isn't: ${creating.describeFailure(cause)}`,
      );
      setIsBusy(false);
    }
  };
  const submit = () => {
    if (!isReady) return;
    if (tab === "new") return void create();
    finish(isChoice ? { type: "choice", options: readOptions(options) } : type!);
  };

  const renderExisting = (
    label: string,
    choices: readonly { readonly title: string; readonly type: FieldType }[],
  ) =>
    choices.length === 0 ? null : (
      <fieldset className="grid">
        <legend style={{ color: "#7b8794" }}>{label}</legend>
        {choices.map(({ title, type }) => (
          <Choice key={title} name="data" isChosen={isChosen(type)} onChoose={() => setType(type)}>
            {title}
          </Choice>
        ))}
      </fieldset>
    );

  const renderInside = () => {
    if (typeof type === "object" && type.type === "link")
      return renderCollection?.({
        collectionId: type.collectionId,
        isList,
        canBeNew: type.orNew !== undefined,
        view,
        onChangeView: setView,
      });
    if (typeof type === "object" && type.type === "group")
      return (
        <Details
          title={chosenTitle ?? describeType(type)}
          note={isList ? "New ones each time" : "A new one each time"}
          details={describeFields(type.fields, collections)}
        />
      );
    return <p style={{ color: "#7b8794" }}>Choose one to see what's in it.</p>;
  };

  return (
    <dialog
      ref={dialog}
      aria-label={field ? "Change data" : "Add data"}
      className="mx-auto mt-[7.5vh] w-[54rem] max-w-[calc(100vw-2rem)] rounded-lg border p-0 shadow-xl backdrop:bg-black/30"
      style={{ borderColor: "#dde3ea", background: "#fff", color: "#1f2933", fontSize: 13 }}
      // Nothing typed here is in the drawing yet, which may be watched for unsaved words.
      onInput={(event) => event.stopPropagation()}
      onCancel={(event) => {
        if (isBusy) event.preventDefault();
      }}
      onClose={onClose}
    >
      <div className="grid max-h-[85vh] gap-3 overflow-y-auto p-4">
        <h2 style={{ fontWeight: 650, fontSize: 15 }}>{field ? "Change data" : "Add data"}</h2>
        <div className="grid grid-cols-[1fr_auto] items-end gap-3">
          <TextBox
            isFirst
            label="Name"
            value={words}
            placeholder={suggested.toLowerCase() || "e.g. price"}
            onChange={setWords}
          />
          <div role="group" aria-label="How many" className="flex pb-0.5">
            <Choice name="count" isChosen={!isList} onChoose={() => setIsList(false)}>
              one
            </Choice>
            <Choice name="count" isChosen={isList} onChoose={() => setIsList(true)}>
              a list
            </Choice>
          </div>
        </div>
        {isRepeated ? <Mistake text="This name is already used here." /> : null}

        <div role="tablist" className="flex gap-1 border-b" style={{ borderColor: "#dde3ea" }}>
          {(Object.keys(tabs) as Tab[])
            .filter((one) => one !== "new" || creating !== undefined)
            .map((one) => (
              <button
                key={one}
                type="button"
                role="tab"
                aria-selected={tab === one}
                disabled={isBusy}
                className="px-3 py-1.5"
                style={{
                  color: tab === one ? "#2458b8" : "#52606d",
                  borderBottom: `2px solid ${tab === one ? "#2458b8" : "transparent"}`,
                }}
                onClick={() => setTab(one)}
              >
                {tabs[one]}
              </button>
            ))}
        </div>

        {tab === "simple" ? (
          <div className="grid gap-1">
            <div className="grid grid-cols-3">
              {simple.map((one) => (
                <Choice
                  key={describeType(one)}
                  name="data"
                  isChosen={isChosen(one)}
                  onChoose={() => setType(one)}
                >
                  {describeType(one)}
                </Choice>
              ))}
              <Choice
                name="data"
                isChosen={isChoice}
                onChoose={() => setType({ type: "choice", options: [] })}
              >
                choice
              </Choice>
            </div>
            {isChoice ? (
              <TextBox
                label="One of these"
                value={options}
                placeholder="new, paid, overdue"
                onChange={setOptions}
              />
            ) : null}
          </div>
        ) : tab === "existing" ? (
          <div className="grid h-[min(27rem,85vh-14rem)] grid-rows-[2fr_3fr] gap-4 md:grid-cols-[15rem_1fr] md:grid-rows-1">
            <div className="grid min-h-0 content-start gap-2 overflow-y-auto">
              {isOther ? (
                <fieldset>
                  <legend style={{ color: "#7b8794" }}>As it is</legend>
                  <Choice name="data" isChosen={isChosen(before)} onChoose={() => setType(before)}>
                    {describeType(before, collections)}
                  </Choice>
                </fieldset>
              ) : null}
              {renderExisting("Collections", records)}
              {renderExisting("Data types", groups)}
              {records.length + groups.length === 0 ? (
                <p style={{ color: "#7b8794" }}>There are no collections or data types yet.</p>
              ) : null}
            </div>
            {records.length + groups.length === 0 && !isOther ? null : renderInside()}
          </div>
        ) : (
          <fieldset className="grid gap-3" disabled={isBusy}>
            <TextBox
              label="What is it?"
              value={kind}
              placeholder="e.g. Article"
              onChange={setKind}
            />
            <DataEditor title="made of" owner="new" fields={fields} onChange={setFields} />
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={hasCollection}
                onChange={({ target }) => setHasCollection(target.checked)}
              />
              Also create a collection for it
            </label>
            {hasCollection ? (
              <div className="grid grid-cols-2 gap-3 pl-6">
                <TextBox label="Name of the collection" value={title} onChange={setCollection} />
                <label className="grid gap-1">
                  Records are told apart by
                  <select
                    className="rounded border px-2 py-1"
                    style={border}
                    value={keyName ?? ""}
                    onChange={({ target }) => setKey(target.value)}
                  >
                    {keys.map((field) => (
                      <option key={field.name} value={field.name}>
                        {toLabel(field)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            ) : null}
            {mistake ? <Mistake text={mistake} /> : null}
          </fieldset>
        )}
        {error === undefined ? null : <Mistake text={error} />}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            className="rounded border px-3 py-1"
            style={border}
            disabled={isBusy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="rounded px-3 py-1 disabled:opacity-50"
            style={{ background: "#2458b8", color: "#fff" }}
            disabled={!isReady}
            onClick={submit}
          >
            {field ? "Change" : tab === "new" ? "Create and add" : "Add"}
          </button>
        </div>
      </div>
    </dialog>
  );
}

const Mistake = ({ text }: { readonly text: string }) => (
  <p role="alert" style={{ color: "#b3432f" }}>
    {text}
  </p>
);

/** Data as a short list. What each one is, and what it is made of, is said in a dialog. */
export function DataList({
  title,
  add = "+ data",
  fields,
  missing = [],
  onChange,
}: {
  readonly title: string;
  /** What adds the first one. */
  readonly add?: string;
  readonly fields: readonly Field[];
  /** The names of those that still have to come from somewhere. */
  readonly missing?: readonly string[];
  readonly onChange: (fields: readonly Field[]) => void;
}) {
  const { collections } = useContext(DataChoicesContext);
  const [asked, setAsked] = useState<number>();
  return (
    <div
      role="group"
      aria-label={title}
      className="flex flex-wrap items-center gap-1"
      style={{ minHeight: 24, fontSize: 12 }}
    >
      {fields.length === 0 ? null : <span style={{ color: "#7b8794" }}>{title}</span>}
      {fields.map((field, index) => {
        const open = [
          ...(missing.includes(field.name) ? ["missing"] : []),
          ...(isUndescribed(field.type) ? ["not described yet"] : []),
        ].join(", ");
        return (
          <span
            key={field.name}
            className="inline-flex items-center rounded border"
            style={{ borderColor: "#dde3ea", background: "#f7f9fb" }}
          >
            <button
              type="button"
              aria-label={`Change ${toLabel(field)}: ${describeType(field.type, collections)}${open && `, ${open}`}`}
              className="px-1.5"
              onClick={() => setAsked(index)}
            >
              {toLabel(field)}
              {open ? <span style={{ color: "#9a5b00" }}> – {open}</span> : null}
            </button>
            <Small
              label={`Remove ${toLabel(field)}`}
              onClick={() => onChange(fields.toSpliced(index, 1))}
            >
              ×
            </Small>
          </span>
        );
      })}
      <Small onClick={() => setAsked(fields.length)}>{fields.length === 0 ? add : "+ data"}</Small>
      {asked === undefined ? null : (
        <DataDialog
          field={fields[asked]}
          others={fields.toSpliced(asked, 1)}
          onFinish={(field) => onChange(fields.toSpliced(asked, 1, field))}
          onClose={() => setAsked(undefined)}
        />
      )}
    </div>
  );
}

/** Which of the data at hand is taken: nothing is, unless someone ticks it. */
export function DataPicker({
  title,
  offered,
  picked,
  needed = [],
  onChange,
}: {
  readonly title: string;
  readonly offered: readonly Field[];
  readonly picked: readonly string[];
  /** The names of those that have to be picked. */
  readonly needed?: readonly string[];
  readonly onChange: (picked: readonly string[]) => void;
}) {
  if (offered.length === 0) return null;
  return (
    <div
      role="group"
      aria-label={title}
      className="flex flex-wrap items-center gap-x-2"
      style={{ color: "#52606d", fontSize: 12 }}
    >
      {title}
      {offered.map((field) => (
        <label key={field.name} className="inline-flex items-center gap-1">
          <input
            type="checkbox"
            checked={picked.includes(field.name)}
            onChange={({ target }) =>
              onChange(
                target.checked
                  ? [...picked, field.name]
                  : picked.filter((name) => name !== field.name),
              )
            }
          />
          {toLabel(field)}
          {needed.includes(field.name) && !picked.includes(field.name) ? (
            <span style={{ color: "#9a5b00" }}>(needed)</span>
          ) : null}
        </label>
      ))}
    </div>
  );
}
