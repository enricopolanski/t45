import {
  type CalculatorItems,
  isScriptOutputField,
  type StepCalculator,
} from "@t45/contracts/models/StepCalculator";
import type { Collection } from "@t45/contracts/models/Collection";
import { isSameInput, type StepInput } from "@t45/contracts/models/Workflow";
import type { CalculatorOption } from "@t45/contracts/resources/Workflows";
import { useTranslation } from "~/i18n/locale";
import { useState } from "react";

import { describeFailure } from "../../lib/failures";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { ErrorText } from "../ui/error-text";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { uploadFile } from "../work/StepFields";
import type { DraftStep, inputSourcesFor } from "./workflowLogic";

const inputKey = ({ stepId, fieldId }: StepInput) => `${stepId}.${fieldId}`;

export function CalculatorEditor({
  step,
  sources,
  collections,
  calculators,
  onChange,
  disabled,
}: {
  readonly step: DraftStep;
  readonly sources: ReturnType<typeof inputSourcesFor>;
  readonly collections: ReadonlyArray<Collection>;
  readonly calculators: ReadonlyArray<CalculatorOption>;
  readonly onChange: (step: DraftStep) => void;
  readonly disabled: boolean;
}) {
  const t = useTranslation();
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const binding = step.calculator;
  const selected =
    binding?.kind === "script" ? calculators.find(({ id }) => id === binding.id) : undefined;
  const fields = step.fields.filter(isScriptOutputField);

  const changeBinding = (next: StepCalculator | undefined, input?: StepInput) => {
    const { calculator: _, ...rest } = step;
    onChange({
      ...rest,
      ...(input !== undefined && !(rest.inputs ?? []).some(isSameInput(input))
        ? { inputs: [...(rest.inputs ?? []), input] }
        : {}),
      ...(next === undefined ? {} : { calculator: next }),
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <Field size="xs" label={t("Calculation automation")}>
        <Select
          value={binding?.id ?? ""}
          disabled={disabled}
          onValueChange={(id) => {
            if (id === "") changeBinding(undefined);
            else {
              const calculator = calculators.find((item) => item.id === id);
              if (calculator)
                changeBinding({
                  id: calculator.id,
                  kind: "script",
                  ...(calculator.review ? { review: true } : {}),
                  version: 1,
                  inputs: {},
                  outputs: {},
                });
            }
          }}
        >
          <SelectTrigger aria-label={t("Calculation automation")}>
            <SelectValue>{selected?.title ?? binding?.id ?? t("No calculation")}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="">{t("No calculation")}</SelectItem>
            {binding !== undefined && selected === undefined && (
              <SelectItem value={binding.id} disabled>
                {binding.id}
              </SelectItem>
            )}
            {calculators.map(({ id, title }) => (
              <SelectItem key={id} value={id}>
                {title}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </Field>
      {selected !== undefined && binding !== undefined && (
        <div className="grid gap-2 sm:grid-cols-2">
          {selected.inputs.map((name) => {
            const input = Object.hasOwn(binding.inputs, name) ? binding.inputs[name] : undefined;
            const source = input && sources.find((source) => isSameInput(input)(source.input));
            const field = source?.field;
            const collection =
              field?.type === "records"
                ? collections.find(({ id }) => id === field.collectionId)
                : undefined;
            const records = input?.records;
            const items = binding.items?.input === name ? binding.items : undefined;
            // Records people complete on the step take only fields passed to the calculation.
            const withItems = (next: StepCalculator, changed: CalculatorItems | undefined) => {
              const { items: _, ...rest } = next;
              return changed === undefined ? rest : { ...rest, items: changed };
            };
            const setRecordInput = (records: NonNullable<typeof input>["records"]) => {
              if (source === undefined) return;
              const passed = records?.fields ?? [];
              changeBinding(
                withItems(
                  {
                    ...binding,
                    inputs: {
                      ...binding.inputs,
                      [name]: records === undefined ? source.input : { ...source.input, records },
                    },
                  },
                  items === undefined || records === undefined
                    ? binding.items?.input === name
                      ? undefined
                      : binding.items
                    : {
                        ...items,
                        fields: items.fields.filter((id) => passed.includes(id)),
                        optional: (items.optional ?? []).filter((path) =>
                          passed.includes(path.split(".", 1)[0]!),
                        ),
                        readOnly: (items.readOnly ?? []).filter((id) => passed.includes(id)),
                      },
                ),
              );
            };
            const setItems = (changed: CalculatorItems | undefined) =>
              changeBinding(withItems(binding, changed));
            const toggle = (list: ReadonlyArray<string>, id: string, isOn: boolean) =>
              isOn ? [...list, id] : list.filter((other) => other !== id);
            return (
              <div key={`input-${name}`} className="flex min-w-0 flex-col gap-2">
                <Field size="xs" label={t("Calculation input {0}", name)}>
                  <Select
                    value={input === undefined ? null : inputKey(input)}
                    disabled={disabled}
                    onValueChange={(key) => {
                      const source = sources.find(({ input }) => inputKey(input) === key);
                      if (source)
                        changeBinding(
                          { ...binding, inputs: { ...binding.inputs, [name]: source.input } },
                          source.input,
                        );
                    }}
                  >
                    <SelectTrigger aria-label={t("Calculation input {0}", name)}>
                      <SelectValue placeholder={t("Choose a field")}>{source?.label}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {sources.map(({ input, label }) => (
                        <SelectItem key={inputKey(input)} value={inputKey(input)}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
                {collection !== undefined && (
                  <>
                    <label className="flex items-center gap-2 text-xs">
                      <Checkbox
                        checked={records !== undefined}
                        disabled={disabled}
                        onCheckedChange={(checked) =>
                          setRecordInput(checked ? { fields: [] } : undefined)
                        }
                      />
                      {t("Pass record fields")}
                    </label>
                    {records !== undefined && (
                      <>
                        <fieldset disabled={disabled} className="space-y-1">
                          <legend className="text-xs text-muted-foreground">
                            {t("Record fields")}
                          </legend>
                          <div className="max-h-48 overflow-y-auto rounded-md border p-2">
                            {collection.fields.map(({ id, label }) => (
                              <label key={id} className="flex min-h-7 items-center gap-2 text-xs">
                                <Checkbox
                                  checked={records.fields.includes(id)}
                                  disabled={disabled}
                                  onCheckedChange={(checked) =>
                                    setRecordInput({
                                      ...records,
                                      fields: checked
                                        ? [...records.fields, id]
                                        : records.fields.filter((selected) => selected !== id),
                                    })
                                  }
                                />
                                <span className="truncate">{label || id}</span>
                              </label>
                            ))}
                          </div>
                        </fieldset>
                        {binding.review && (
                          <label className="flex items-center gap-2 text-xs">
                            <Checkbox
                              checked={items !== undefined}
                              disabled={disabled}
                              onCheckedChange={(checked) =>
                                setItems(checked ? { input: name, fields: [] } : undefined)
                              }
                            />
                            {t("People complete these records on the step")}
                          </label>
                        )}
                        {items !== undefined && (
                          <fieldset disabled={disabled} className="space-y-1">
                            <legend className="text-xs text-muted-foreground">
                              {t("Fields people fill in")}
                            </legend>
                            <div className="max-h-48 overflow-y-auto rounded-md border p-2">
                              {collection.fields
                                .filter(({ id }) => records.fields.includes(id))
                                .map((recordField) => {
                                  const isFilled = items.fields.includes(recordField.id);
                                  const optional = items.optional ?? [];
                                  const readOnly = items.readOnly ?? [];
                                  const children =
                                    recordField.type === "group" ? recordField.fields : [];
                                  const optionalBox = (path: string, label: string) => (
                                    <label
                                      key={path}
                                      className="flex min-h-7 items-center gap-2 ps-6 text-xs"
                                    >
                                      <Checkbox
                                        checked={optional.includes(path)}
                                        onCheckedChange={(checked) =>
                                          setItems({
                                            ...items,
                                            optional: toggle(optional, path, checked),
                                          })
                                        }
                                      />
                                      <span className="truncate">
                                        {t("{0} is optional", label)}
                                      </span>
                                    </label>
                                  );
                                  return (
                                    <div key={recordField.id}>
                                      <label className="flex min-h-7 items-center gap-2 text-xs">
                                        <Checkbox
                                          checked={isFilled}
                                          onCheckedChange={(checked) =>
                                            setItems({
                                              ...items,
                                              fields: toggle(items.fields, recordField.id, checked),
                                              optional: optional.filter(
                                                (path) =>
                                                  checked ||
                                                  path.split(".", 1)[0] !== recordField.id,
                                              ),
                                              readOnly: readOnly.filter(
                                                (id) => checked || id !== recordField.id,
                                              ),
                                            })
                                          }
                                        />
                                        <span className="truncate">
                                          {recordField.label || recordField.id}
                                        </span>
                                      </label>
                                      {isFilled && [
                                        <label
                                          key={`${recordField.id} read-only`}
                                          className="flex min-h-7 items-center gap-2 ps-6 text-xs"
                                        >
                                          <Checkbox
                                            checked={readOnly.includes(recordField.id)}
                                            onCheckedChange={(checked) =>
                                              setItems({
                                                ...items,
                                                readOnly: toggle(readOnly, recordField.id, checked),
                                              })
                                            }
                                          />
                                          <span className="truncate">
                                            {t(
                                              "{0} can't be changed",
                                              recordField.label || recordField.id,
                                            )}
                                          </span>
                                        </label>,
                                        optionalBox(
                                          recordField.id,
                                          recordField.label || recordField.id,
                                        ),
                                        ...children.map((child) =>
                                          optionalBox(
                                            `${recordField.id}.${child.id}`,
                                            child.label || child.id,
                                          ),
                                        ),
                                      ]}
                                    </div>
                                  );
                                })}
                            </div>
                          </fieldset>
                        )}
                        {field?.isReviewed && (
                          <label className="flex items-center gap-2 text-xs">
                            <Checkbox
                              checked={records.includeProposals ?? false}
                              disabled={disabled}
                              onCheckedChange={(includeProposals) =>
                                setRecordInput({ ...records, includeProposals })
                              }
                            />
                            {t("Include proposals awaiting review")}
                          </label>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            );
          })}
          {selected.outputs.map((name) => (
            <Field key={`output-${name}`} size="xs" label={t("Calculation output {0}", name)}>
              <Select
                value={Object.hasOwn(binding.outputs, name) ? binding.outputs[name] : null}
                disabled={disabled}
                onValueChange={(id) => {
                  if (typeof id === "string")
                    changeBinding({ ...binding, outputs: { ...binding.outputs, [name]: id } });
                }}
              >
                <SelectTrigger aria-label={t("Calculation output {0}", name)}>
                  <SelectValue placeholder={t("Choose a field")}>
                    {fields.find(({ id }) => id === binding.outputs[name])?.label}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {fields
                    .filter(
                      ({ id }) =>
                        !Object.entries(binding.outputs).some(
                          ([output, field]) => output !== name && field === id,
                        ),
                    )
                    .map(({ id, label }) => (
                      <SelectItem key={id} value={id}>
                        {label || t("Untitled field")}
                      </SelectItem>
                    ))}
                </SelectPopup>
              </Select>
            </Field>
          ))}
        </div>
      )}
      {selected?.hasExport === true && binding !== undefined && (
        <div className="flex flex-col gap-2">
          <Field size="xs" label={t("Export template")}>
            <Input
              type="file"
              aria-label={t("Export template")}
              disabled={disabled || isUploading}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file === undefined) return;
                setIsUploading(true);
                setUploadError(null);
                void uploadFile(file)
                  .then((exportTemplateId) => changeBinding({ ...binding, exportTemplateId }))
                  .catch((error) => setUploadError(describeFailure(error)))
                  .finally(() => setIsUploading(false));
              }}
            />
          </Field>
          {binding.exportTemplateId !== undefined && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>{t("Template attached")}</span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={disabled || isUploading}
                onClick={() => {
                  const { exportTemplateId: _, ...rest } = binding;
                  changeBinding(rest);
                }}
              >
                {t("Remove")}
              </Button>
            </div>
          )}
          {uploadError && <ErrorText text={uploadError} />}
        </div>
      )}
    </div>
  );
}
