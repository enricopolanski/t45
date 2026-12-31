import type { Collection } from "@t45/contracts/models/Collection";
import { resolveRecordDisplay } from "@t45/contracts/models/Layout";
import { DataSlotsContext } from "@t45/dynamic-renderer/Values";
import { UploadIcon, XIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { formatRecordValue, RecordLink, RecordPicker } from "../collections/Records";
import { attachmentUrl } from "../../lib/attachmentUrl";
import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import { MarkdownText } from "../markdown/MarkdownText";
import { Button } from "../ui/button";
import { ErrorText } from "../ui/error-text";
import { AttachmentLink, uploadFile } from "../work/StepFields";

type Slots = NonNullable<ComponentProps<typeof DataSlotsContext>["value"]>;
type Files = ReadonlyArray<{ readonly id: string; readonly name: string }>;

const NO_FILES: Files = [];

const collections = apiQuery("collections.get");
const records = apiQuery("collections.getRecord");

/** Shows and asks for the files and records in the data of a run. `files` are those that it holds. */
export function RunDataSlots({
  files = NO_FILES,
  children,
}: {
  readonly files?: Files;
  readonly children: ReactNode;
}) {
  const slots = useMemo(
    (): Slots => ({
      renderFile: (id) => <RunFile id={id} files={files} />,
      renderRecord: (record) => <RunRecord {...record} />,
      renderMarkdown: (text) => <MarkdownText text={text} />,
      renderStuckPage: (page) => <StuckPage files={files} {...page} />,
      renderFileInput: (input) => <FileInput files={files} {...input} />,
      renderRecordInput: (input) => <RecordInput {...input} />,
    }),
    [files],
  );
  return <DataSlotsContext value={slots}>{children}</DataSlotsContext>;
}

function RunFile({ id, files }: { readonly id: string; readonly files: Files }) {
  const t = useTranslation();
  return (
    <AttachmentLink attachment={files.find((file) => file.id === id) ?? { id, name: t("File") }} />
  );
}

/** The page where a step got no further: how it looked, and its HTML as a file. */
function StuckPage({
  html,
  screenshot,
  files,
}: Parameters<Slots["renderStuckPage"]>[0] & { readonly files: Files }) {
  const t = useTranslation();
  const [isExpanded, setIsExpanded] = useState(false);
  const image = screenshot && { src: attachmentUrl({ id: screenshot }), name: t("Screenshot") };
  return (
    <div className="grid justify-items-start gap-1.5">
      {image && (
        <button
          type="button"
          aria-label={t("Open {0}", image.name)}
          className="cursor-zoom-in overflow-hidden rounded border hover:border-ring"
          onClick={() => setIsExpanded(true)}
        >
          <img src={image.src} alt={image.name} className="max-h-48 object-contain" />
        </button>
      )}
      <RunFile id={html} files={files} />
      {image && isExpanded && (
        <ExpandedImageDialog
          gallery={{ images: [image], index: 0 }}
          onClose={() => setIsExpanded(false)}
        />
      )}
    </div>
  );
}

/** A record by its title. Those who can't see the collection get its key. */
function RunRecord({
  collectionId,
  recordKey,
}: {
  readonly collectionId: string;
  readonly recordKey: string;
}) {
  const { data: collection } = useApiQuery(collections({ collectionId }));
  const { data: record } = useApiQuery(records({ collectionId, key: recordKey }));
  const field = collection && resolveRecordDisplay(collection).title;
  const title =
    field && record ? formatRecordValue(field, record.values[field.id], record.files) : "";
  return (
    <RecordLink collectionId={collectionId} recordKey={recordKey} title={title || recordKey} />
  );
}

function FileInput({
  label,
  isList,
  ids,
  files,
  onChange,
}: Parameters<Slots["renderFileInput"]>[0] & { readonly files: Files }) {
  const t = useTranslation();
  const picker = useRef<HTMLInputElement>(null);
  const [uploaded, setUploaded] = useState<Files>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const known = [...uploaded, ...files];
  // People go on filling in the form while a file uploads.
  const latest = useRef({ ids, onChange });
  useEffect(() => {
    latest.current = { ids, onChange };
  });
  const upload = async (picked: ReadonlyArray<File>) => {
    setIsUploading(true);
    setError(null);
    try {
      const added = await Promise.all(
        picked.map(async (file) => ({ id: await uploadFile(file), name: file.name })),
      );
      setUploaded((uploaded) => [...uploaded, ...added]);
      const { ids, onChange } = latest.current;
      onChange([...(isList ? ids : []), ...added.map(({ id }) => id)]);
    } catch (cause) {
      setError(describeFailure(cause));
    } finally {
      setIsUploading(false);
    }
  };
  return (
    <div aria-busy={isUploading} className="grid justify-items-start gap-1">
      {ids.map((id) => (
        <span key={id} className="flex max-w-full min-w-0 items-center gap-1">
          <RunFile id={id} files={known} />
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={t("Remove {0}", known.find((file) => file.id === id)?.name ?? t("File"))}
            onClick={() => onChange(ids.filter((other) => other !== id))}
          >
            <XIcon />
          </Button>
        </span>
      ))}
      <input
        ref={picker}
        type="file"
        aria-label={label}
        hidden
        multiple={isList}
        onChange={(event) => {
          const picked = [...(event.target.files ?? [])];
          event.target.value = "";
          if (picked.length > 0) void upload(picked);
        }}
      />
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={isUploading}
        onClick={() => picker.current?.click()}
      >
        <UploadIcon aria-hidden />
        {isUploading ? t("Uploading…") : t("Upload")}
      </Button>
      {error !== null && <ErrorText text={error} />}
    </div>
  );
}

function RecordInput({
  label,
  collectionId,
  recordKey,
  onChange,
}: Parameters<Slots["renderRecordInput"]>[0]) {
  const t = useTranslation();
  const [collection, setCollection] = useState<Collection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pick = () =>
    void api("collections.get", { collectionId }).then(setCollection, (cause: unknown) =>
      setError(describeFailure(cause)),
    );
  return (
    <span className="flex flex-wrap items-center gap-2">
      {recordKey !== "" && <RunRecord collectionId={collectionId} recordKey={recordKey} />}
      <Button type="button" size="xs" variant="outline" onClick={pick}>
        {recordKey === "" ? t("Link a record") : t("Change")}
      </Button>
      {error !== null && <ErrorText text={error} />}
      {collection && (
        <RecordPicker
          label={label}
          collection={collection}
          linked={recordKey === "" ? [] : [recordKey]}
          onClose={() => setCollection(null)}
          onPick={({ key }) => {
            onChange(key);
            setCollection(null);
          }}
        />
      )}
    </span>
  );
}
