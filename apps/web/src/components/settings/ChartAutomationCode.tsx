import type { Blueprint } from "@t45/contracts/models/Blueprint";
import {
  CHART_PATH,
  type Diagnostic,
  ENTRY_PATH,
  type SourceFiles,
} from "@t45/contracts/models/ChartAutomation";
import { writeChart, writeStarterFiles } from "@t45/dynamic-renderer/model/writeSource";
import {
  DownloadIcon,
  FileCode2Icon,
  FilePlusIcon,
  FileUpIcon,
  FolderUpIcon,
  LockIcon,
  PencilIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import { type ChangeEvent, type FormEvent, useEffect, useRef, useState } from "react";

import { useTranslation } from "~/i18n/locale";

import { makeZipFile } from "../../lib/zipFile";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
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
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { addMissingFiles, isFreePath, takeUploads } from "./chartAutomations.logic";

const LINE_HEIGHT = 18;

function downloadFiles(name: string, files: SourceFiles) {
  const url = URL.createObjectURL(makeZipFile(files));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${name}.zip`;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * The code of a statechart automation: `chart.ts`, made from the drawing, the files that people
 * write next to it, and what the last check found.
 */
export function ChartAutomationCode({
  title,
  blueprint,
  files,
  onChangeFiles,
  onUploadProblem,
  diagnostics,
  isDirty,
  work,
  onCheck,
}: {
  readonly title: string;
  readonly blueprint: Blueprint;
  readonly files: SourceFiles;
  readonly onChangeFiles: (files: SourceFiles) => void;
  /** Hears after each upload what couldn't be taken, or undefined. */
  readonly onUploadProblem: (problem: string | undefined) => void;
  /** What the check of the saved code found; null when it wasn't checked. */
  readonly diagnostics: ReadonlyArray<Diagnostic> | null;
  readonly isDirty: boolean;
  readonly work: "saving" | "checking" | null;
  readonly onCheck: () => void;
}) {
  const t = useTranslation();
  const chart = writeChart(blueprint);
  // Listed like a file, though no file can have a path with spaces.
  const starter = t("Starter for {0}", ENTRY_PATH);
  /** What the drawing makes, to read. The starter shows what to add after the drawing changed. */
  const made: SourceFiles = {
    [CHART_PATH]: chart,
    ...(ENTRY_PATH in files && { [starter]: writeStarterFiles(blueprint)[ENTRY_PATH] ?? "" }),
  };
  const [selected, setSelected] = useState(ENTRY_PATH in files ? ENTRY_PATH : CHART_PATH);
  // Reloaded, renamed and deleted files leave the drawing's own.
  const path = selected in files || selected in made ? selected : CHART_PATH;
  const [place, setPlace] = useState<Diagnostic>();
  const [dialog, setDialog] = useState<"add" | "rename">();
  const errorCounts = Map.groupBy(diagnostics ?? [], (diagnostic) => diagnostic.path);
  const select = (path: string) => {
    setSelected(path);
    setPlace(undefined);
  };
  const { [path]: source = "", ...others } = files;

  const createStarterFiles = () => {
    const next = addMissingFiles(files, writeStarterFiles(blueprint));
    if (Object.keys(next).length > Object.keys(files).length) {
      onChangeFiles(next);
      select(ENTRY_PATH);
    } else toastManager.add({ type: "info", title: t("The files are all there already") });
  };

  const upload = async ({ currentTarget: input }: ChangeEvent<HTMLInputElement>) => {
    const chosen = [...(input.files ?? [])].filter(
      ({ name, webkitRelativePath }) =>
        name.endsWith(".ts") && !webkitRelativePath.split("/").includes("node_modules"),
    );
    const uploads = await Promise.all(
      chosen.map(async (file) => ({
        path: file.webkitRelativePath || file.name,
        source: await file.text(),
      })),
    );
    input.value = "";
    const { files: next, added, refused } = takeUploads(files, uploads);
    if (added.length > 0) {
      onChangeFiles(next);
      select(added.includes(ENTRY_PATH) ? ENTRY_PATH : added[0]!);
    }
    onUploadProblem(
      refused.length > 0
        ? t("Left out, because of their names: {0}", refused.join(", "))
        : added.length === 0
          ? t("No TypeScript files added")
          : undefined,
    );
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
        <Button size="sm" variant="outline" onClick={createStarterFiles}>
          <SparklesIcon aria-hidden />
          {t("Create starter files")}
        </Button>
        <Button size="sm" variant="outline" onClick={() => setDialog("add")}>
          <FilePlusIcon aria-hidden />
          {t("Add file")}
        </Button>
        <UploadButton label={t("Upload files")} Icon={FileUpIcon} onUpload={upload} />
        <UploadButton label={t("Upload folder")} Icon={FolderUpIcon} onUpload={upload} isFolder />
        <Button
          size="sm"
          variant="outline"
          onClick={() => downloadFiles(title, { [CHART_PATH]: chart, ...files })}
        >
          <DownloadIcon aria-hidden />
          {t("Download all")}
        </Button>
        <div className="ms-auto flex items-center gap-3">
          <CheckStatus diagnostics={diagnostics} isDirty={isDirty} work={work} />
          <Button size="sm" disabled={work !== null} onClick={onCheck}>
            {isDirty ? t("Save and check code") : t("Check code")}
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1">
        <nav
          aria-label={t("Files")}
          className="flex w-60 shrink-0 flex-col gap-0.5 overflow-y-auto border-e p-2"
        >
          {[...Object.keys(made), ...Object.keys(files).toSorted()].map((file) => {
            const count = errorCounts.get(file)?.length ?? 0;
            const Icon = file in made ? LockIcon : FileCode2Icon;
            return (
              <button
                key={file}
                type="button"
                aria-current={file === path || undefined}
                onClick={() => select(file)}
                className={cn(
                  "flex min-h-7 cursor-pointer items-center gap-2 rounded-md px-2 text-start text-sm",
                  file === path
                    ? "bg-accent font-medium"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <Icon aria-hidden className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 wrap-anywhere">{file}</span>
                {count > 0 && (
                  <Badge variant="error" size="sm">
                    {count}
                  </Badge>
                )}
              </button>
            );
          })}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col gap-2 p-3">
          <div className="flex min-h-7 items-center gap-1">
            <h2 className="me-2 min-w-0 truncate font-mono text-sm font-medium">{path}</h2>
            {path in made ? (
              <p className="text-xs text-muted-foreground">
                {path === CHART_PATH
                  ? t("Made from the drawing. The other files import from it.")
                  : t("Made from the drawing. Copy what your {0} is missing.", ENTRY_PATH)}
              </p>
            ) : (
              <>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("Rename {0}", path)}
                  onClick={() => setDialog("rename")}
                >
                  <PencilIcon />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t("Delete {0}", path)}
                  onClick={() => {
                    if (window.confirm(t('Delete "{0}"?', path))) onChangeFiles(others);
                  }}
                >
                  <Trash2Icon />
                </Button>
              </>
            )}
          </div>
          <SourceEditor
            key={path}
            path={path}
            source={made[path] ?? source}
            place={place}
            onChange={
              path in made ? undefined : (source) => onChangeFiles({ ...files, [path]: source })
            }
          />
        </div>
      </div>
      {diagnostics !== null && diagnostics.length > 0 && (
        <section
          aria-label={t("Errors")}
          className="max-h-[35%] shrink-0 overflow-y-auto border-t p-2"
        >
          {isDirty && (
            <p className="px-2 pb-1 text-xs text-muted-foreground">
              {t("From the last check, before your changes.")}
            </p>
          )}
          <ul>
            {diagnostics.map((diagnostic) => {
              const { path, line, column, message } = diagnostic;
              return (
                <li key={`${path}:${line}:${column}:${message}`}>
                  <button
                    type="button"
                    className="flex w-full cursor-pointer items-baseline gap-3 rounded-md px-2 py-1 text-start hover:bg-accent"
                    onClick={() => {
                      setSelected(path);
                      // A new object each time, so the same error can be gone to again.
                      setPlace({ ...diagnostic });
                    }}
                  >
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      {path}:{line}:{column}
                    </span>
                    <span className="min-w-0 text-sm whitespace-pre-wrap text-destructive-foreground wrap-anywhere">
                      {message}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {dialog && (
        <PathDialog
          path={dialog === "rename" ? path : undefined}
          files={dialog === "rename" ? others : files}
          onClose={() => setDialog(undefined)}
          onFinish={(next) => {
            onChangeFiles(
              dialog === "rename" ? { ...others, [next]: source } : { ...files, [next]: "" },
            );
            select(next);
            setDialog(undefined);
          }}
        />
      )}
    </>
  );
}

function CheckStatus({
  diagnostics,
  isDirty,
  work,
}: {
  readonly diagnostics: ReadonlyArray<Diagnostic> | null;
  readonly isDirty: boolean;
  readonly work: "saving" | "checking" | null;
}) {
  const t = useTranslation();
  return (
    <span role="status">
      {work === "checking" ? (
        <Badge variant="info">{t("Checking…")}</Badge>
      ) : diagnostics === null || isDirty ? (
        <Badge variant="secondary">{t("Not checked")}</Badge>
      ) : diagnostics.length === 0 ? (
        <Badge variant="success">{t("Typechecks and compiles")}</Badge>
      ) : (
        <Badge variant="error">
          {diagnostics.length === 1 ? t("1 error") : t("{0} errors", diagnostics.length)}
        </Badge>
      )}
    </span>
  );
}

function UploadButton({
  label,
  Icon,
  isFolder = false,
  onUpload,
}: {
  readonly label: string;
  readonly Icon: typeof FileUpIcon;
  readonly isFolder?: boolean;
  readonly onUpload: (event: ChangeEvent<HTMLInputElement>) => Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => input.current?.click()}>
        <Icon aria-hidden />
        {label}
      </Button>
      <input
        ref={input}
        type="file"
        aria-label={label}
        className="hidden"
        multiple
        {...(isFolder ? { webkitdirectory: "" } : { accept: ".ts" })}
        onChange={(event) => void onUpload(event)}
      />
    </>
  );
}

/** A file as plain text. It goes to `place`, selecting its line, whenever that changes. */
function SourceEditor({
  path,
  source,
  place,
  onChange,
}: {
  readonly path: string;
  readonly source: string;
  readonly place: Diagnostic | undefined;
  readonly onChange: ((source: string) => void) | undefined;
}) {
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const textarea = field.current?.querySelector("textarea");
    if (!textarea || place?.path !== path) return;
    const lines = textarea.value.split("\n");
    const start = lines.slice(0, place.line - 1).reduce((sum, { length }) => sum + length + 1, 0);
    textarea.focus();
    textarea.setSelectionRange(start, start + (lines[place.line - 1]?.length ?? 0));
    textarea.scrollTop = (place.line - 1) * LINE_HEIGHT - textarea.clientHeight / 3;
    textarea.scrollLeft = 0;
  }, [path, place]);
  return (
    <div ref={field} className="flex min-h-0 flex-1">
      <Textarea
        aria-label={path}
        className="flex-1"
        readOnly={onChange === undefined}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        wrap="off"
        // As tall as the page allows, however long the file is.
        style={{
          fieldSizing: "fixed",
          height: "100%",
          maxHeight: "none",
          resize: "none",
          fontFamily: "var(--font-mono)",
          fontSize: 12,
          lineHeight: `${LINE_HEIGHT}px`,
          tabSize: 2,
        }}
        value={source}
        onChange={({ target }) => onChange?.(target.value)}
        onKeyDown={(event) => {
          // Escape leaves the settings, too far from code being written.
          if (event.key === "Escape") event.preventDefault();
        }}
      />
    </div>
  );
}

/** Asks for the path of a new file, or for a new one of the file that has `path`. */
function PathDialog({
  path,
  files,
  onFinish,
  onClose,
}: {
  readonly path: string | undefined;
  /** The other files, whose paths are taken. */
  readonly files: SourceFiles;
  readonly onFinish: (path: string) => void;
  readonly onClose: () => void;
}) {
  const t = useTranslation();
  const [typed, setTyped] = useState(path ?? "");
  const next = typed.trim();
  const isFree = isFreePath(next, files);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isFree) onFinish(next);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>{path === undefined ? t("Add file") : t("Rename {0}", path)}</DialogTitle>
            <DialogDescription>
              {t(
                "A path such as programs/Upload.ts that no other file has, with letters, digits, - and _. chart.ts is made from the drawing.",
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Field label={t("File path")}>
              <Input
                autoFocus
                aria-invalid={(next !== "" && next.endsWith(".ts") && !isFree) || undefined}
                placeholder="programs/Upload.ts"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </Field>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" size="sm" />}>{t("Cancel")}</DialogClose>
            <Button type="submit" size="sm" disabled={!isFree}>
              {path === undefined ? t("Add file") : t("Rename")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
