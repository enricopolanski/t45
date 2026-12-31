import { useTranslation } from "~/i18n/locale";
import type { AgentModels } from "@t45/contracts/resources/Agents";
import { type Agent, LAST_RESORT_MODEL, parseModelReference } from "@t45/contracts/models/Agent";
import type { Capability } from "@t45/contracts/models/Capability";
import type { StringId } from "@t45/contracts/models/primitives";
import type { Skill } from "@t45/contracts/models/Skill";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState, useTransition } from "react";

import { describeFailure } from "../../lib/failures";
import { saveAgent, useAgentForm } from "../../state/agents";
import { useIsAdmin } from "../../state/session";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ErrorText } from "../ui/error-text";
import { Section } from "../Section";
import { fileRecord, fileRows, FilesEditor } from "./FilesEditor";

function CapabilityPicker({
  capabilities,
  selected,
  disabled,
}: {
  readonly capabilities: ReadonlyArray<Capability>;
  readonly selected: ReadonlyArray<string>;
  readonly disabled: boolean;
}) {
  const t = useTranslation();
  return (
    <div className="flex flex-col gap-1">
      {capabilities.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("No capabilities available.")}</p>
      ) : null}
      {capabilities.map(({ id, name, description }) => (
        <label
          key={id}
          className={`flex items-start gap-2.5 rounded-md px-2 py-1.5 ${disabled ? "cursor-not-allowed" : "cursor-pointer hover:bg-muted"}`}
        >
          <Checkbox
            name="capabilities"
            value={id}
            aria-label={t("Use {0}", name)}
            defaultChecked={selected.includes(id)}
            disabled={disabled}
          />
          <span className={disabled ? "min-w-0 opacity-64" : "min-w-0"}>
            <span className="block text-sm">{name}</span>
            <span className="block text-xs text-muted-foreground">{description}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

function SkillPicker({
  skills,
  selected,
  disabled,
}: {
  readonly skills: ReadonlyArray<Skill>;
  readonly selected: ReadonlyArray<StringId>;
  readonly disabled: boolean;
}) {
  const t = useTranslation();
  const isAdmin = useIsAdmin();
  if (skills.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {t("No skills yet.")}
        {isAdmin ? (
          <>
            {" "}
            <Link to="/settings/agents/skills/new" className="underline">
              {t("Create one")}
            </Link>
            .
          </>
        ) : null}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      {skills.map((skill) => (
        <label
          key={skill.id}
          className="flex cursor-pointer items-start gap-2.5 rounded-md px-2 py-1.5 hover:bg-muted"
        >
          <Checkbox
            name="skills"
            value={skill.id}
            aria-label={t("Use {0}", skill.name)}
            defaultChecked={selected.includes(skill.id)}
            disabled={disabled}
          />
          <span className="min-w-0">
            <span className="block font-mono text-sm">{skill.name}</span>
            <span className="block text-xs text-muted-foreground">{skill.description}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

/** A model and its effort, sent as the form's `name`; `isOptional` offers none. */
function ModelPicker({
  models,
  value,
  name,
  label,
  description,
  isOptional = false,
}: {
  readonly models: AgentModels;
  readonly value: string | null;
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly isOptional?: boolean;
}) {
  const t = useTranslation();
  const [chosen, setChosen] = useState(() => parseModelReference(value ?? ""));
  if (models.reason !== null) {
    return <ErrorText text={t("T45 can't list the models: {0}", models.reason)} />;
  }
  const efforts = models.models.find((model) => model.slug === chosen.slug)?.efforts ?? [];
  return (
    <>
      <input
        type="hidden"
        name={name}
        value={chosen.effort === null ? chosen.slug : `${chosen.slug}#${chosen.effort}`}
      />
      <Field label={label} description={description}>
        <Select
          required={!isOptional}
          value={chosen.slug === "" ? (isOptional ? NO_MODEL : null) : chosen.slug}
          onValueChange={(picked: string | null) => {
            const slug = picked === NO_MODEL ? null : picked;
            const offered = models.models.find((model) => model.slug === slug)?.efforts ?? [];
            setChosen({
              slug: slug ?? "",
              effort:
                chosen.effort !== null && offered.includes(chosen.effort) ? chosen.effort : null,
            });
          }}
        >
          <SelectTrigger>
            <SelectValue placeholder={t("Choose a model")}>
              {(slug: string) =>
                slug === NO_MODEL
                  ? t("None")
                  : (models.models.find((model) => model.slug === slug)?.name ?? slug)
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {isOptional ? <SelectItem value={NO_MODEL}>{t("None")}</SelectItem> : null}
            {models.models.map((model) => (
              <SelectItem key={model.slug} value={model.slug}>
                {model.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </Field>
      {efforts.length > 0 && (
        <Field label={t("{0} effort", label)}>
          <Select
            value={chosen.effort ?? DEFAULT_EFFORT}
            onValueChange={(effort: string | null) =>
              setChosen({ ...chosen, effort: effort === DEFAULT_EFFORT ? null : effort })
            }
          >
            <SelectTrigger aria-label={t("{0} effort", label)}>
              <SelectValue>
                {(effort: string) => (effort === DEFAULT_EFFORT ? t("Model's default") : effort)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={DEFAULT_EFFORT}>{t("Model's default")}</SelectItem>
              {efforts.map((effort) => (
                <SelectItem key={effort} value={effort}>
                  {effort}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
      )}
    </>
  );
}

/** The effort select's value when the agent leaves the effort to its model. */
const DEFAULT_EFFORT = "default";

/** The model select's value for an optional model left out. */
const NO_MODEL = "none";

const NETWORKS: Record<Agent["permissions"]["network"], string> = {
  provider: "Reaches only its provider",
  open: "Reaches the internet",
};

type AgentEditorEnds = {
  /** What a new agent is called until people name it. */
  readonly newName?: string;
  readonly onSaved: (agent: Agent) => Promise<void> | void;
  readonly onCancel: () => void;
};

function AgentForm({
  agent,
  skills,
  capabilities,
  models,
  newName,
  onSaved,
  onCancel,
}: {
  readonly agent: Agent | null;
  readonly skills: ReadonlyArray<Skill>;
  readonly capabilities: ReadonlyArray<Capability>;
  readonly models: AgentModels;
} & AgentEditorEnds) {
  const t = useTranslation();
  const [files, setFiles] = useState(() => fileRows(agent?.files ?? {}));
  const [isConversational, setIsConversational] = useState(agent?.isConversational ?? false);
  const [hasSummarizer, setHasSummarizer] = useState(agent?.hasSummarizer ?? false);
  const [isContainerless, setIsContainerless] = useState(agent?.isContainerless ?? false);
  const [error, setError] = useState<string | null>(null);
  const [busy, startTransition] = useTransition();
  return (
    <form
      aria-label={agent ? t("Edit {0}", agent.name) : t("New agent")}
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const model = form.get("model") ?? agent?.model;
        if (typeof model !== "string" || model === "") {
          setError(t("Choose a model."));
        } else {
          startTransition(async () => {
            setError(null);
            try {
              const saved = await saveAgent(agent?.id ?? null, {
                name: String(form.get("name")).trim(),
                instructions: String(form.get("instructions")),
                model,
                fallbackModel: String(form.get("fallbackModel") ?? "") || null,
                lastResortModel: String(form.get("lastResortModel") ?? "") || LAST_RESORT_MODEL,
                files: fileRecord(files),
                skills: form.getAll("skills").map(String),
                capabilities: form.getAll("capabilities").map(String),
                permissions: {
                  network: form.get("network") === "open" ? "open" : "provider",
                },
                isConversational: form.has("isConversational"),
                hasSummarizer: form.has("hasSummarizer"),
                isContainerless: form.has("isContainerless"),
              });
              await onSaved(saved);
            } catch (cause) {
              setError(describeFailure(cause));
            }
          });
        }
      }}
    >
      <fieldset disabled={busy} className="contents">
        <Section title={t("Identity")} card>
          <Field label={t("Name")}>
            <Input
              name="name"
              required
              pattern=".*\S.*"
              placeholder={t("e.g. Business analyst")}
              defaultValue={agent?.name ?? newName}
            />
          </Field>
        </Section>
        <Section
          title={t("Instructions")}
          description={t("Written to AGENTS.md in every chat's folder.")}
          card
        >
          <Textarea
            name="instructions"
            aria-label={t("Agent instructions")}
            placeholder={t("What this agent does, how it works, and what it hands back")}
            rows={12}
            defaultValue={agent?.instructions}
          />
        </Section>
        <Section title={t("Execution")} card>
          <ModelPicker
            models={models}
            name="model"
            label={t("Model")}
            value={agent?.model ?? models.models[0]?.slug ?? null}
          />
          <ModelPicker
            models={models}
            name="fallbackModel"
            label={t("Fallback model")}
            description={t("Runs on it when no key of the model's provider works.")}
            value={agent?.fallbackModel ?? null}
            isOptional
          />
          <ModelPicker
            models={models}
            name="lastResortModel"
            label={t("Last resort model")}
            description={t("Runs on it when neither has a key that works.")}
            value={agent?.lastResortModel ?? LAST_RESORT_MODEL}
          />
        </Section>
        <Section
          title={t("Network")}
          description={t("Every chat gets a virtual machine of its own.")}
          card
        >
          <Select name="network" defaultValue={agent?.permissions.network ?? "provider"}>
            <SelectTrigger aria-label={t("Network")}>
              <SelectValue>
                {(value: Agent["permissions"]["network"]) => NETWORKS[value]}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="provider">{NETWORKS.provider}</SelectItem>
              <SelectItem value="open">{NETWORKS.open}</SelectItem>
            </SelectPopup>
          </Select>
        </Section>
        <Section
          title={t("Chat")}
          description={t("Allow whoever can use this agent to start conversations with it.")}
          card
        >
          <label className="flex items-center justify-between gap-3 text-sm">
            {t("Available in Chat")}
            <Switch
              name="isConversational"
              aria-label={t("Available in Chat")}
              checked={isConversational}
              onCheckedChange={setIsConversational}
              disabled={busy}
            />
          </label>
        </Section>
        <Section
          title={t("Summarizer")}
          description={t(
            "A second agent follows each run and tells people in plain words what this agent is doing, so this agent doesn't report its progress itself.",
          )}
          card
        >
          <label className="flex items-center justify-between gap-3 text-sm">
            {t("Summarize runs")}
            <Switch
              name="hasSummarizer"
              aria-label={t("Summarize runs")}
              checked={hasSummarizer}
              onCheckedChange={setHasSummarizer}
              disabled={busy}
            />
          </label>
        </Section>
        <Section
          title={t("Container")}
          description={t(
            "Runs start faster without a container, for agents that only use T45's tools: no files of their own, skills, shell, browser or web. The model reads attached PDFs, images and text files itself.",
          )}
          card
        >
          <label className="flex items-center justify-between gap-3 text-sm">
            {t("Run without a container")}
            <Switch
              name="isContainerless"
              aria-label={t("Run without a container")}
              checked={isContainerless}
              onCheckedChange={setIsContainerless}
              disabled={busy}
            />
          </label>
        </Section>
        <Section
          title={t("Skills")}
          description={t("Written to .opencode/skills/ in every chat's folder.")}
          card
        >
          <SkillPicker skills={skills} selected={agent?.skills ?? []} disabled={busy} />
        </Section>
        <Section
          title={t("Capabilities")}
          description={t("Choose the capabilities this agent can use together.")}
          card
        >
          <CapabilityPicker
            capabilities={capabilities}
            selected={agent?.capabilities ?? []}
            disabled={busy}
          />
        </Section>
        <Section
          title={t("Files")}
          description={t(
            "Copied into every chat's folder. Files sent to the chat go in attachments/.",
          )}
          card
        >
          <FilesEditor files={files} onChange={setFiles} />
        </Section>
        {error && <ErrorText text={error} />}
        <div className="flex gap-2">
          <Button type="submit" size="sm">
            {agent ? t("Save agent") : t("Create agent")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            {t("Cancel")}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}

/**
 * Builds an agent: who it is, its instructions, what runs it and where, its tools, and the skills
 * and files every chat's folder starts with.
 */
export function AgentEditor({
  agentId,
  ...ends
}: { readonly agentId: string | null } & AgentEditorEnds) {
  return <AgentForm {...useAgentForm(agentId)} {...ends} />;
}

/** The editor on a page of its own, which people leave for the list of agents. */
export function AgentEditorPage({ agentId }: { readonly agentId: string | null }) {
  const navigate = useNavigate();
  const leave = () => navigate({ to: "/settings/agents" });
  return <AgentEditor agentId={agentId} onSaved={leave} onCancel={() => void leave()} />;
}
