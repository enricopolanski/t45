import { describeType, type Field, type FieldType } from "../model/blueprint.ts";
import { makeUnique } from "../model/editBlueprint.ts";
import { expectWords, Small, Words } from "./WordsInput.tsx";
import { toFieldName, toWords } from "./words.ts";

/** The fields of the group a type is, or is a list of. */
function getGroupFields(type: FieldType): readonly Field[] | undefined {
  if (typeof type === "string") return undefined;
  return type.type === "group" ? type.fields : getGroupFields(type.of);
}
function setGroupFields(type: FieldType, fields: readonly Field[]): FieldType {
  if (typeof type === "string") return type;
  return type.type === "group"
    ? { ...type, fields }
    : { ...type, of: setGroupFields(type.of, fields) };
}

/** What people choose from. A group keeps its fields when it becomes a list of groups, and back. */
function getChoices(current: FieldType) {
  const single: readonly FieldType[] = [
    "string",
    "number",
    "boolean",
    { type: "group", fields: getGroupFields(current) ?? [] },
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
  return (
    <div
      role="group"
      aria-label={title}
      style={{ marginLeft: 10, paddingLeft: 10, borderLeft: "1px solid #cbd2d9" }}
    >
      <div style={{ color: "#7b8794", fontSize: 12 }}>{title}</div>
      {fields.map(({ name, type }, index) => {
        const change = (patch: Partial<Field>) =>
          onChange(fields.with(index, { name, type, ...patch }));
        const choices = getChoices(type);
        const inside = getGroupFields(type);
        const key = `${owner}.${index}`;
        return (
          <div key={key}>
            <div className="flex flex-wrap items-center" style={{ minHeight: 24 }}>
              <Words
                label="Name of the data"
                of={key}
                value={toWords(name)}
                onFinish={(words) => change({ name: toFieldName(words) })}
              />
              <select
                aria-label={`What ${toWords(name)} is`}
                value={describeType(type)}
                className="ml-1 rounded px-1 hover:bg-[#eef2f6]"
                style={{ background: "#f7f9fb", border: "1px solid #dde3ea", fontSize: 12 }}
                onChange={({ target }) => change({ type: choices.get(target.value)! })}
              >
                {[...choices.keys()].map((choice) => (
                  <option key={choice}>{choice}</option>
                ))}
              </select>
              <Small
                label={`Remove ${toWords(name)}`}
                onClick={() => onChange(fields.toSpliced(index, 1))}
              >
                ×
              </Small>
            </div>
            {inside ? (
              <DataEditor
                title={`${typeof type !== "string" && type.type === "list" ? "each " : ""}made of`}
                owner={key}
                fields={inside}
                onChange={(fields) => change({ type: setGroupFields(type, fields) })}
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
          {toWords(field.name)}
        </label>
      ))}
    </div>
  );
}
