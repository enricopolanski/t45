import { type Message, useLocale, useTranslation } from "~/i18n/locale";
import { type Automation, type PauseReason, webhookPath } from "@t45/contracts/models/Automation";
import { canUse } from "@t45/contracts/models/Agent";
import type { AutomationRun, AutomationSummary } from "@t45/contracts/resources/Automations";
import { Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  BotIcon,
  CalendarIcon,
  CirclePlayIcon,
  CopyIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  TimerIcon,
  UserCheckIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useGuardedAction } from "../../hooks/useGuardedAction";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useRowKeys } from "../../hooks/useRowKeys";
import { describeFailure } from "../../lib/failures";
import { randomUUID } from "../../lib/utils";
import { api } from "../../rpc/api";
import { agentsList, stepAutomationList } from "../../state/agents";
import { appAtomRegistry } from "../../state/atomRegistry";
import { apiWatch, useApiQuery } from "../../state/rpc";
import { useSession } from "../../state/session";
import {
  formatDayAwareTimestamp,
  formatDurationLabel,
  formatRelativeTimeLabel,
} from "../../timestampFormat";
import { ExecutionNotice } from "../programs/ExecutionNotice";
import { ProgressReport, useReportText } from "../ProgressReport";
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
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { RunHistory } from "../work/RunPage";
import { RUN_STATUSES, RunDetail } from "../work/StepPage";
import { useWorkDirectory } from "../work/useWorkDirectory";
import { actorName, runNumber, runTitle } from "../work/workLogic";
import { AutomationNavButton, AutomationSettingsLayout } from "./AutomationSettingsLayout";
import {
  draftOf,
  type DraftPhase,
  EMPTY_DRAFT,
  settingsFromDraft,
  type DraftState,
  type WhenDraft,
} from "./automationsSettings.logic";

const automationList = apiWatch("automations.watch", { idleTtlMs: 30_000 })(undefined);

const PAUSED_BECAUSE = {
  agent_archived: "Paused: its agent is archived. Choose another agent to resume.",
  no_sponsor: "Paused: it runs under no admin's name. Run it under your name to resume.",
  sponsor_inactive:
    "Paused: it runs for {0}, who is no longer active. Run it under your name to resume.",
  sponsor_not_admin:
    "Paused: it runs for {0}, who is no longer an admin. Run it under your name to resume.",
  agent_unavailable:
    "Paused: it runs for {0}, who can't use its agent. Run it under your name to resume.",
} as const satisfies Record<PauseReason, Message>;

function reportFailure(title: string, description: string) {
  toastManager.add({ type: "error", title, description });
}

