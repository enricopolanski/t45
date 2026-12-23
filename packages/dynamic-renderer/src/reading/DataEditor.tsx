import { type ContextType, createContext, useContext } from "react";

import { describeType, type Field, type FieldType, type Linkable } from "../model/blueprint.ts";
import type { NamedType } from "../model/dataTypes.ts";
import { makeUnique } from "../model/editBlueprint.ts";
import { isTaken } from "../model/findFieldProblems.ts";
import { expectWords, Small, Words } from "./WordsInput.tsx";
import { nameField, toLabel } from "./words.ts";

/** What people can choose besides text, numbers and so on: data types, and records of collections. */
export const DataChoicesContext = createContext<{
  readonly dataTypes: readonly NamedType[];
  readonly collections: readonly Linkable[];
}>({ dataTypes: [], collections: [] });

/** The group that a type is, or is a list of. */
function getGroup(type: FieldType): Extract<FieldType, { type: "group" }> | undefined {
  if (typeof type === "string" || type.type === "choice" || type.type === "link") return undefined;
  return type.type === "group" ? type : getGroup(type.of);
}
/** What there is to choose from, when the type is a choice, or a list of them. */
function getOptions(type: FieldType): readonly string[] | undefined {
  if (typeof type === "string" || type.type === "group" || type.type === "link") return undefined;
  return type.type === "choice" ? type.options : getOptions(type.of);
}
const readOptions = (words: string) => [
  ...new Set(
    words
      .split(",")
      .map((option) => option.trim())
      .filter(Boolean),
  ),
];
/** The type with another one in the place of what it is, or is a list of. */
const replaceInside = (type: FieldType, next: FieldType): FieldType =>
  typeof type !== "string" && type.type === "list"
    ? { ...type, of: replaceInside(type.of, next) }
    : next;

/** What people choose from, by what they read, in groups. A group keeps its fields when it becomes a list of groups, and back. */
function getChoices(
  current: FieldType,
  { dataTypes, collections }: ContextType<typeof DataChoicesContext>,
) {
  const simple: readonly FieldType[] = [
    "string",
    "number",
    "boolean",
    "date",
    "file",
    "url",
    { type: "choice", options: getOptions(current) ?? [] },
    { type: "group", fields: getGroup(current)?.fields ?? [] },
  ];
  const named = dataTypes.map(({ name, fields }): FieldType => ({
    type: "group",
    fields,
    dataType: name,
  }));
  const links = collections.map(({ id }): FieldType => ({ type: "link", collectionId: id }));
  const groups: readonly (readonly [string, readonly FieldType[]])[] = [
    ["Data", simple],
    ["Data types", named],
    ["Records of collections", links],
    ["Lists", [...simple, ...named, ...links].map((of) => ({ type: "list", of }))],
  ];
  const offered = groups.map(
    ([label, types]) =>
      [label, new Map(types.map((type) => [describeType(type, collections), type]))] as const,
  );
  // Code can have types that nobody can choose here, such as a list of lists.
  const name = describeType(current, collections);
  const isOffered = offered.some(([, types]) => types.has(name));
  return isOffered ? offered : [...offered, ["Other", new Map([[name, current]])] as const];
}

const addField = (fields: readonly Field[], owner: string): readonly Field[] => {
  const name = makeUnique(
    "newData",
    fields.map(({ name }) => name),
  );
  expectWords(`${owner}.${fields.length}`);
  return [...fields, { name, type: "string" }];
};

export function AddData({
  owner,
  fields,
  words = "+ data",
  onChange,
}: {
  readonly owner: string;
  readonly fields: readonly Field[];
  readonly words?: string;
  readonly onChange: (fields: readonly Field[]) => void;
}) {
  return <Small onClick={() => onChange(addField(fields, owner))}>{words}</Small>;
}

