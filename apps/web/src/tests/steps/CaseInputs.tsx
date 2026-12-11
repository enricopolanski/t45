import type { StepView } from "@t45/contracts/resources/Workflows";
import { useState } from "react";

import { RecordDialog, RecordTable } from "../../components/collections/Records";
import { CardFold } from "../../components/work/CardFold";
import { useWholeRecord } from "../../components/work/StepRecords";
import type { CaseDraft } from "./caseDraft";

type Field = StepView["inputs"][number];

/**
 * The case's input records, each edited or removed into the draft: nothing is saved until the
 * case is saved as a new one.
 */
export function CaseInputs({
  fields,
  draft,
  onChange,
}: {
  readonly fields: StepView["inputs"];
  readonly draft: CaseDraft;
  readonly onChange: (draft: CaseDraft) => void;
}) {
  const [editing, setEditing] = useState<{ field: Field; key: string } | null>(null);
  // Edited from its whole values, as the case saves its copy from them.
  const editedRecord = useWholeRecord(
    editing?.field.records.find(({ key }) => key === editing.key),
  ).record;
  return (
    <CardFold title="Inputs" defaultOpen={false}>
      {fields.map((field) => {
        if (field.collection === null) return null;
        const records = field.records
          .filter(({ key }) => !draft.removed.has(key))
          .map((record) => ({ ...record, values: draft.edited[record.key] ?? record.values }));
        const edited = records.filter(({ key }) => draft.edited[key] !== undefined).length;
        const removed = field.records.length - records.length;
        return (
          <div key={field.key} className="flex flex-col gap-2 px-4 pt-3 pb-4">
            <div className="flex items-baseline gap-2">
              <h3 className="text-sm font-semibold">{field.label}</h3>
              <span className="text-xs text-muted-foreground">
                {records.length} records
                {edited > 0 ? ` · ${edited} edited` : ""}
                {removed > 0 ? ` · ${removed} removed` : ""}
              </span>
            </div>
            <RecordTable
              label={field.label}
              collection={field.collection}
              records={records}
              columnIds={field.recordTableColumns}
              onEdit={(record) => setEditing({ field, key: record.key })}
              remove={(record) => ({
                label: `Remove ${record.key} from the case`,
                onRemove: () =>
                  onChange({ ...draft, removed: new Set([...draft.removed, record.key]) }),
              })}
            />
          </div>
        );
      })}
      {editing === null || editedRecord === null || editing.field.collection === null ? null : (
        <RecordDialog
          collection={editing.field.collection}
          record={{
            values: draft.edited[editing.key] ?? editedRecord.values,
            files: editedRecord.files,
          }}
          onClose={() => setEditing(null)}
          onSaveDraft={(values) => {
            onChange({ ...draft, edited: { ...draft.edited, [editing.key]: values } });
            setEditing(null);
          }}
        />
      )}
    </CardFold>
  );
}