export function AutomationsSettings({
  selectedId,
  onSelect,
}: {
  readonly selectedId: string | null;
  readonly onSelect: (id: string | null) => void;
}) {
  const t = useTranslation();
  const automationsQuery = useApiQuery(automationList);
  const automations = automationsQuery.data;
  const [editor, setEditor] = useState<{ automation: Automation | null } | null>(null);
  const selected = automations?.find(({ id }) => id === selectedId) ?? null;
  const sponsorName = actorName(useWorkDirectory(), selected?.sponsorUserId ?? null);
  const shown = selected === null ? (automations ?? []) : [selected];
  const runs = shown
    .flatMap((automation) =>
      automation.runs.map((run) => ({
        run,
        automation,
        number: runNumber(
          automation.runs.filter(({ stepId }) => stepId === run.stepId),
          run,
        ),
      })),
    )
    .toSorted(
      (a, b) => DateTime.toEpochMillis(b.run.startedAt) - DateTime.toEpochMillis(a.run.startedAt),
    );
  return (
    <AutomationSettingsLayout
      label={t("Automations")}
      navigation={
        <>
          <AutomationNavButton isCurrent={selected === null} onSelect={() => onSelect(null)}>
            <CirclePlayIcon aria-hidden className="size-4 shrink-0" />
            {t("All automations")}
          </AutomationNavButton>
          <h2 className="mt-3 px-2 text-xs leading-6 font-medium text-muted-foreground">
            {t("Automations")}
          </h2>
          {(automations ?? []).map((automation) => (
            <AutomationNavButton
              key={automation.id}
              isCurrent={automation.id === selected?.id}
              onSelect={() => onSelect(automation.id)}
            >
              <span
                aria-hidden
                className="flex size-5 shrink-0 items-center justify-center rounded-full bg-info/8 text-info-foreground"
              >
                <BotIcon className="size-3" />
              </span>
              <span className="min-w-0">{automation.title}</span>
            </AutomationNavButton>
          ))}
          <Button
            size="sm"
            variant="outline"
            className="mt-3"
            onClick={() => setEditor({ automation: null })}
          >
            <PlusIcon aria-hidden />
            {t("New automation")}
          </Button>
        </>
      }
    >
      <div className="mb-4 flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="text-2xl font-semibold tracking-tight">
            {selected?.title ?? t("All automations")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {selected === null
              ? t("Showing runs from all automations")
              : t("Showing runs from this automation")}
          </p>
          {selected?.schedule !== undefined && (
            <p className="text-sm text-muted-foreground">
              {selected.pauseReason !== null
                ? t(PAUSED_BECAUSE[selected.pauseReason], sponsorName)
                : selected.schedule.type === "webhook"
                  ? t("Runs for {0} on each request to its webhook URL", sponsorName)
                  : selected.nextRunAt === undefined
                    ? null
                    : t(
                        "Runs for {0} by itself, next at {1}",
                        sponsorName,
                        formatDayAwareTimestamp(selected.nextRunAt),
                      )}
            </p>
          )}
        </div>
        {selected !== null && (
          <AutomationActions
            automation={selected}
            onEdit={() => setEditor({ automation: selected })}
            onChanged={automationsQuery.refresh}
          />
        )}
      </div>
      {automationsQuery.error ? (
        <ErrorText text={automationsQuery.error} />
      ) : !automations ? (
        <p className="text-sm text-muted-foreground">{t("Loading automations…")}</p>
      ) : runs.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("No runs yet.")}</p>
      ) : (
        <section aria-label={t("Runs")} className="overflow-hidden rounded-xl border bg-card">
          <h3 className="bg-muted/40 px-4 py-2.5 text-xs font-medium text-muted-foreground">
            {runs.length === 1 ? t("1 run") : t("{0} runs", runs.length)}
          </h3>
          <ol>
            {runs.map(({ run, automation, number }) => (
              <AutomationRunRow
                key={run.chatId}
                run={run}
                automation={automation}
                number={number}
              />
            ))}
          </ol>
        </section>
      )}
      {editor ? (
        <AutomationEditorDialog
          automation={editor.automation}
          onSaved={automationsQuery.refresh}
          onClose={() => setEditor(null)}
        />
      ) : null}
    </AutomationSettingsLayout>
  );
}

