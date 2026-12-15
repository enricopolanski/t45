import { useTranslation } from "~/i18n/locale";
import { useParams } from "@tanstack/react-router";
import { CircleHelpIcon, PaperclipIcon, XIcon } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";

import { randomUUID } from "../lib/utils";
import { api } from "../rpc/api";
import { toastFailure } from "../state/query";
import { Button } from "./ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";
import { Textarea } from "./ui/textarea";
import { toastManager } from "./ui/toast";
import { uploadFile } from "./work/StepFields";

/** Asks for support from any page: the request carries the page and, on a step, the step. */
export function SupportButton() {
  const t = useTranslation();
  const stepId = useParams({ strict: false, select: (params) => params.stepId });
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState("");
  const [files, setFiles] = useState<ReadonlyArray<File>>([]);
  const [isSending, setIsSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addFiles = (added: ReadonlyArray<File>) => setFiles((current) => [...current, ...added]);

  const send = async (event: FormEvent) => {
    event.preventDefault();
    setIsSending(true);
    try {
      const attachmentIds = await Promise.all(files.map(uploadFile));
      await api("workflows.fileSupportRequest", {
        commandId: randomUUID(),
        problem: problem.trim(),
        url: window.location.href,
        ...(stepId === undefined ? {} : { stepId }),
        ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
      });
      setProblem("");
      setFiles([]);
      setOpen(false);
      toastManager.add({ type: "success", title: t("Thanks, your request reached support") });
    } catch (cause) {
      toastFailure(t("Couldn't send your request"), cause);
    } finally {
      setIsSending(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <div className="fixed right-4 bottom-4 z-40">
        <PopoverTrigger
          render={<Button variant="outline" size="icon" aria-label={t("Ask for support")} />}
        >
          <CircleHelpIcon />
        </PopoverTrigger>
      </div>
      <PopoverPopup side="top" align="end" width="md" aria-label={t("Ask for support")}>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => void send(event)}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            addFiles([...event.dataTransfer.files]);
          }}
        >
          <PopoverTitle>{t("What's the problem?")}</PopoverTitle>
          <Textarea
            aria-label={t("What's the problem?")}
            placeholder={t(
              "Describe what you were doing and what went wrong. You can paste or drop screenshots here.",
            )}
            rows={5}
            value={problem}
            onChange={(event) => setProblem(event.target.value)}
            onPaste={(event) => {
              const pasted = [...event.clipboardData.files];
              if (pasted.length === 0) return;
              event.preventDefault();
              addFiles(pasted);
            }}
          />
          {files.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5" aria-label={t("Attachments")}>
              {files.map((file, index) => (
                <li
                  key={`${file.name}-${index}`}
                  className="flex max-w-full items-center gap-1 rounded-md border bg-muted px-2 py-0.5 text-xs"
                >
                  <span className="truncate">{file.name}</span>
                  <button
                    type="button"
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                    aria-label={t("Remove {0}", file.name)}
                    onClick={() => setFiles((current) => current.filter((_, at) => at !== index))}
                  >
                    <XIcon className="size-3" />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              addFiles([...(event.target.files ?? [])]);
              event.target.value = "";
            }}
          />
          <p className="text-xs text-muted-foreground">
            {stepId === undefined
              ? t("Support sees this page's address.")
              : t("Support sees this page's address and the step as you see it.")}
          </p>
          <div className="flex items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
            >
              <PaperclipIcon />
              {t("Attach files")}
            </Button>
            <Button type="submit" disabled={isSending || problem.trim() === ""}>
              {t("Send")}
            </Button>
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}
