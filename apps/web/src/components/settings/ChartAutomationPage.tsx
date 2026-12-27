import type { Blueprint, BlueprintProgram } from "@t45/contracts/models/Blueprint";
import * as BlueprintModel from "@t45/contracts/models/Blueprint";
import {
  type ChartAutomation,
  ChartAutomationId,
  Refused,
  SourceFiles,
} from "@t45/contracts/models/ChartAutomation";
import { ChartRunId } from "@t45/contracts/models/ChartRun";
import { generateId } from "@t45/contracts/models/primitives";
import type { Creating, ShownCollection } from "@t45/dynamic-renderer/DataEditor";
import { toCollectionFields } from "@t45/dynamic-renderer/model/collectionFields";
import { updateDataTypes, writeDataType } from "@t45/dynamic-renderer/model/dataTypes";
import { getProgramPath } from "@t45/dynamic-renderer/model/programs";
import { needsCode } from "@t45/dynamic-renderer/model/writeSource";
import { useBlocker, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  MessageCircleIcon,
  MoreHorizontalIcon,
  PlayIcon,
} from "lucide-react";
import { lazy, type ReactNode, Suspense, useEffect, useEffectEvent, useRef, useState } from "react";

import { useTranslation } from "~/i18n/locale";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { chartAutomationList, programUses, watchChartAutomation } from "../../state/agents";
import { appAtomRegistry } from "../../state/atomRegistry";
import { apiQuery, useApiQuery } from "../../state/rpc";
import { AssistantChatPanel } from "../chat/AssistantChatPanel";
import { PageBreadcrumb } from "../PageBreadcrumb";
import { PageHeader } from "../PageHeader";
import { ChartRun } from "../runs/ChartRun";
import { ChartRunList } from "../runs/ChartRunList";
import { StartChartRun } from "../runs/StartChartRun";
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
import { SidebarInset } from "../ui/sidebar";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../ui/tabs";
import { collectionListQuery } from "../collections/collectionQueries";
import { dataTypeList, useDataTypes, useLinkableCollections } from "./dataTypes";
import { type Draft, takeLatest } from "./chartAutomations.logic";
import { ChartAutomationCode } from "./ChartAutomationCode";
import { CollectionPreview } from "./CollectionPreview";
import type { ChartAutomationSearch, Place } from "./programPlaces";
import { ProgramUses, WayBack } from "./ProgramTrail";

// The designer lays out and runs charts, which only its own view needs.
const Designer = lazy(() =>
  import("@t45/dynamic-renderer/Designer").then(({ Designer }) => ({ default: Designer })),
);

const ProgramPreview = lazy(() =>
  import("./ProgramPreview").then(({ ProgramPreview }) => ({ default: ProgramPreview })),
);

/** What people describe while they draw is there for everyone, like what is made in the settings. */
const creating: Creating = {
  createDataType: async (dataType) => {
    await api("dataTypes.create", writeDataType(dataType));
    appAtomRegistry.refresh(dataTypeList);
  },
  createCollection: async ({ title, dataType, key }) => {
    const { id } = await api("collections.create", {
      title,
      dataType,
      fields: [],
      primaryKeyFieldId: toCollectionFields([key])[0]!.id,
      memberUserIds: [],
    });
    appAtomRegistry.refresh(collectionListQuery);
    return id;
  },
  describeFailure,
};

const renderCollection = (shown: ShownCollection) => (
  <CollectionPreview key={shown.collectionId} {...shown} />
);

const isStale = Schema.is(Refused);
const isDrawable = Schema.is(BlueprintModel.Blueprint);
const isSavable = Schema.is(SourceFiles);

type PageProps = {
  readonly search: ChartAutomationSearch;
  /** A new page is one that the browser's back button leaves again. */
  readonly onChangeSearch: (
    search: ChartAutomationSearch,
    options?: { readonly isNewPage: boolean },
  ) => void;
};

/** Asks anew where the statecharts and agents in these drawings are used. */
function refreshUses(...blueprints: ReadonlyArray<Blueprint>) {
  for (const { implementation } of blueprints.flatMap(({ programs }) => programs))
    if (implementation && "id" in implementation)
      appAtomRegistry.refresh(programUses({ type: implementation.type, id: implementation.id }));
}

const assistantChats = apiQuery("chats.getChartAutomationChat");

/**
 * A statechart automation: its drawing, the code that programmers write for it, and an assistant to
 * change the drawing with.
 */
