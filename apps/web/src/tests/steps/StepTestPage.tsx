import { useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { describeFailure } from "../../lib/failures";
import { api } from "../../rpc/api";
import { StepPage } from "../../components/work/StepPage";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { ErrorText } from "../../components/ui/error-text";
import { Input } from "../../components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { CaseInputs } from "./CaseInputs";
import {
  type CaseDraft,
  type CaseProject,
  countChanges,
  EMPTY_DRAFT,
  listCaseProjects,
  saveCase,
} from "./caseDraft";
import type { StepView } from "@t45/contracts/resources/Workflows";

/** A run copies a live ticket's inputs as they were; a test is inputs we fixed and named. */
type Case = { readonly name: string; readonly stepId: string; readonly isTest: boolean };

/** Tests are titled with this, runs with "TEST " and the live ticket's title. */
const TEST_TITLE = "Test: ";

const toCase = (title: string, stepId: string): Case =>
  title.startsWith(TEST_TITLE) || / · [a-z0-9]{6}$/.test(title)
    ? { name: title.replace(TEST_TITLE, ""), stepId, isTest: true }
    : { name: title.replace(/^TEST /, ""), stepId, isTest: false };

/**
 * The open tickets that have reached the same step, as cases: of the step's project and of every
 * project the viewer starts tickets in, where saved cases go.
 */
const listCases = async (stepId: string): Promise<ReadonlyArray<Case>> => {
  const { ticket, step } = await api("workflows.getStep", { stepId });
  const projects = new Set([
    ticket.projectId,
    ...(await api("workflows.listStartableProjects", undefined)).map(({ id }) => id),
  ]);
  const lists = await Promise.all(
    [...projects].map((projectId) => api("workflows.listTickets", { projectId })),
  );
  return lists.flatMap(({ tickets }) =>
    tickets.flatMap((entry) =>
      entry.status.type === "cancelled"
        ? []
        : entry.steps
            .filter(({ stepDefinitionId }) => stepDefinitionId === step.stepDefinitionId)
            .map(({ id }) => toCase(entry.title, id)),
    ),
  );
};

/**
 * A step as people see it, with a picker of its project's tickets at the same step in place of
 * the item's steps, to try its inputs as cases; the case is the step's id in the address, so a
 * reload keeps it.
 */
export function StepTestPage({ stepId }: { readonly stepId: string }) {
  const navigate = useNavigate();
  const [cases, setCases] = useState<ReadonlyArray<Case> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Loaded again when the address names a case the list hasn't got, such as one just saved.
  const isKnown = cases?.some((entry) => entry.stepId === stepId) ?? false;
  useEffect(() => {
    if (isKnown) return;
    listCases(stepId).then(setCases, (error: unknown) => setLoadError(describeFailure(error)));
  }, [isKnown, stepId]);
  if (loadError !== null) return <ErrorText text={loadError} />;
  if (cases === null) return null;
  const open = (id: string) =>
    void navigate({ to: "/tests/steps/$stepId", params: { stepId: id } });
  const picker = (
    <div className="flex flex-wrap gap-2">
      <CasePicker
        label="Runs"
        cases={cases.filter(({ isTest }) => !isTest)}
        stepId={stepId}
        onPick={open}
      />
      <CasePicker
        label="Tests"
        cases={cases.filter(({ isTest }) => isTest)}
        stepId={stepId}
        onPick={open}
      />
    </div>
  );
  const name = cases.find((entry) => entry.stepId === stepId);
  return (
    <CaseView
      key={stepId}
      stepId={stepId}
      picker={picker}
      testName={name?.isTest === true ? name.name : ""}
      onSaved={open}
    />
  );
}

/** One list of cases; shows the open case when it's one of them, its label otherwise. */
function CasePicker({
  label,
  cases,
  stepId,
  onPick,
}: {
  readonly label: string;
  readonly cases: ReadonlyArray<Case>;
  readonly stepId: string;
  readonly onPick: (stepId: string) => void;
}) {
  const isOpen = cases.some((entry) => entry.stepId === stepId);
  return (
    <Select
      value={isOpen ? stepId : null}
      onValueChange={(id) => {
        if (typeof id === "string") onPick(id);
      }}
      items={cases.map((entry) => ({ value: entry.stepId, label: entry.name }))}
    >
      <SelectTrigger aria-label={label} className="w-72" disabled={cases.length === 0}>
        <SelectValue placeholder={`${label} (${cases.length})`} />
      </SelectTrigger>
      <SelectPopup>
        {cases.map((entry) => (
          <SelectItem key={entry.stepId} value={entry.stepId}>
            {entry.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** One case: the step with its inputs editable into a draft, saved as a new case. */
function CaseView({
  stepId,
  picker,
  testName,
  onSaved,
}: {
  readonly stepId: string;
  readonly picker: ReactNode;
  /** The open test's name, offered when saving; empty for a run. */
  readonly testName: string;
  readonly onSaved: (stepId: string) => void;
}) {
  const [isNaming, setIsNaming] = useState(false);
  const [draft, setDraft] = useState<CaseDraft>(EMPTY_DRAFT);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const changes = countChanges(draft);
  return (
    <StepPage
      stepId={stepId}
      stepper={picker}
      inputs={(fields) => <CaseInputs fields={fields} draft={draft} onChange={setDraft} />}
      status={(view) => (
        <div className="flex flex-col gap-2">
          <Menu>
            <MenuTrigger disabled={isSaving} render={<Button size="sm" className="self-start" />}>
              {isSaving ? "Saving…" : changes > 0 ? `Test case · ${changes} changes` : "Test case"}
              <ChevronDownIcon />
            </MenuTrigger>
            <MenuPopup align="start">
              <MenuItem onClick={() => setIsNaming(true)}>Save test case</MenuItem>
              <MenuItem disabled={changes === 0} onClick={() => setDraft(EMPTY_DRAFT)}>
                Discard changes
              </MenuItem>
            </MenuPopup>
          </Menu>
          {saveError === null ? null : <ErrorText text={saveError} />}
          {isNaming ? (
            <NameDialog
              initial={testName}
              view={view}
              onClose={() => setIsNaming(false)}
              onSave={(name, project) => {
                setIsNaming(false);
                setIsSaving(true);
                setSaveError(null);
                saveCase(view, draft, `${TEST_TITLE}${name}`, project).then(
                  onSaved,
                  (error: unknown) => {
                    setIsSaving(false);
                    console.error("Saving the test case failed", error);
                    setSaveError(describeFailure(error));
                  },
                );
              }}
            />
          ) : null}
        </div>
      )}
    />
  );
}

/** Asks the new test's name, and the project it goes to when more than one can take it. */
function NameDialog({
  initial,
  view,
  onClose,
  onSave,
}: {
  readonly initial: string;
  readonly view: StepView;
  readonly onClose: () => void;
  readonly onSave: (name: string, project: CaseProject) => void;
}) {
  const [name, setName] = useState(initial);
  const [projects, setProjects] = useState<ReadonlyArray<CaseProject> | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    listCaseProjects(view).then(setProjects, (error: unknown) =>
      setLoadError(describeFailure(error)),
    );
  }, [view]);
  const project = projects?.find(({ id }) => id === projectId) ?? projects?.[0];
  return (
    <Dialog open onOpenChange={(isOpen) => (isOpen ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-md">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() !== "" && project !== undefined) onSave(name.trim(), project);
          }}
        >
          <DialogHeader>
            <DialogTitle>Save test case</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <Input
                aria-label="Test name"
                autoFocus
                placeholder="e.g. Without the second record"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              {loadError !== null ? (
                <ErrorText text={loadError} />
              ) : projects !== null && projects.length === 0 ? (
                <ErrorText text="No project you can start tickets in takes these inputs." />
              ) : projects !== null && projects.length > 1 ? (
                <Select
                  value={project?.id ?? null}
                  onValueChange={(id) => {
                    if (typeof id === "string") setProjectId(id);
                  }}
                  items={projects.map(({ id, name: label }) => ({ value: id, label }))}
                >
                  <SelectTrigger aria-label="Project">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {projects.map(({ id, name: label }) => (
                      <SelectItem key={id} value={id}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="submit" disabled={name.trim() === "" || project === undefined}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