/** The list streams run changes only, so changing an automation refreshes it. */
function AutomationActions({
  automation,
  onEdit,
  onChanged,
}: {
  readonly automation: AutomationSummary;
  readonly onEdit: () => void;
  readonly onChanged: () => void;
}) {
  const t = useTranslation();
  const { isBusy, act } = useGuardedAction();
  const viewerId = useSession()?.userId;
  // Only the admin it runs for gets its webhook URL.
  const path = webhookPath(automation);
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: t("Webhook URL copied") }),
    onError: () => reportFailure(t("Couldn't copy to the clipboard"), ""),
  });
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={isBusy}
            aria-label={t("Actions for {0}", automation.title)}
          />
        }
      >
        <MoreHorizontalIcon className="size-4" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={onEdit}>
          <PencilIcon />
          {t("Edit")}
        </MenuItem>
        <MenuItem
          onClick={() =>
            void act(t("Could not run automation"), () =>
              api("programs.start", {
                programId: automation.id,
                input: { text: null },
                commandId: randomUUID(),
              }),
            )
          }
        >
          <PlayIcon />
          {t("Run now")}
        </MenuItem>
        {path !== null && (
          <MenuItem onClick={() => copyToClipboard(new URL(path, window.location.origin).href)}>
            <CopyIcon />
            {t("Copy webhook URL")}
          </MenuItem>
        )}
        {automation.schedule !== undefined && automation.sponsorUserId !== viewerId && (
          <MenuItem
            onClick={() =>
              void act(t("Could not take over automation"), async () => {
                await api("automations.takeOver", { id: automation.id });
                toastManager.add({
                  type: "success",
                  title: t("It runs under your name now"),
                  ...(automation.schedule?.type === "webhook"
                    ? { description: t("Its old webhook URL no longer works: copy the new one.") }
                    : {}),
                });
                onChanged();
              })
            }
          >
            <UserCheckIcon />
            {t("Run under my name")}
          </MenuItem>
        )}
        <MenuItem
          variant="destructive"
          onClick={() =>
            void act(t("Could not archive automation"), async () => {
              await api("automations.archive", { id: automation.id });
              onChanged();
            })
          }
        >
          <ArchiveIcon />
          {t("Archive for good")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/**
 * One run of a phase: how it stands, what it is called, and what it reported. A run on a step
 * names its ticket and offers what the step offers its viewer; a step the viewer doesn't see shows
 * neither.
 */
function AutomationRunRow({
  run,
  automation,
  number,
}: {
  readonly run: AutomationRun;
  readonly automation: AutomationSummary;
  readonly number: number;
}) {
  const t = useTranslation();
  const reportText = useReportText();
  const now = useNowMinute();
  const { isBusy, act } = useGuardedAction();
  const title = runTitle(automation, run.phase);
  const step = run.step ?? null;
  const { label, Icon, tone } = RUN_STATUSES[run.status];
  const callOnStep = (tag: "workflows.runStepAutomation" | "workflows.stopStepAutomation") =>
    run.stepId !== null &&
    void act(
      tag === "workflows.stopStepAutomation"
        ? t("Could not stop run")
        : t("Could not run automation"),
      () => api(tag, { stepId: run.stepId!, automationId: automation.id, commandId: randomUUID() }),
    );
  const runAgain =
    run.stepId === null
      ? () =>
          void act(t("Could not run automation"), () =>
            api("programs.start", {
              programId: automation.id,
              input: { text: null },
              commandId: randomUUID(),
            }),
          )
      : step?.canRun
        ? () => callOnStep("workflows.runStepAutomation")
        : null;
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-2 border-t px-4 py-3 text-sm">
      <div className="flex min-w-0 shrink grow basis-70 flex-col gap-1">
        <p className="flex items-center gap-2">
          <span role="img" aria-label={t(label)} className="flex size-4 shrink-0">
            <Icon aria-hidden className={`size-4 ${tone}`} />
          </span>
          <span className="min-w-0 font-semibold">{title}</span>
          <span className="text-xs text-muted-foreground">
            {step !== null && run.stepId !== null ? (
              <Link
                to="/my-work/$stepId/runs/$chatId"
                params={{ stepId: run.stepId, chatId: run.chatId }}
                className="hover:text-foreground hover:underline"
              >
                #{number}
              </Link>
            ) : run.stepId === null ? (
              <Link
                to="/settings/automations/runs/$chatId"
                params={{ chatId: run.chatId }}
                className="hover:text-foreground hover:underline"
              >
                #{number}
              </Link>
            ) : (
              `#${number}`
            )}
          </span>
        </p>
        {run.parentChatId !== null && (
          <p className="pl-6">
            <ParentRunLink parentChatId={run.parentChatId} />
          </p>
        )}
        {run.status === "running" ? (
          <ProgressReport report={run.latestReport} isRunning />
        ) : (
          run.latestReport !== null && (
            <p className="pl-6 text-xs wrap-break-word">{reportText(run.latestReport)}</p>
          )
        )}
      </div>
      <div className="flex min-w-0 shrink basis-45 pt-px">
        {step !== null && run.stepId !== null && (
          <Link
            to="/my-work/$stepId"
            params={{ stepId: run.stepId }}
            className="inline-flex h-5.5 max-w-full items-center truncate rounded-full bg-info/8 px-2 text-xs font-medium text-info-foreground hover:underline"
          >
            {step.ticketTitle}
          </Link>
        )}
      </div>
      <div className="flex shrink-0 basis-30 flex-col gap-1 pt-0.5 text-xs text-muted-foreground">
        <RunDetail Icon={CalendarIcon}>{formatRelativeTimeLabel(run.startedAt, now)}</RunDetail>
        <RunDetail Icon={TimerIcon}>
          {run.endedAt === null
            ? t("In progress")
            : formatDurationLabel(run.startedAt, run.endedAt)}
        </RunDetail>
      </div>
      <div className="flex shrink-0 basis-16 justify-end">
        {run.status === "running"
          ? step?.canStop && (
              <Button
                size="xs"
                variant="outline"
                disabled={isBusy}
                onClick={() => callOnStep("workflows.stopStepAutomation")}
              >
                <SquareIcon aria-hidden className="size-2.5 fill-current" />
                {t("Stop")}
              </Button>
            )
          : runAgain !== null && (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={isBusy}
                      aria-label={t("Options for {0} run {1}", title, number)}
                    />
                  }
                >
                  <MoreHorizontalIcon aria-hidden />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuItem onClick={runAgain}>
                    <PlayIcon />
                    {t("Run again")}
                  </MenuItem>
                </MenuPopup>
              </Menu>
            )}
      </div>
    </li>
  );
}