export function ChartAutomationPage({ id, ...props }: PageProps & { readonly id: string }) {
  const t = useTranslation();
  const [reloadCount, setReloadCount] = useState(0);
  const { data: latest, error } = useApiQuery(
    watchChartAutomation({ id: ChartAutomationId.make(id) }),
  );
  if (latest === null) {
    return (
      <Frame search={props.search}>
        <div className="p-6">
          {error !== null ? (
            <ErrorText text={error} />
          ) : (
            <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
          )}
        </div>
      </Frame>
    );
  }
  return (
    <ChartAutomationEditor
      key={reloadCount}
      latest={latest}
      onReload={() => setReloadCount((count) => count + 1)}
      {...props}
    />
  );
}

function Frame({
  search: { from, chat },
  tabTitle,
  children,
}: {
  readonly search: ChartAutomationSearch;
  readonly tabTitle?: string;
  readonly children: ReactNode;
}) {
  const t = useTranslation();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none isolate">
      <PageHeader>
        <PageBreadcrumb
          title={t("Statechart automation")}
          tabTitle={tabTitle}
          parent={from && <WayBack from={from} isChatOpen={chat === true} />}
        />
      </PageHeader>
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
    </SidebarInset>
  );
}

function ChartAutomationEditor({
  latest,
  search,
  onChangeSearch,
  onReload,
}: PageProps & {
  /** The automation as the server has it, whoever saved it. */
  readonly latest: ChartAutomation;
  /** Takes the automation as the server has it, dropping what isn't saved. */
  readonly onReload: () => void;
}) {
  const t = useTranslation();
  const navigate = useNavigate();
  const { view = "drawing", file, run, chat: isChatOpen = false, look = [], from, at } = search;
  /** What stays the same wherever people go on this page. */
  const kept: ChartAutomationSearch = {
    ...(from && { from }),
    ...(isChatOpen && { chat: true }),
  };
  const [designerId] = useState(() => generateId());
  const [saved, setSaved] = useState(latest);
  const [draft, setDraft] = useState<Draft>(latest);
  const [work, setWork] = useState<"saving" | "checking" | null>(null);
  const [failure, setFailure] = useState<{ readonly text: string; readonly isStale: boolean }>();
  /** The automation to run, while people say what sets it off. */
  const [starting, setStarting] = useState<ChartAutomation>();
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

  const failAsStale = () =>
    setFailure({
      text: t(
        "Someone else saved this automation since you opened it, so your changes aren't saved. Reload it to go on from their version.",
      ),
      isStale: true,
    });
  const fail = (cause: unknown) =>
    isStale(cause) ? failAsStale() : setFailure({ text: describeFailure(cause), isStale: false });

  // Somebody else saved it, such as the assistant. What only they changed shows at once.
  const [seenRevision, setSeenRevision] = useState(latest.revision);
  if (work === null && latest.revision > saved.revision && latest.revision > seenRevision) {
    setSeenRevision(latest.revision);
    const taken = takeLatest(draft, saved, latest);
    if (taken === undefined) failAsStale();
    else {
      setSaved(taken.saved);
      setDraft(taken.draft);
      if (failure?.isStale) setFailure(undefined);
    }
  }

  // Whoever saved it, such as the assistant, may have changed a data type along with it.
  useEffect(() => appAtomRegistry.refresh(dataTypeList), [latest.revision]);
  // The drawing takes each data type as it is now. That is a change like any other, to save or undo.
  const dataTypes = useDataTypes();
  const collections = useLinkableCollections();
  const [seenDataTypes, setSeenDataTypes] = useState<typeof dataTypes>();
  if (dataTypes !== seenDataTypes) {
    setSeenDataTypes(dataTypes);
    const blueprint = updateDataTypes(draft.blueprint, dataTypes ?? []);
    if (blueprint !== draft.blueprint) setDraft({ ...draft, blueprint });
  }

  const saveDraft = async (): Promise<ChartAutomation | undefined> => {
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
      refreshUses(saved.blueprint, blueprint);
      return next;
    } catch (cause) {
      fail(cause);
      return undefined;
    } finally {
      setWork(null);
    }
  };

  const saving = useRef<Promise<ChartAutomation | undefined>>(undefined);
  /** Answers with what is saved now, or undefined when it couldn't be saved. */
  const save = () => (saving.current = saveDraft());

  // The assistant works on what is saved, so while it is there each change to the drawing is.
  const shouldSaveDrawing =
    isChatOpen &&
    work === null &&
    failure === undefined &&
    draft.blueprint !== saved.blueprint &&
    title !== "" &&
    isDrawable(draft.blueprint);
  const saveDrawing = useEffectEvent(() => void save());
  useEffect(() => {
    if (shouldSaveDrawing) saveDrawing();
  }, [shouldSaveDrawing]);
  /** Whether everything is saved now. */
  const saveAll = async () => {
    if (work === "saving") return (await saving.current) !== undefined;
    return !isDirty || (await save()) !== undefined;
  };

  /** Goes to the page of what does the work of the program people look into. */
  const openProgram = async ({ name, implementation }: BlueprintProgram) => {
    if (!(await saveAll())) return;
    const { chart } = look.at(-1)!;
    const chat = isChatOpen && { chat: true as const };
    if (implementation?.type === "code") {
      const code = { view: "code", file: getProgramPath(name) } as const;
      if (chart === saved.id) return onChangeSearch({ ...kept, ...code }, { isNewPage: true });
      return navigate({
        to: "/settings/automations/statecharts/$id",
        params: { id: chart },
        search: { from: [...(from ?? []), ...look.slice(0, -1)], ...chat, ...code },
        ignoreBlocker: true,
      });
    }
    const trail = { from: [...(from ?? []), ...look] };
    if (implementation?.type === "agent")
      return navigate({
        to: "/settings/agents/$agentId",
        params: { agentId: implementation.id },
        search: trail,
        ignoreBlocker: true,
      });
    if (implementation?.type === "statechart")
      return navigate({
        to: "/settings/automations/statecharts/$id",
        params: { id: implementation.id },
        search: { ...trail, ...chat },
        ignoreBlocker: true,
      });
  };

  /** Answers with the automation once its code is checked, or undefined when it couldn't be. */
  const checkCode = async (current: ChartAutomation) => {
    setFailure(undefined);
    setWork("checking");
    try {
      // The compiler would answer a mistake in the drawing with errors all over the code.
      const { findOpenPoints, findProblems } =
        await import("@t45/dynamic-renderer/model/findProblems");
      const [problem] = [
        ...findProblems(current.blueprint).map(({ message }) => message),
        ...findOpenPoints(current.blueprint),
      ];
      if (problem) {
        const text = t("The drawing has a mistake, so the code can't be checked: {0}", problem);
        setFailure({ text, isStale: false });
        return undefined;
      }
      const { id, revision } = current;
      const { check } = await api("chartAutomations.check", { id, revision });
      const next = { ...current, check };
      setSaved(next);
      return next;
    } catch (cause) {
      fail(cause);
      return undefined;
    } finally {
      setWork(null);
    }
  };
  const saveAndCheck = async () => {
    const current = isDirty ? await save() : saved;
    if (current) await checkCode(current);
  };

  const showRun = (run: ChartRunId) =>
    onChangeSearch({ ...kept, view: "runs", run }, { isNewPage: true });
  /** Asks for what sets a run off, once the code has passed its check. */
  const prepareRun = async () => {
    const current = isDirty ? await save() : saved;
    if (current === undefined) return;
    if (!needsCode(current.blueprint)) return setStarting(current);
    const checked = current.check === null ? await checkCode(current) : current;
    if (checked === undefined) return;
    if (checked.check?.diagnostics.length === 0) return setStarting(checked);
    onChangeSearch({ ...kept, view: "code" }, { isNewPage: true });
    setFailure({ text: t("The code has errors, so it can't run yet."), isStale: false });
  };

  const changeChat = (isOpen: boolean) => {
    const { chat: _, ...others } = search;
    onChangeSearch({ ...others, ...(isOpen && { chat: true }) });
  };
  const lookInto = (look: ReadonlyArray<Place>) =>
    onChangeSearch({ ...kept, ...(look.length > 0 && { look }) }, { isNewPage: true });

  return (
    <>
      {isChatOpen && (
        <AssistantChatPanel
          source={assistantChats({ chartAutomationId: saved.id })}
          heldOn={{ chartAutomationId: saved.id }}
          historyLabel={t("Chats on this automation")}
          prepareSend={saveAll}
          onClose={() => changeChat(false)}
        />
      )}
      <Frame search={search} tabTitle={saved.title}>
        <Tabs
          value={view}
          onValueChange={(value) =>
            onChangeSearch({
              ...kept,
              ...((value === "code" || value === "runs") && { view: value }),
            })
          }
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
                <TabsTab value="runs">{t("Runs")}</TabsTab>
              </TabsList>
              <Button
                size="sm"
                variant={isChatOpen ? "secondary" : "ghost"}
                aria-pressed={isChatOpen}
                onClick={() => changeChat(!isChatOpen)}
              >
                <MessageCircleIcon />
                {t("Chat")}
              </Button>
              <div className="ms-auto flex items-center gap-3">
                <ProgramUses type="statechart" id={saved.id} from={from} />
                <span aria-live="polite" className="text-xs text-muted-foreground">
                  {work !== null
                    ? work === "saving"
                      ? t("Saving…")
                      : t("Checking…")
                    : isUnsaved
                      ? t("Unsaved changes.")
                      : t("All changes saved.")}
                </span>
                <Button
                  size="sm"
                  disabled={!isUnsaved || work !== null}
                  onClick={() => void save()}
                >
                  {t("Save")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={work !== null}
                  onClick={() => void prepareRun()}
                >
                  <PlayIcon aria-hidden />
                  {t("Run now")}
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
                className={`h-full ${look.length > 0 ? "min-w-[50rem]" : "min-w-[56rem]"}`}
                onInput={({ target }) => setIsTyping(isTextField(target))}
                onBlur={() => setIsTyping(false)}
              >
                <Suspense
                  fallback={<p className="p-6 text-sm text-muted-foreground">{t("Loading…")}</p>}
                >
                  <Designer
                    id={designerId}
                    blueprint={draft.blueprint}
                    onChange={(blueprint: Blueprint) =>
                      setDraft((draft) => ({ ...draft, blueprint }))
                    }
                    isTryOpenAtFirst={false}
                    startAt={at}
                    onShowProgram={(step) => lookInto([{ chart: saved.id, step }])}
                    shownProgram={
                      look[0] && {
                        step: look[0].step,
                        content: (
                          <Suspense fallback={<div />}>
                            <ProgramPreview
                              key={look.map(({ chart, step }) => `${chart} ${step}`).join()}
                              id={saved.id}
                              draft={draft}
                              look={look}
                              onLook={lookInto}
                              onEdit={(change) =>
                                setDraft((draft) => ({
                                  ...draft,
                                  blueprint: change(draft.blueprint),
                                }))
                              }
                              onOpen={(program) => void openProgram(program)}
                            />
                          </Suspense>
                        ),
                      }
                    }
                    {...(dataTypes && { dataTypes })}
                    collections={collections}
                    creating={creating}
                    renderCollection={renderCollection}
                  />
                </Suspense>
              </div>
            </TabsPanel>
            <TabsPanel value="code" className="flex min-h-0 flex-1 flex-col">
              <ChartAutomationCode
                title={saved.title}
                blueprint={draft.blueprint}
                files={draft.files}
                firstPath={file}
                onChangeFiles={(files) => setDraft((draft) => ({ ...draft, files }))}
                onUploadProblem={(text) => setFailure(text ? { text, isStale: false } : undefined)}
                diagnostics={saved.check?.diagnostics ?? null}
                isDirty={isDirty}
                work={work}
                onCheck={() => void saveAndCheck()}
              />
            </TabsPanel>
            <TabsPanel value="runs" className="min-h-0 flex-1 overflow-y-auto">
              {run === undefined ? (
                <div className="mx-auto max-w-3xl p-6">
                  <ChartRunList automationId={saved.id} onOpen={showRun} />
                </div>
              ) : (
                <ChartRun
                  runId={ChartRunId.make(run)}
                  trail={
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => onChangeSearch({ ...kept, view: "runs" }, { isNewPage: true })}
                    >
                      <ArrowLeftIcon aria-hidden />
                      {t("Runs")}
                    </Button>
                  }
                />
              )}
            </TabsPanel>
          </div>
        </Tabs>
      </Frame>
      {starting && (
        <StartChartRun
          automation={starting}
          onStarted={(run) => {
            setStarting(undefined);
            showRun(run);
          }}
          onClose={() => setStarting(undefined)}
        />
      )}
    </>
  );
}

const isTextField = (target: EventTarget) =>
  target instanceof HTMLTextAreaElement ||
  (target instanceof HTMLInputElement && target.type === "text");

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
