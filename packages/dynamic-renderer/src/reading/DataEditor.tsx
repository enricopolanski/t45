import { createContext, useContext } from "react";

import { describeType, type Field, type FieldType } from "../model/blueprint.ts";
import type { NamedType } from "../model/dataTypes.ts";
import { makeUnique } from "../model/editBlueprint.ts";
import { expectWords, Small, Words } from "./WordsInput.tsx";
import { nameField, toLabel } from "./words.ts";

/** The data types that people can choose besides text, numbers and so on. */
export const DataTypesContext = createContext<readonly NamedType[]>([]);

/** The group that a type is, or is a list of. */
function getGroup(type: FieldType): Extract<FieldType, { type: "group" }> | undefined {
  if (typeof type === "string") return undefined;
  return type.type === "group" ? type : getGroup(type.of);
}
function setGroupFields(type: FieldType, fields: readonly Field[]): FieldType {
  if (typeof type === "string") return type;
  return type.type === "group"
    ? { ...type, fields }
    : { ...type, of: setGroupFields(type.of, fields) };
}

/** What people choose from. A group keeps its fields when it becomes a list of groups, and back. */
function getChoices(current: FieldType, dataTypes: readonly NamedType[]) {
  const single: readonly FieldType[] = [
    "string",
    "number",
    "boolean",
    { type: "group", fields: getGroup(current)?.fields ?? [] },
    ...dataTypes.map(({ name, fields }): FieldType => ({ type: "group", fields, dataType: name })),
  ];
  const choices = [...single, ...single.map((of): FieldType => ({ type: "list", of }))];
  const byName = new Map(choices.map((type) => [describeType(type), type]));
  // Code can have types that nobody can choose here, such as a list of lists.
  return byName.set(describeType(current), current);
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
  onChange,
}: {
  readonly title: string;
  /** Tells these fields from those of others. */
  readonly owner: string;
  readonly fields: readonly Field[];
  readonly onChange: (fields: readonly Field[]) => void;
}) {
  const dataTypes = useContext(DataTypesContext);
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
        const choices = getChoices(type, dataTypes);
        const inside = getGroup(type);
        const key = `${owner}.${index}`;
        return (
          <div key={key}>
            <div className="flex flex-wrap items-center" style={{ minHeight: 24 }}>
              <Words
                label="Name of the data"
                of={key}
                value={words}
                onFinish={(words) => change({ ...nameField(words), type })}
              />
              <select
                aria-label={`What ${words} is`}
                value={describeType(type)}
                className="ml-1 rounded px-1 hover:bg-[#eef2f6]"
                style={{ background: "#f7f9fb", border: "1px solid #dde3ea", fontSize: 12 }}
                onChange={({ target }) => change({ ...field, type: choices.get(target.value)! })}
              >
                {[...choices.keys()].map((choice) => (
                  <option key={choice}>{choice}</option>
                ))}
              </select>
              <Small label={`Remove ${words}`} onClick={() => onChange(fields.toSpliced(index, 1))}>
                ×
              </Small>
            </div>
            {inside?.dataType !== undefined ? (
              <div style={{ marginLeft: 20, color: "#7b8794", fontSize: 12 }}>
                {inside.fields.map(toLabel).join(", ")}
              </div>
            ) : inside ? (
              <DataEditor
                title={`${typeof type !== "string" && type.type === "list" ? "each " : ""}made of`}
                owner={key}
                fields={inside.fields}
                onChange={(fields) => change({ ...field, type: setGroupFields(type, fields) })}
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