function AutomationEditorDialog({
  automation,
  onSaved,
  onClose,
}: {
  readonly automation: Automation | null;
  readonly onSaved: () => void;
  readonly onClose: () => void;
}) {
  const t = useTranslation();
  const agentsQuery = useApiQuery(agentsList);
  const userId = useSession()?.userId;
  // An admin also lists other people's private agents, to manage them and never to run them.
  const activeAgents =
    agentsQuery.data?.filter(
      (agent) => agent.status === "active" && userId !== undefined && canUse(agent, userId),
    ) ?? null;
  const [draft, setDraft] = useState<DraftState>(
    automation === null ? EMPTY_DRAFT : draftOf(automation),
  );
  const phaseRows = useRowKeys(draft.nextPhases?.length ?? 0);
  const patch = (change: Partial<DraftState>) => setDraft((current) => ({ ...current, ...change }));
  const [saving, setSaving] = useState(false);
  const stepContextItems = [
    { value: "included", label: t("Include in the initial message") },
    { value: "on_demand", label: t("Read on demand") },
  ] as const;

  // A new automation runs on the first active agent until another is picked.
  const agentId = draft.agentId ?? activeAgents?.[0]?.id ?? null;
  const agentName =
    agentsQuery.error ??
    (activeAgents === null
      ? t("Loading agents…")
      : (activeAgents.find((agent) => agent.id === agentId)?.name ??
        (agentId ? t("An archived or private agent") : t("No active agents"))));

  const submit = async () => {
    const checked = settingsFromDraft({ ...draft, agentId });
    if ("problem" in checked) {
      reportFailure(t(checked.problem.title), t(checked.problem.description));
      return;
    }
    // Stays saving through a successful save, until the dialog closes.
    setSaving(true);
    try {
      await (automation
        ? api("automations.update", { id: automation.id, ...checked.settings })
        : api("automations.create", checked.settings));
      appAtomRegistry.refresh(stepAutomationList);
      onSaved();
      onClose();
    } catch (error) {
      setSaving(false);
      reportFailure(t("Could not save automation"), describeFailure(error));
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{automation ? t("Edit automation") : t("New automation")}</DialogTitle>
          <DialogDescription>
            {t("Changes apply everywhere this automation is used, on its next run.")}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <Fieldset disabled={saving}>
            <Field label={t("Name")}>
              <Input
                maxLength={200}
                placeholder={t("e.g. Check for Sentry issues")}
                value={draft.title}
                onChange={(event) => patch({ title: event.target.value })}
              />
            </Field>

            <Field label={t("Prompt")}>
              <Textarea
                className="max-h-64 overflow-y-auto"
                placeholder={t("What should the agent do each time this runs?")}
                value={draft.prompt}
                onChange={(event) => patch({ prompt: event.target.value })}
              />
            </Field>

            <Field label={t("Step context")}>
              <Select
                value={draft.stepContext ?? "included"}
                items={stepContextItems}
                onValueChange={(value) => {
                  if (value === "included" || value === "on_demand") patch({ stepContext: value });
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {stepContextItems.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>

            <Field label={t("Agent")}>
              <Select
                value={agentId}
                disabled={!activeAgents?.length}
                onValueChange={(value) =>
                  patch({ agentId: activeAgents?.find((agent) => agent.id === value)?.id ?? null })
                }
              >
                <SelectTrigger size="sm">
                  <SelectValue>{agentName}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {(activeAgents ?? []).map((agent) => (
                    <SelectItem key={agent.id} value={agent.id}>
                      {agent.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>

            <WhenField when={draft.when} onChange={(when) => patch({ when })} />

            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                checked={draft.isStartableByAgents ?? false}
                onCheckedChange={(checked) => patch({ isStartableByAgents: checked })}
              />
              <span className="min-w-0">
                <span className="block">{t("Other agents' runs can start it")}</span>
                <span className="block text-xs text-muted-foreground">
                  {t(
                    "An agent with Run automations can then start it from a run that acts only for organization admins who can use this automation's agent.",
                  )}
                </span>
              </span>
            </label>

            <div className="grid grid-cols-[1fr_8rem] gap-3">
              <Field label={t("Run queue (optional)")}>
                <Input
                  value={draft.runQueueName ?? ""}
                  onChange={(event) => patch({ runQueueName: event.target.value })}
                  placeholder={t("Automations with the same queue share its limit")}
                />
              </Field>
              <Field label={t("Runs at once")}>
                <Input
                  type="number"
                  min={1}
                  value={draft.runQueueMaxRuns ?? ""}
                  onChange={(event) => patch({ runQueueMaxRuns: event.target.value })}
                />
              </Field>
            </div>

            <Field label={t("Result schema (JSON Schema, optional)")}>
              <Textarea
                value={draft.resultSchemaText ?? ""}
                onChange={(event) => patch({ resultSchemaText: event.target.value })}
                placeholder={'{"type": "object", "properties": {…}}'}
                className="min-h-24"
              />
            </Field>

            {(draft.nextPhases ?? []).length > 0 && (
              <Field label={t("Name of phase {0}", 1)}>
                <Input
                  maxLength={200}
                  value={draft.firstPhaseTitle ?? ""}
                  onChange={(event) => patch({ firstPhaseTitle: event.target.value })}
                />
              </Field>
            )}

            {(draft.nextPhases ?? []).map((phase, index) => {
              const number = index + 2;
              const change = (changed: Partial<DraftPhase>) =>
                patch({
                  nextPhases: (draft.nextPhases ?? []).with(index, { ...phase, ...changed }),
                });
              return (
                <Field key={phaseRows.keys[index]} label={t("Phase {0}", number)}>
                  <Input
                    maxLength={200}
                    aria-label={t("Name of phase {0}", number)}
                    placeholder={t("Name of phase {0}", number)}
                    value={phase.title ?? ""}
                    onChange={(event) => change({ title: event.target.value })}
                  />
                  <div className="flex w-full items-center gap-2">
                    <Select
                      value={phase.agentId}
                      onValueChange={(value) =>
                        change({
                          agentId: activeAgents?.find((agent) => agent.id === value)?.id ?? null,
                        })
                      }
                    >
                      <SelectTrigger size="sm">
                        <SelectValue>
                          {activeAgents?.find((agent) => agent.id === phase.agentId)?.name ??
                            (phase.agentId ? t("An archived or private agent") : t("Agent"))}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {(activeAgents ?? []).map((agent) => (
                          <SelectItem key={agent.id} value={agent.id}>
                            {agent.name}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t("Remove phase {0}", number)}
                      onClick={() => {
                        phaseRows.remove(index);
                        patch({
                          nextPhases: (draft.nextPhases ?? []).filter((_, at) => at !== index),
                        });
                      }}
                    >
                      <XIcon />
                    </Button>
                  </div>
                  <Textarea
                    className="max-h-64 overflow-y-auto"
                    placeholder={t("What should this agent do with what the phase before found?")}
                    value={phase.prompt}
                    onChange={(event) => change({ prompt: event.target.value })}
                  />
                  <Select
                    value={phase.stepContext ?? draft.stepContext ?? "included"}
                    items={stepContextItems}
                    onValueChange={(value) => {
                      if (value === "included" || value === "on_demand")
                        change({ stepContext: value });
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={t("Step context")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {stepContextItems.map(({ value, label }) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              );
            })}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="w-fit"
              onClick={() =>
                patch({ nextPhases: [...(draft.nextPhases ?? []), { agentId: null, prompt: "" }] })
              }
            >
              <PlusIcon />
              {t("Add a phase")}
            </Button>
          </Fieldset>
        </DialogPanel>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={saving} />}>
            {t("Cancel")}
          </DialogClose>
          <Button size="sm" disabled={saving} onClick={() => void submit()}>
            {automation ? t("Save automation") : t("Create automation")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** JS day numbers (0 = Sunday), Monday first. */
const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;
/** A day's short name in the reader's language: 29 November 2026 was a Sunday. */
const dayName = (locale: string, day: number) =>
  new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    Date.UTC(2026, 10, 29 + day),
  );

/** Whether and when the automation runs by itself, besides by hand and on steps. */
function WhenField({
  when,
  onChange,
}: {
  readonly when: WhenDraft;
  readonly onChange: (when: WhenDraft) => void;
}) {
  const t = useTranslation();
  const locale = useLocale();
  const types = [
    { value: "never", label: t("Only by hand and on steps") },
    { value: "interval", label: t("Every few minutes") },
    { value: "daily", label: t("At a time of day") },
    { value: "webhook", label: t("On each request to a webhook URL") },
  ] as const;
  const patch = (change: Partial<WhenDraft>) => onChange({ ...when, ...change });
  return (
    <Field label={t("Runs by itself")}>
      <Select
        value={when.type}
        items={types}
        onValueChange={(value) => {
          const type = types.find((each) => each.value === value)?.value;
          if (type !== undefined) patch({ type });
        }}
      >
        <SelectTrigger size="sm">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {types.map(({ value, label }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {when.type === "interval" && (
        <label className="flex items-center gap-2 text-sm">
          {t("Every")}
          <Input
            type="number"
            min={1}
            className="w-24"
            aria-label={t("Minutes between runs")}
            value={when.intervalMinutes}
            onChange={(event) => patch({ intervalMinutes: event.target.value })}
          />
          {t("minutes")}
        </label>
      )}
      {when.type === "daily" && (
        <div className="flex flex-wrap items-center gap-3">
          <Input
            type="time"
            className="w-32"
            aria-label={t("Time of day")}
            value={when.timeOfDay}
            onChange={(event) => patch({ timeOfDay: event.target.value, timeZone: null })}
          />
          {WEEK.map((day) => (
            <label key={day} className="flex items-center gap-1.5 text-sm">
              <Checkbox
                checked={when.weekdays.includes(day)}
                onCheckedChange={(checked) =>
                  patch({
                    weekdays: checked
                      ? [...when.weekdays, day]
                      : when.weekdays.filter((each) => each !== day),
                    timeZone: null,
                  })
                }
              />
              {dayName(locale, day)}
            </label>
          ))}
        </div>
      )}
      {when.type === "webhook" && (
        <p className="text-xs text-muted-foreground">
          {t(
            "Once saved, copy its URL from the automation's menu. Each POST to it runs the automation, with the request's body after the prompt.",
          )}
        </p>
      )}
    </Field>
  );
}

/** One run of an automation off any step: how it stands, then its chat, read only. */
export function AutomationRunPage({ chatId }: { readonly chatId: string }) {
  const t = useTranslation();
  const now = useNowMinute();
  const { data: automations, error } = useApiQuery(automationList);
  const automation = automations?.find(({ runs }) => runs.some((run) => run.chatId === chatId));
  const run = automation?.runs.find((each) => each.chatId === chatId);
  if (automation === undefined || run === undefined || run.stepId !== null) {
    return (
      <div className="p-6">
        {error ? (
          <ErrorText text={error} />
        ) : automations === undefined ? (
          <p className="text-sm text-muted-foreground">{t("Loading…")}</p>
        ) : (
          <ErrorText text={t("This run could not be found.")} />
        )}
      </div>
    );
  }
  const number = runNumber(
    automation.runs.filter(({ stepId }) => stepId === null),
    run,
  );
  const { label, Icon, tone } = RUN_STATUSES[run.status];
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-6">
      <Link
        to="/settings/automations/runs"
        className="flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon aria-hidden className="size-4" />
        {t("Automations")}
      </Link>
      <h2 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
        <span role="img" aria-label={t(label)} className="flex shrink-0">
          <Icon aria-hidden className={`size-6 ${tone}`} />
        </span>
        {runTitle(automation, run.phase)}
        <span className="font-normal text-muted-foreground">#{number}</span>
      </h2>
      <div className="flex gap-4 text-xs text-muted-foreground">
        <RunDetail Icon={CalendarIcon}>{formatRelativeTimeLabel(run.startedAt, now)}</RunDetail>
        <RunDetail Icon={TimerIcon}>
          {run.endedAt === null
            ? t("In progress")
            : formatDurationLabel(run.startedAt, run.endedAt)}
        </RunDetail>
      </div>
      <ExecutionNotice executionId={run.chatId} />
      {run.parentChatId !== null && <ParentRunLink parentChatId={run.parentChatId} />}
      <RunHistory chatId={run.chatId} />
    </div>
  );
}

/** Links a run that another run's agent started to that run: on its step, in settings, or its chat. */
function ParentRunLink({ parentChatId }: { readonly parentChatId: string }) {
  const t = useTranslation();
  const { data: automations } = useApiQuery(automationList);
  if (!automations) return null;
  const parent = automations
    .flatMap(({ runs }) => runs)
    .find(({ chatId }) => chatId === parentChatId);
  const className = "w-fit text-xs text-muted-foreground hover:text-foreground hover:underline";
  const label = t("Started by another run");
  return parent === undefined ? (
    <Link to="/chats/$chatId" params={{ chatId: parentChatId }} className={className}>
      {label}
    </Link>
  ) : parent.stepId === null ? (
    <Link
      to="/settings/automations/runs/$chatId"
      params={{ chatId: parentChatId }}
      className={className}
    >
      {label}
    </Link>
  ) : (
    <Link
      to="/my-work/$stepId/runs/$chatId"
      params={{ stepId: parent.stepId, chatId: parentChatId }}
      className={className}
    >
      {label}
    </Link>
  );
}