/** Data by name, each with what it is: what a message comes with, what a step keeps, what is in a group. */
export function DataEditor({
  title,
  owner,
  fields,
  saved = [],
  onChange,
}: {
  readonly title: string;
  /** Tells these fields from those of others. */
  readonly owner: string;
  readonly fields: readonly Field[];
  /** Those that others know by name already: their name in code stays when people call them something else. */
  readonly saved?: readonly Field[];
  readonly onChange: (fields: readonly Field[]) => void;
}) {
  const context = useContext(DataChoicesContext);
  return (
    <div
      role="group"
      aria-label={title}
      style={{ marginLeft: 10, paddingLeft: 10, borderLeft: "1px solid #cbd2d9" }}
    >
      <div style={{ color: "#7b8794", fontSize: 12 }}>{title}</div>
      {fields.map((field, index) => {
        const { type } = field;
        const words = toLabel(field);
        const change = (next: Field) => onChange(fields.with(index, next));
        const choices = getChoices(type, context);
        const inside = getGroup(type);
        const options = getOptions(type);
        const others = fields.toSpliced(index, 1);
        const known = saved.find(({ name }) => name === field.name);
        const key = `${owner}.${index}`;
        return (
          <div key={key}>
            <div className="flex flex-wrap items-center" style={{ minHeight: 24 }}>
              <Words
                label="Name of the data"
                of={key}
                value={words}
                onFinish={(words) =>
                  change({
                    ...nameField(
                      words,
                      others.map(({ name }) => name),
                      known?.name,
                    ),
                    type,
                  })
                }
              />
              <select
                aria-label={`What ${words} is`}
                value={describeType(type, context.collections)}
                className="ml-1 rounded px-1 hover:bg-[#eef2f6]"
                style={{ background: "#f7f9fb", border: "1px solid #dde3ea", fontSize: 12 }}
                onChange={({ target }) => {
                  const chosen = choices.find(([, types]) => types.has(target.value));
                  if (chosen) change({ ...field, type: chosen[1].get(target.value)! });
                }}
              >
                {choices.map(([label, types]) =>
                  types.size === 0 ? null : (
                    <optgroup key={label} label={label}>
                      {[...types.keys()].map((choice) => (
                        <option key={choice}>{choice}</option>
                      ))}
                    </optgroup>
                  ),
                )}
              </select>
              <Small label={`Remove ${words}`} onClick={() => onChange(fields.toSpliced(index, 1))}>
                ×
              </Small>
              {isTaken(words, others) ? (
                <span role="alert" style={{ color: "#b3432f", fontSize: 12 }}>
                  This name is already used here.
                </span>
              ) : null}
            </div>
            {options && (
              <div style={{ marginLeft: 20, color: "#7b8794", fontSize: 12 }}>
                one of
                <Words
                  label={`What to choose from for ${words}`}
                  value={options.join(", ") || "…, …"}
                  onFinish={(words) =>
                    change({
                      ...field,
                      type: replaceInside(type, { type: "choice", options: readOptions(words) }),
                    })
                  }
                />
              </div>
            )}
            {inside?.dataType !== undefined ? (
              <div style={{ marginLeft: 20, color: "#7b8794", fontSize: 12 }}>
                {inside.fields.map(toLabel).join(", ")}
              </div>
            ) : inside ? (
              <DataEditor
                title={`${typeof type !== "string" && type.type === "list" ? "each " : ""}made of`}
                owner={key}
                fields={inside.fields}
                saved={(known && getGroup(known.type)?.fields) ?? []}
                onChange={(fields) =>
                  change({ ...field, type: replaceInside(type, { ...inside, fields }) })
                }
              />
            ) : null}
          </div>
        );
      })}
      <AddData owner={owner} fields={fields} onChange={onChange} />
    </div>
  );
}

/** Which of the data that a step keeps the work in it gets to see. */
export function UsedData({
  keeps,
  uses,
  onChange,
}: {
  readonly keeps: readonly Field[];
  readonly uses: readonly Field[];
  readonly onChange: (uses: readonly Field[]) => void;
}) {
  const isUsed = ({ name }: Field) => uses.some((used) => used.name === name);
  // The work may need something that this step doesn't keep: it stays in sight, to take it away.
  const missing = uses.filter(({ name }) => !keeps.some((kept) => kept.name === name));
  const offered = [...keeps, ...missing];
  if (offered.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2" style={{ color: "#52606d", fontSize: 12 }}>
      uses
      {offered.map((field) => (
        <label key={field.name} className="inline-flex items-center gap-1">
          <input
            type="checkbox"
            checked={isUsed(field)}
            onChange={() =>
              onChange(
                isUsed(field) ? uses.filter(({ name }) => name !== field.name) : [...uses, field],
              )
            }
          />
          {toLabel(field)}
        </label>
      ))}
    </div>
  );
}
