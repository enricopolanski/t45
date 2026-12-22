import type { Blueprint } from "@t45/contracts/models/Blueprint";
import * as BlueprintModel from "@t45/contracts/models/Blueprint";
import {
  type ChartAutomation,
  ChartAutomationId,
  Refused,
  SourceFiles,
} from "@t45/contracts/models/ChartAutomation";
import { useBlocker, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { ArchiveIcon, MoreHorizontalIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";

import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { chartAutomationList } from "../../state/agents";
import { appAtomRegistry } from "../../state/atomRegistry";
import { Button } from "../ui/button";
import {
  AlertDialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ErrorText } from "../ui/error-text";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../ui/tabs";
import { ChartAutomationCode } from "./ChartAutomationCode";

// The designer lays out and runs charts, which only its own view needs.
const Designer = lazy(() =>
  import("@t45/dynamic-renderer/Designer").then(({ Designer }) => ({ default: Designer })),
);

const isStale = Schema.is(Refused);
const isDrawable = Schema.is(BlueprintModel.Blueprint);
const isSavable = Schema.is(SourceFiles);

type View = "drawing" | "code";
type PageProps = {
  readonly view: View;
  readonly onChangeView: (view: View) => void;
};

/** A statechart automation: its drawing, and the code that programmers write for it. */
export function ChartAutomationPage({ id, ...props }: PageProps & { readonly id: string }) {
  const t = useTranslation();
  const [loadCount, setLoadCount] = useState(0);
  const [loaded, setLoaded] = useState<{
    readonly automation: ChartAutomation;
    readonly loadCount: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let isCurrent = true;
    api("chartAutomations.get", { id: ChartAutomationId.make(id) }).then(
      (automation) => {
        if (isCurrent) setLoaded({ automation, loadCount });
      },
      (cause: unknown) => {
        if (isCurrent) setError(describeFailure(cause));
      },
    );
    return () => {
      isCurrent = false;
    };
  }, [id, loadCount]);
  if (loaded === null || loaded.automation.isArchived) {
    return (
      <div className="p-6">
        {error !== null ? (
          <ErrorText text={error} />
        ) : (
          <p className="text-sm text-muted-foreground">
            {loaded === null ? t("Loading…") : t("This automation is archived.")}
          </p>
        )}
      </div>
    );
  }
  return (
    <ChartAutomationEditor
      key={loaded.loadCount}
      automation={loaded.automation}
      onReload={() => setLoadCount((count) => count + 1)}
      {...props}
    />
  );
}

type Draft = Pick<ChartAutomation, "title" | "blueprint" | "files">;

function ChartAutomationEditor({
  automation,
  view,
  onChangeView,
  onReload,
}: PageProps & {
  readonly automation: ChartAutomation;
  /** Takes the automation as the server has it, dropping what isn't saved. */
  readonly onReload: () => void;
}) {
  const t = useTranslation();
  const [saved, setSaved] = useState(automation);
  const [draft, setDraft] = useState<Draft>(automation);
  const [work, setWork] = useState<"saving" | "checking" | null>(null);
  const [failure, setFailure] = useState<{ readonly text: string; readonly isStale: boolean }>();
  // The designer takes a text once its field loses focus.
  const [isTyping, setIsTyping] = useState(false);
  const title = draft.title.trim();
  const isDirty =
    title !== saved.title || draft.blueprint !== saved.blueprint || draft.files !== saved.files;
  const isUnsaved = isDirty || isTyping;

  useBlocker({
    shouldBlockFn: ({ current, next }) =>
      current.pathname !== next.pathname &&
      !window.confirm(t("Leave without saving your changes?")),
    disabled: !isUnsaved,
    enableBeforeUnload: isUnsaved,
  });

  const fail = (cause: unknown) =>
    setFailure({
      text: isStale(cause)
        ? t(
            "Someone else saved this automation since you opened it, so your changes aren't saved. Reload it to go on from their version.",
          )
        : describeFailure(cause),
      isStale: isStale(cause),
    });

  /** Answers with what is saved now, or undefined when it couldn't be saved. */
  const save = async (): Promise<ChartAutomation | undefined> => {
    const { blueprint, files } = draft;
    const problem =
      title === ""
        ? t("Give the automation a name.")
        : !isDrawable(blueprint)
          ? t("The drawing has a mistake, shown above it, so it can't be saved.")
          : !isSavable(files)
            ? t("There are too many files or too much code to save.")
            : undefined;
    if (problem !== undefined) {
      setFailure({ text: problem, isStale: false });
      return undefined;
    }
    setFailure(undefined);
    setWork("saving");
    try {
      const { id } = saved;
      const { revision, ...answer } = await api("chartAutomations.save", {
        id,
        revision: saved.revision,
        title,
        blueprint,
        files,
      });
      // The same drawing and files as before, so the designer keeps its undo.
      const next = { ...answer, revision, title, blueprint, files };
      setSaved(next);
      appAtomRegistry.refresh(chartAutomationList);
      return next;
    } catch (cause) {
      fail(cause);
      return undefined;
    } finally {
      setWork(null);
    }
  };

  const check = async () => {
    const current = isDirty ? await save() : saved;
    if (current === undefined) return;
    setFailure(undefined);
    setWork("checking");
    try {
      // The compiler would answer a mistake in the drawing with errors all over the code.
      const { findProblems } = await import("@t45/dynamic-renderer/model/findProblems");
      const [problem] = findProblems(current.blueprint);
      if (problem) {
        const text = t(
          "The drawing has a mistake, so the code can't be checked: {0}",
          problem.message,
        );
        return setFailure({ text, isStale: false });
      }
      const { id, revision } = current;
      const { check } = await api("chartAutomations.check", { id, revision });
      setSaved({ ...current, check });
    } catch (cause) {
      fail(cause);
    } finally {
      setWork(null);
    }
  };

  return (
    <Tabs
      value={view}
      onValueChange={(value) => onChangeView(value === "code" ? "code" : "drawing")}
      className="min-h-0 flex-1"
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2.5">
          <Input
            aria-label={t("Name")}
            className="w-72"
            maxLength={200}
            value={draft.title}
            onChange={(event) => setDraft({ ...draft, title: event.target.value })}
          />
          <TabsList>
            <TabsTab value="drawing">{t("Drawing")}</TabsTab>
            <TabsTab value="code">{t("Code")}</TabsTab>
          </TabsList>
          <p className="text-xs text-muted-foreground">
            {t("T45 checks this automation's code, but can't run it yet.")}
          </p>
          <div className="ms-auto flex items-center gap-3">
            <span aria-live="polite" className="text-xs text-muted-foreground">
              {work === "saving"
                ? t("Saving…")
                : isUnsaved
                  ? t("Unsaved changes.")
                  : t("All changes saved.")}
            </span>
            <Button size="sm" disabled={!isUnsaved || work !== null} onClick={() => void save()}>
              {t("Save")}
            </Button>
            <ArchiveMenu automation={saved} />
          </div>
        </div>
        {failure && (
          <div className="flex flex-wrap items-center gap-3 border-b bg-destructive/4 px-4 py-2">
            <ErrorText text={failure.text} />
            {failure.isStale && (
              <Button size="xs" variant="outline" onClick={onReload}>
                {t("Reload")}
              </Button>
            )}
          </div>
        )}
        <TabsPanel value="drawing" className="min-h-0 flex-1 overflow-x-auto">
          <div
            className="h-full min-w-[56rem]"
            onKeyDown={keepEscape}
            onInput={({ target }) => setIsTyping(isTextField(target))}
            onBlur={() => setIsTyping(false)}
          >
            <Suspense
              fallback={<p className="p-6 text-sm text-muted-foreground">{t("Loading…")}</p>}
            >
              <Designer
                id={automation.id}
                blueprint={draft.blueprint}
                onChange={(blueprint: Blueprint) => setDraft((draft) => ({ ...draft, blueprint }))}
                isTryOpenAtFirst={false}
              />
            </Suspense>
          </div>
        </TabsPanel>
        <TabsPanel value="code" className="flex min-h-0 flex-1 flex-col">
          <ChartAutomationCode
            title={saved.title}
            blueprint={draft.blueprint}
            files={draft.files}
            onChangeFiles={(files) => setDraft((draft) => ({ ...draft, files }))}
            onUploadProblem={(text) => setFailure(text ? { text, isStale: false } : undefined)}
            diagnostics={saved.check?.diagnostics ?? null}
            isDirty={isDirty}
            work={work}
            onCheck={() => void check()}
          />
        </TabsPanel>
      </div>
    </Tabs>
  );
}

const isTextField = (target: EventTarget) =>
  target instanceof HTMLTextAreaElement ||
  (target instanceof HTMLInputElement && target.type === "text");

/** Escape leaves the settings; in the designer it only drops what is being typed. */
const keepEscape = (event: React.KeyboardEvent) => {
  if (event.key === "Escape") event.preventDefault();
};

function ArchiveMenu({ automation: { id, title } }: { readonly automation: ChartAutomation }) {
  const t = useTranslation();
  const navigate = useNavigate();
  const [isConfirming, setIsConfirming] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const archive = async () => {
    setIsBusy(true);
    setError(null);
    try {
      await api("chartAutomations.archive", { id });
      appAtomRegistry.refresh(chartAutomationList);
      await navigate({ to: "/settings/automations/runs", ignoreBlocker: true });
    } catch (cause) {
      setError(describeFailure(cause));
      setIsBusy(false);
    }
  };
  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button size="icon-sm" variant="ghost" aria-label={t("Actions for {0}", title)} />
          }
        >
          <MoreHorizontalIcon className="size-4" />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem variant="destructive" onClick={() => setIsConfirming(true)}>
            <ArchiveIcon />
            {t("Archive for good")}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <AlertDialog
        open={isConfirming}
        onOpenChange={(open) => {
          if (!isBusy) setIsConfirming(open);
        }}
      >
        <DialogPopup closeButton={false}>
          <DialogHeader>
            <DialogTitle>{t('Archive "{0}" for good?', title)}</DialogTitle>
            <DialogDescription>
              {t("Its drawing and code can't be opened again.")}
            </DialogDescription>
          </DialogHeader>
          {error !== null && (
            <DialogPanel>
              <ErrorText text={error} />
            </DialogPanel>
          )}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={isBusy} />}>
              {t("Cancel")}
            </DialogClose>
            <Button variant="destructive" disabled={isBusy} onClick={() => void archive()}>
              {t("Archive for good")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </AlertDialog>
    </>
  );
}
