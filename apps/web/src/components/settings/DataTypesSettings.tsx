import { ClassName } from "@t45/contracts/models/Blueprint";
import { DataEditor, DataTypesContext } from "@t45/dynamic-renderer/DataEditor";
import { type NamedType, writeDataType } from "@t45/dynamic-renderer/model/dataTypes";
import { findFieldProblems } from "@t45/dynamic-renderer/model/findFieldProblems";
import { toName } from "@t45/dynamic-renderer/words";
import * as Schema from "effect/Schema";
import { Link } from "@tanstack/react-router";
import { DatabaseIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { useTranslation } from "~/i18n/locale";

import { useSubmit } from "../../hooks/useSubmit";
import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { appAtomRegistry } from "../../state/atomRegistry";
import { useApiQuery } from "../../state/rpc";
import { collectionListQuery } from "../collections/collectionQueries";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ErrorText } from "../ui/error-text";
import { Field, Fieldset } from "../ui/field";
import { Input } from "../ui/input";
import { dataTypeList, useDataTypes } from "./dataTypes";

const isName = Schema.is(ClassName);

const save = async (operation: "dataTypes.create" | "dataTypes.update", dataType: NamedType) => {
  await api(operation, writeDataType(dataType));
  appAtomRegistry.refresh(dataTypeList);
};

/** The kinds of things that the data in statechart automations can be, for admins to define. */
export function DataTypesSettings() {
  const t = useTranslation();
  const { error } = useApiQuery(dataTypeList);
  const dataTypes = useDataTypes();
  const [isCreating, setIsCreating] = useState(false);
  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-4">
        <div className="flex items-start gap-4">
          <p className="text-sm text-muted-foreground">
            {t(
              "Data types describe things that come up again and again, such as a supplier or an invoice. Define them once, then use them in statechart automations and collections.",
            )}
          </p>
          <Button size="sm" className="shrink-0" onClick={() => setIsCreating(true)}>
            <PlusIcon aria-hidden />
            {t("New data type")}
          </Button>
        </div>
        {error !== null && <ErrorText text={error} />}
        {dataTypes?.length === 0 && (
          <p className="text-sm text-muted-foreground">{t("No data types yet.")}</p>
        )}
        {dataTypes?.map((dataType) => (
          <DataTypeCard
            key={dataType.name}
            saved={dataType}
            others={dataTypes.filter(({ name }) => name !== dataType.name)}
          />
        ))}
      </div>
      {isCreating && (
        <NewDataTypeDialog
          names={dataTypes?.map(({ name }) => name) ?? []}
          onClose={() => setIsCreating(false)}
        />
      )}
    </div>
  );
}

// The data types inside are only named, so a change to one of them is no change to this one.
const isSame = (one: NamedType, other: NamedType) =>
  JSON.stringify(writeDataType(one)) === JSON.stringify(writeDataType(other));

function DataTypeCard({
  saved,
  others,
}: {
  readonly saved: NamedType;
  readonly others: readonly NamedType[];
}) {
  const t = useTranslation();
  const { name } = saved;
  const [draft, setDraft] = useState(saved);
  const [isRemoving, setIsRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const { error, pending, onSubmit } = useSubmit(async () => {
    await save("dataTypes.update", draft);
    // Their fields followed.
    appAtomRegistry.refresh(collectionListQuery);
  });
  const remove = async () => {
    if (!window.confirm(t('Delete "{0}"?', name))) return;
    setIsRemoving(true);
    setRemoveError(null);
    try {
      await api("dataTypes.remove", { name });
      appAtomRegistry.refresh(dataTypeList);
    } catch (cause) {
      setRemoveError(describeFailure(cause));
    } finally {
      setIsRemoving(false);
    }
  };
  const isBusy = pending || isRemoving;
  const [problem] = findFieldProblems(draft.fields, name);
  const uses = (useApiQuery(collectionListQuery).data ?? []).filter(
    ({ dataType }) => dataType === name,
  );
  return (
    <form
      aria-label={name}
      className="flex flex-col gap-3 rounded-xl border bg-card p-4"
      onSubmit={onSubmit}
    >
      <div className="flex items-center gap-3">
        <h2 className="shrink-0 text-sm font-semibold">{name}</h2>
        <Input
          aria-label={t("Description")}
          placeholder={t("Description")}
          value={draft.description}
          onChange={(event) => setDraft({ ...draft, description: event.target.value })}
        />
      </div>
      <div
        className="rounded-lg p-2"
        style={{ background: "#fff", color: "#1f2933", fontSize: 13, colorScheme: "light" }}
      >
        <DataTypesContext value={others}>
          <DataEditor
            title="made of"
            owner={name}
            fields={draft.fields}
            saved={saved.fields}
            onChange={(fields) => setDraft((draft) => ({ ...draft, fields }))}
          />
        </DataTypesContext>
      </div>
      {(error ?? removeError) !== null && <ErrorText text={(error ?? removeError)!} />}
      {problem !== undefined && <ErrorText text={problem} />}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {uses.map(({ id, title }) => (
          <Link
            key={id}
            to="/settings/collections/$collectionId"
            params={{ collectionId: id }}
            className="inline-flex items-center gap-1 underline"
          >
            <DatabaseIcon aria-hidden className="size-3.5" />
            {title}
          </Link>
        ))}
        <Button
          size="sm"
          variant="ghost"
          className="mr-auto"
          render={<Link to="/settings/collections/new" search={{ dataType: name }} />}
        >
          <PlusIcon aria-hidden />
          {t("New collection")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={isBusy}
          onClick={() => void remove()}
        >
          {t("Delete")}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={isBusy || problem !== undefined || isSame(draft, saved)}
        >
          {t("Save")}
        </Button>
      </div>
    </form>
  );
}

function NewDataTypeDialog({
  names,
  onClose,
}: {
  readonly names: readonly string[];
  readonly onClose: () => void;
}) {
  const t = useTranslation();
  const [words, setWords] = useState("");
  const name = toName(words);
  const isTaken = names.some((other) => other.toLowerCase() === name.toLowerCase());
  const { error, pending, onSubmit } = useSubmit(async () => {
    await save("dataTypes.create", { name, description: "", fields: [] });
    onClose();
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogPopup>
        <form onSubmit={onSubmit}>
          <DialogHeader>
            <DialogTitle>{t("New data type")}</DialogTitle>
            <DialogDescription>{t("The name can't be changed later.")}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Fieldset disabled={pending}>
              <Field label={t("Name")}>
                <Input
                  autoFocus
                  required
                  maxLength={100}
                  placeholder={t("e.g. Supplier")}
                  value={words}
                  onChange={(event) => setWords(event.target.value)}
                />
              </Field>
              {isTaken && <ErrorText text={t("There is already a data type with this name.")} />}
              {name !== "" && !isName(name) && (
                <ErrorText text={t("Use letters and numbers, starting with a letter.")} />
              )}
              {error !== null && <ErrorText text={error} />}
            </Fieldset>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" disabled={pending} />}>
              {t("Cancel")}
            </DialogClose>
            <Button type="submit" size="sm" disabled={pending || isTaken || !isName(name)}>
              {t("Create data type")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
