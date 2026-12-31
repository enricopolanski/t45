// @effect-diagnostics nodeBuiltinImport:off - Hashes the input and program behind each result.
import * as NodeCrypto from "node:crypto";

import { Calculated, calculation, Idle, NotCalculated, readAnswer } from "@t45/charts/calculation";
import { Scripts } from "@t45/charts/capabilities/Scripts";
import type { RunScript } from "@t45/charts/programs/run-script";
import { ATTACHMENT_MAX_FILE_BYTES } from "@t45/contracts/models/Attachment";
import { canUse } from "@t45/contracts/models/Agent";
import { type Automation, AutomationId } from "@t45/contracts/models/Automation";
import {
  itemStatus,
  withItemEdits,
  withoutReadOnlyEdits,
} from "@t45/contracts/models/CalculationItems";
import { recordKeys } from "@t45/contracts/models/Field";
import {
  applyScriptResultValues,
  getScriptOutputFields,
  isScriptOutputField,
  readScriptCalculator,
  readScriptExport,
  readScriptResultValues,
  type StepCalculator,
  withCandidateNotes,
  withoutRemovedCandidates,
} from "@t45/contracts/models/StepCalculator";
import {
  currentStep,
  findStep,
  getComparisonSources,
  openProposals,
  ownFields,
  getProposalSourceKeys,
  stepInputFields,
  withOpenCandidates,
  isSameInput,
  putTicketStep,
  stepNodes,
  type StepDefinition,
  type Step,
  type Ticket,
  type Workflow,
  type WorkflowVersion,
} from "@t45/contracts/models/Workflow";
import type { CalculatorOption } from "@t45/contracts/resources/Workflows";
import {
  ExecutionFailed,
  type ScriptFileRequest,
  type ScriptRequest,
} from "@t45/contracts/resources/Runner";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { CollectionRepository } from "../collections/CollectionRepository.ts";
import { CollectionService } from "../collections/CollectionService.ts";
import { BuildVersion } from "../engine/BuildVersion.ts";
import { Engine } from "../engine/Engine.ts";
import { RunnerService } from "../runner/RunnerService.ts";
import { TicketRepository } from "./TicketRepository.ts";
import { WorkflowRepository } from "./WorkflowRepository.ts";

export const SCRIPT_RESULT_KEY = "$calculation";
/** What the script answered. */
type Answer = { readonly output: Parameters<typeof readAnswer>[1] };
const INPUTS_CHANGED = "The inputs changed.";
const isIdle = Schema.is(Idle);
const isCalculated = Schema.is(Calculated);
const isNotCalculated = Schema.is(NotCalculated);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

type CalculatorInput = StepCalculator["inputs"][string];

const getInputField = (steps: ReadonlyArray<StepDefinition>, input: CalculatorInput) => {
  const source = findStep(steps, input.stepId)?.step;
  return source && ownFields(source).find(({ id }) => id === input.fieldId);
};

const hasRecordInputs = (binding: StepCalculator) =>
  Object.values(binding.inputs).some(({ records }) => records !== undefined);

export const makeScriptCalculations = Effect.gen(function* () {
  const agents = yield* AgentRepository;
  const files = yield* AttachmentRepository;
  const automations = yield* AutomationRepository;
  const build = yield* BuildVersion;
  const capabilities = yield* CapabilityRepository;
  const collectionAccess = yield* CollectionService;
  const collections = yield* CollectionRepository;
  const engine = yield* Engine;
  const records = yield* CollectionRecordRepository;
  const runner = yield* RunnerService;
  const sql = yield* SqlClient.SqlClient;
  const tickets = yield* TicketRepository;
  const workflows = yield* WorkflowRepository;
  const scope = yield* Effect.scope;

  const getProgramAgent = Effect.fnUntraced(function* (automation: Automation, workflow: Workflow) {
    const agent = yield* agents.get(automation.agentId);
    return agent?.status === "active" && canUse(agent, workflow.creatorUserId) ? agent : null;
  });

  const getProgram = Effect.fnUntraced(function* (automation: Automation, workflow: Workflow) {
    const agent = yield* getProgramAgent(automation, workflow);
    if (agent === null) return null;
    const calculator = readScriptCalculator(agent.files);
    return calculator === null ? null : { calculator, agent };
  });

  const getExportProgram = Effect.fnUntraced(function* (
    workflow: Workflow,
    binding: StepCalculator,
  ) {
    const id = binding.exportAutomationId ?? (binding.kind === "script" ? binding.id : undefined);
    if (id === undefined) return null;
    const automation = yield* automations.get(AutomationId.make(id));
    const agent = automation === null ? null : yield* getProgramAgent(automation, workflow);
    if (agent === null) return null;
    const config = readScriptExport(agent.files);
    return config !== null &&
      (config.capabilities ?? []).every((capability) => agent.capabilities.includes(capability))
      ? { config, agent }
      : null;
  });

  const canAttachExport = (workflow: Workflow, binding: StepCalculator, actorId: string) =>
    getExportProgram(workflow, binding).pipe(
      Effect.map((program) => program !== null && canUse(program.agent, actorId)),
    );

  const options = (
    workflow: Workflow,
    actorId: string,
  ): Effect.Effect<ReadonlyArray<CalculatorOption>> =>
    automations.list.pipe(
      Effect.flatMap((list) =>
        Effect.forEach(list, (automation) =>
          getProgram(automation, workflow).pipe(
            Effect.map((program) =>
              program === null || !canUse(program.agent, actorId)
                ? []
                : [
                    {
                      id: automation.id,
                      title: automation.title,
                      inputs: program.calculator.inputs,
                      outputs: program.calculator.outputs,
                      ...(program.calculator.review === true ? { review: true as const } : {}),
                      ...(program.calculator.export === undefined
                        ? {}
                        : { hasExport: true as const }),
                    },
                  ],
            ),
          ),
        ),
      ),
      Effect.map((list) => list.flat()),
    );

  const canReadRecordInputs = Effect.fnUntraced(function* (
    actorId: string,
    steps: ReadonlyArray<StepDefinition>,
    binding: StepCalculator,
  ) {
    const required: Array<{
      readonly collectionId: string;
      readonly fields: ReadonlyArray<string>;
    }> = [];
    for (const input of Object.values(binding.inputs)) {
      if (input.records === undefined) continue;
      const field = getInputField(steps, input);
      if (field?.type !== "records" || (input.records.includeProposals && !field.isReviewed))
        return false;
      required.push({ collectionId: field.collectionId, fields: input.records.fields });
    }
    if (required.length === 0) return true;
    const readable = yield* collectionAccess.readReadable(
      actorId,
      required.map(({ collectionId }) => collectionId),
    );
    return required.every(({ collectionId, fields }) => {
      const collection = readable.get(collectionId) ?? null;
      return (
        collection !== null &&
        fields.every((id) => collection.fields.some((field) => field.id === id))
      );
    });
  });

  const validate = Effect.fnUntraced(function* (
    steps: ReadonlyArray<StepDefinition>,
    workflow: Workflow,
  ) {
    for (const { step, parentId } of stepNodes(steps)) {
      const binding = step.calculator;
      if (binding === undefined) continue;
      if (
        binding.exportTemplateId !== undefined &&
        (yield* getExportProgram(workflow, binding)) === null
      )
        return false;
      if (binding.kind !== "script") continue;
      if (parentId !== null) return false;
      const automation = yield* automations.get(AutomationId.make(binding.id));
      const program = automation === null ? null : yield* getProgram(automation, workflow);
      if (program === null) return false;
      const { inputs, outputs } = program.calculator;
      if (
        program.calculator.review !== binding.review ||
        (binding.review && Object.hasOwn(binding.inputs, "$review")) ||
        (binding.items !== undefined &&
          (!binding.review ||
            !binding.items.fields.every((id) =>
              binding.inputs[binding.items!.input]?.records?.fields.includes(id),
            ) ||
            !(binding.items.readOnly ?? []).every((id) => binding.items!.fields.includes(id)))) ||
        !(yield* canReadRecordInputs(workflow.creatorUserId, steps, binding)) ||
        Object.keys(binding.inputs).length !== inputs.length ||
        !inputs.every(
          (name) =>
            Object.hasOwn(binding.inputs, name) &&
            step.inputs.some(isSameInput(binding.inputs[name]!)),
        ) ||
        Object.keys(binding.outputs).length !== outputs.length ||
        new Set(Object.values(binding.outputs)).size !== outputs.length ||
        !outputs.every((name) =>
          step.fields.some(
            (field) => field.id === binding.outputs[name] && isScriptOutputField(field),
          ),
        )
      )
        return false;
    }
    return true;
  });

  const readRecordInput = Effect.fnUntraced(function* (
    collectionId: string,
    fieldId: string,
    source: Step | undefined,
    selection: NonNullable<CalculatorInput["records"]>,
    interests: Map<string, Set<string>>,
  ) {
    const linked = recordKeys(source?.values[fieldId]);
    const pending = new Map(
      (selection.includeProposals ? (source?.proposals ?? []) : []).flatMap((proposal) =>
        proposal.fieldKey === fieldId && !proposal.isDiscarded && typeof proposal.value === "string"
          ? [[proposal.value, proposal] as const]
          : [],
      ),
    );
    const associations = source?.recordAssociations?.[fieldId] ?? {};
    const keys = [...new Set([...linked, ...pending.keys()])];
    const linkedKeys = new Set(linked);
    interests.set(collectionId, new Set([...(interests.get(collectionId) ?? []), ...keys]));
    const byKey = new Map(
      (yield* records.listByKeys(collectionId, keys)).map((record) => [record.key, record]),
    );
    const fields = new Set(selection.fields);
    const filters = source?.proposalFilters?.filter(({ fieldKey }) => fieldKey === fieldId) ?? [];
    return keys.flatMap((key) => {
      const record = byKey.get(key);
      if (record === undefined) return [];
      const proposal = linkedKeys.has(key) ? undefined : pending.get(key);
      return [
        {
          key,
          values: Object.fromEntries(
            Object.entries(record.values).filter(([path]) => fields.has(path.split(".", 1)[0]!)),
          ),
          status: proposal === undefined ? "linked" : "proposed",
          sourceRecordKeys:
            proposal === undefined
              ? Object.hasOwn(associations, key)
                ? associations[key]!
                : []
              : getProposalSourceKeys(proposal),
          ...(proposal === undefined
            ? {}
            : {
                proposalId: proposal.id,
                ...(proposal.score === undefined ? {} : { score: proposal.score }),
                proposalFilters: filters.flatMap(({ driftSummary, items }) => {
                  const item = items.find(({ proposalId }) => proposalId === proposal.id);
                  return item === undefined ? [] : [{ summary: driftSummary, reason: item.reason }];
                }),
              }),
        },
      ];
    });
  });

  const readRequest = Effect.fnUntraced(function* (
    ticket: Ticket,
    destination: StepDefinition,
    loadedVersion?: WorkflowVersion,
  ) {
    const binding = destination.calculator;
    if (binding?.kind !== "script") return null;
    const version = loadedVersion ?? (yield* workflows.versions.get(ticket.workflowVersionId));
    if (version === null) return null;
    const interests = new Map<string, Set<string>>();
    const calculation = ticket.steps.findLast(
      ({ stepDefinitionId }) => stepDefinitionId === destination.id,
    )?.calculation;
    const [workflow, automation, sources] = yield* Effect.all(
      [
        workflows.get(version.workflowId),
        automations.get(AutomationId.make(binding.id)),
        Effect.forEach(
          Object.entries(binding.inputs),
          Effect.fnUntraced(function* ([name, input]) {
            const source = ticket.steps.find(
              ({ stepDefinitionId }) => stepDefinitionId === input.stepId,
            );
            const field = getInputField(version.steps, input);
            if (field?.type === "records" && input.records !== undefined) {
              const [read, itemCollection] = yield* Effect.all(
                [
                  readRecordInput(field.collectionId, field.id, source, input.records, interests),
                  binding.items?.input === name
                    ? collections.get(field.collectionId)
                    : Effect.succeed(null),
                ],
                { concurrency: "unbounded" },
              );
              // People's entries on the step stand in for the record's values; excluded records drop out.
              const itemFields = itemCollection?.fields ?? [];
              const rows =
                binding.items?.input === name
                  ? read.flatMap((row) =>
                      calculation?.excludedItems?.[row.key] === undefined
                        ? [
                            {
                              ...row,
                              values: withItemEdits(
                                itemFields,
                                row.values,
                                withoutReadOnlyEdits(binding.items!, calculation?.items?.[row.key]),
                              ),
                            },
                          ]
                        : [],
                    )
                  : withCandidateNotes(
                      withoutRemovedCandidates(read, calculation?.removedCandidates),
                      calculation?.candidateNotes,
                    );
              return {
                name,
                label: field.label,
                value: rows,
                historyValue: rows.map(({ key, status }) => ({ key, status })),
              };
            }
            const value = source?.values[input.fieldId] ?? null;
            return { name, label: field?.label ?? name, value, historyValue: value };
          }),
          { concurrency: "unbounded" },
        ),
      ],
      { concurrency: "unbounded" },
    );
    if (workflow === null || automation === null) return null;
    const [program, canRead] = yield* Effect.all(
      [
        getProgram(automation, workflow),
        canReadRecordInputs(workflow.creatorUserId, version.steps, binding),
      ],
      { concurrency: "unbounded" },
    );
    if (program === null || !canRead) return null;
    const { entrypoint, inputs, outputs, review } = program.calculator;
    if (
      review !== binding.review ||
      inputs.length !== Object.keys(binding.inputs).length ||
      !inputs.every((name) => Object.hasOwn(binding.inputs, name)) ||
      outputs.length !== Object.keys(binding.outputs).length ||
      !outputs.every((name) => Object.hasOwn(binding.outputs, name))
    )
      return null;
    const request: ScriptRequest = {
      entrypoint,
      files: program.agent.files,
      inputs: {
        ...Object.fromEntries(sources.map(({ name, value }) => [name, value])),
        ...(review
          ? {
              $review: {
                edits: { rows: calculation?.rows ?? {} },
                labels: binding.labels ?? {},
              },
            }
          : {}),
      },
    };
    const groupFields = getScriptOutputFields(binding, destination.fields).flatMap((field) =>
      field.type === "group"
        ? [{ id: field.id, columns: field.fields.map(({ id, type }) => ({ id, type })) }]
        : [],
    );
    const revision = NodeCrypto.createHash("sha256")
      .update(
        encodeJson(
          groupFields.length === 0
            ? [request, binding.outputs]
            : [request, binding.outputs, groupFields],
        ),
      )
      .digest("base64url");
    return { request, revision, sources, binding, interests };
  });

  const latest = (ticketId: string, destinationId: string) =>
    tickets.resultHistory
      .list(ticketId, destinationId, SCRIPT_RESULT_KEY, 1)
      .pipe(Effect.map(([entry]) => entry));

  const read = Effect.fnUntraced(function* (
    ticket: Ticket,
    destination: StepDefinition,
    loadedVersion?: WorkflowVersion,
  ) {
    const [request, result] = yield* Effect.all(
      [readRequest(ticket, destination, loadedVersion), latest(ticket.id, destination.id)],
      { concurrency: "unbounded" },
    );
    if (request === null) return null;
    return result?.snapshot.inputRevision === request.revision ? result : null;
  });
  const readValues = (ticket: Ticket, destination: StepDefinition) =>
    read(ticket, destination).pipe(
      Effect.map((result) => (result === null ? null : readScriptResultValues(result.snapshot))),
    );

  const readExport = Effect.fnUntraced(function* (
    ticket: Ticket,
    destination: StepDefinition,
    step: Step,
  ) {
    const binding = destination.calculator;
    const templateId = binding?.exportTemplateId;
    if (binding === undefined || templateId === undefined) return null;
    const version = yield* workflows.versions.get(ticket.workflowVersionId);
    const workflow = version === null ? null : yield* workflows.get(version.workflowId);
    if (workflow === null) return null;
    const program = yield* getExportProgram(workflow, binding);
    if (program === null) return null;
    const input = yield* readRequest(ticket, destination);
    const result = input === null ? undefined : yield* latest(ticket.id, destination.id);
    if (input === null || result?.snapshot.inputRevision !== input.revision) return null;
    const template = yield* files.getForWorkflow(templateId, workflow.id);
    if (template === null) return null;
    const { config, agent } = program;
    const bundles = [];
    for (const id of config.capabilities ?? []) {
      const capability = yield* capabilities.get(id);
      if (capability?.files === undefined) return null;
      bundles.push(capability.files);
    }
    const request: Omit<ScriptFileRequest, "template"> = {
      entrypoint: config.entrypoint,
      files: agent.files,
      capabilityFiles: bundles,
      inputs: {
        title: ticket.title,
        inputs: input.request.inputs,
        results: readScriptResultValues(result.snapshot),
        ...(result.snapshot.data === undefined ? {} : { data: result.snapshot.data }),
        fields: step.values,
      },
    };
    const revision = NodeCrypto.createHash("sha256")
      .update(encodeJson([request, templateId]))
      .digest("base64url");
    return { config, templateId, request, revision };
  });

  const exportFile = Effect.fnUntraced(function* (
    input: NonNullable<Effect.Success<ReturnType<typeof readExport>>>,
  ) {
    const file = yield* files.read(input.templateId);
    if (file === null || file.sizeBytes === 0 || file.sizeBytes > ATTACHMENT_MAX_FILE_BYTES)
      return yield* new ExecutionFailed({ reason: "The export template is unavailable." });
    const template = yield* Stream.mkUint8Array(file.stream);
    return yield* runner.runScriptForFile({ ...input.request, template });
  });

  const exportView = Effect.fnUntraced(function* (workflow: Workflow, destination: StepDefinition) {
    const binding = destination.calculator;
    if (binding?.exportTemplateId === undefined) return undefined;
    const config = (yield* getExportProgram(workflow, binding))?.config;
    return config === undefined
      ? undefined
      : config.label === undefined
        ? {}
        : { label: config.label };
  });

  /** What the calculation of the ticket's current step works on, if it has one. */
  const readCurrent = Effect.fnUntraced(function* (ticket: Ticket) {
    const step = ticket.status.type === "open" ? currentStep(ticket) : null;
    if (step === null) return null;
    const version = yield* workflows.versions.get(ticket.workflowVersionId);
    const destination = version?.steps.find(({ id }) => id === step.stepDefinitionId);
    if (version === null || destination === undefined) return null;
    const input = yield* readRequest(ticket, destination, version);
    return input === null ? null : { ...input, step, destination };
  });

  /**
   * The calculation of a step. A deploy stops every calculation for good, so each build has its own,
   * and another one each time that a release goes back to it.
   */
  const findActor = Effect.fnUntraced(function* (stepId: string) {
    for (let deploy = 1; ; deploy++) {
      const actor = `calculation:${stepId}:${build}:${deploy}`;
      if ((yield* calculations.saved(actor))?.stop?._tag !== "Cancelled") return actor;
    }
  });
  const stepIdOf = (actor: string) => actor.split(":")[1]!;
  const readTicketOf = (actor: string) =>
    Effect.map(tickets.getByStepId(stepIdOf(actor)), (ticket) => ticket!);
  /** What the calculation works on, if that is still the revision it was told. */
  const readUnchanged = Effect.fnUntraced(function* (
    ticket: Ticket,
    actor: string,
    revision: string,
  ) {
    const current = yield* readCurrent(ticket);
    return current !== null && current.step.id === stepIdOf(actor) && current.revision === revision
      ? current
      : null;
  });

  const calculations = yield* engine.register({
    chart: calculation,
    // Read again, because a calculation is saved without its script and inputs.
    settingsOf: Effect.fnUntraced(function* ({ actor, input }) {
      const { revision } = input as typeof RunScript.definition.input.Type;
      const current = yield* readUnchanged(yield* readTicketOf(actor), actor, revision);
      if (current === null) return yield* Effect.fail(INPUTS_CHANGED);
      return new Map([[Scripts.key, { _tag: "Scripts", request: current.request }]]);
    }),
    save: ({ actor, tag, after, payload }) => {
      if (tag === "CALCULATED" && isCalculated(after))
        return saveResult(actor, after, payload as Answer);
      if (!isNotCalculated(after)) return Effect.void;
      const { reason } = after;
      return Effect.flatMap(readTicketOf(actor), ({ id: ticketId }) =>
        reason === INPUTS_CHANGED
          ? scheduleTicket(ticketId)
          : Effect.logWarning("Calculation failed", { ticketId, stepId: stepIdOf(actor), reason }),
      );
    },
  });

  const saveResult = Effect.fnUntraced(function* (
    actor: string,
    { expected, revision }: Calculated,
    { output }: Answer,
  ) {
    // The whole ticket is written back, so a change to it in between would be undone.
    yield* tickets.lockByStepId(stepIdOf(actor));
    const ticket = yield* readTicketOf(actor);
    const current = yield* readUnchanged(ticket, actor, revision);
    const result = readAnswer(expected, output);
    if (current === null || typeof result === "string") return yield* scheduleTicket(ticket.id);
    const { step, destination, sources } = current;
    const snapshot = {
      ...result,
      inputRevision: revision,
      sources: sources.map(({ name, label, historyValue: value }) => ({
        id: name,
        title: label,
        values:
          typeof value === "number"
            ? [{ id: name, type: "number" as const, value }]
            : [{ id: name, type: "text" as const, value: encodeJson(value) }],
      })),
    };
    yield* tickets.resultHistory.append(ticket.id, destination.id, [
      { key: SCRIPT_RESULT_KEY, snapshot },
    ]);
    yield* tickets.update(
      putTicketStep(ticket, {
        ...step,
        values: applyScriptResultValues(step.values, readScriptResultValues(snapshot)),
      }),
    );
  });

  const tell = Effect.fnUntraced(function* (actor: string, tag: string, payload?: unknown) {
    const reply = yield* calculations.send(actor, tag, payload);
    if (reply._tag === "Refused")
      yield* Effect.logWarning("A calculation refused a message", {
        actor,
        tag,
        reason: reply.reason,
      });
  });

  /** Tells the calculations of a ticket's steps what they work on now. */
  const refresh = Effect.fnUntraced(function* (ticketId: string) {
    // Of two changes, the older must not be told last.
    yield* tickets.resultHistory.lock(ticketId);
    const ticket = yield* tickets.get(ticketId);
    if (ticket === null) return;
    const version = yield* workflows.versions.get(ticket.workflowVersionId);
    if (version === null) return;
    const current = yield* readCurrent(ticket);
    for (const destination of version.steps) {
      const { calculator, fields } = destination;
      if (calculator?.kind !== "script") continue;
      const own = current?.destination.id === destination.id ? current : null;
      if (hasRecordInputs(calculator))
        yield* tickets.resultHistory.setInputs(
          ticketId,
          own?.interests ?? new Map(),
          destination.id,
        );
      for (const { id, stepDefinitionId } of ticket.steps) {
        if (stepDefinitionId !== destination.id || id === own?.step.id) continue;
        const actor = yield* findActor(id);
        const state = yield* calculations.state(actor);
        if (state !== undefined && !isIdle(state)) yield* tell(actor, "LEAVE_STEP");
      }
      if (own === null) continue;
      const actor = yield* findActor(own.step.id);
      const calculated = (yield* latest(ticketId, destination.id))?.snapshot.inputRevision ?? null;
      yield* calculations.start(actor, { expected: { calculator, fields }, calculated });
      const state = yield* calculations.state(actor);
      // It answered while the inputs were others, so that answer wasn't saved.
      if (isCalculated(state) && state.revision === own.revision && calculated !== own.revision)
        yield* tell(actor, "LEAVE_STEP");
      yield* tell(actor, "INPUTS_CHANGED", { revision: own.revision });
    }
  }, tickets.transaction);

  /** Nobody asks again for a calculation that wasn't told, and the database can be away. */
  const refreshSafely = <A, E>(refreshing: Effect.Effect<A, E>) =>
    refreshing.pipe(
      Effect.sandbox,
      Effect.retry({ schedule: Schedule.exponential("100 millis"), times: 6 }),
      Effect.ignore({ log: "Error", message: "Telling calculations their inputs failed." }),
    );
  /** The tickets being refreshed, and whether another change came since: then once more. */
  const refreshing = new Map<string, boolean>();
  /** Any number of requests at once take one database connection per ticket. */
  const refreshOnce = Effect.fnUntraced(function* (ticketId: string) {
    const isRefreshing = refreshing.has(ticketId);
    refreshing.set(ticketId, isRefreshing);
    if (isRefreshing) return;
    do {
      refreshing.set(ticketId, false);
      yield* refreshSafely(refresh(ticketId));
    } while (refreshing.get(ticketId) === true);
    refreshing.delete(ticketId);
  });
  const scheduleTicket = (ticketId: string): Effect.Effect<void> =>
    sql.afterCommit(refreshOnce(ticketId).pipe(Effect.forkIn(scope), Effect.asVoid));
  const schedule = (ticketId: string, steps: ReadonlyArray<StepDefinition>) =>
    steps.some(({ calculator }) => calculator?.kind === "script")
      ? scheduleTicket(ticketId)
      : Effect.void;

  const changes = yield* Queue.unbounded<readonly [collectionId: string, key: string]>();
  yield* records.observeChanges((collectionId, key) => {
    Queue.offerUnsafe(changes, [collectionId, key]);
  });
  yield* Queue.takeBetween(changes, 1, 128).pipe(
    Effect.flatMap((records) =>
      tickets.resultHistory
        .calculationsForRecords(records)
        .pipe(
          Effect.flatMap(
            Effect.forEach(({ id }) => refreshOnce(id), { concurrency: 4, discard: true }),
          ),
          refreshSafely,
        ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const readReview = Effect.fnUntraced(function* (
    ticket: Ticket,
    destination: StepDefinition,
    step: Step,
    loadedVersion?: WorkflowVersion,
  ) {
    const [request, result] = yield* Effect.all(
      [
        readRequest(ticket, destination, loadedVersion),
        tickets.resultHistory.latestReview(ticket.id, destination.id, SCRIPT_RESULT_KEY),
      ],
      { concurrency: "unbounded" },
    );
    const current = request !== null && result?.inputRevision === request.revision ? result : null;
    if (current === null) yield* scheduleTicket(ticket.id);
    const review = result?.review;
    const revision = result?.inputRevision;
    return review === undefined || revision === undefined
      ? null
      : {
          ...review,
          revision,
          isPending: current === null,
          isApproved:
            current !== null &&
            review.canApprove &&
            step.calculation?.approvedRevision === revision,
        };
  });

  /**
   * The candidates earlier steps pass on unreviewed to the calculation of `destination`, with the
   * comparison their proposers made against this step's own inputs.
   */
  const readCandidateInputs = (
    ticket: Ticket,
    steps: ReadonlyArray<StepDefinition>,
    destination: StepDefinition,
    step: Step,
  ) => {
    const ownInputs = stepInputFields(steps, ticket, destination);
    const removed = step.calculation?.removedCandidates ?? {};
    const notes = step.calculation?.candidateNotes ?? {};
    return Object.values(destination.calculator?.inputs ?? {}).flatMap((input) => {
      const found = findStep(steps, input.stepId)?.step;
      const field = getInputField(steps, input);
      const held = ticket.steps.find(({ stepDefinitionId }) => stepDefinitionId === input.stepId);
      if (
        !input.records?.includeProposals ||
        found === undefined ||
        field?.type !== "records" ||
        held === undefined
      )
        return [];
      const source = withOpenCandidates(steps, held);
      const associations = source.recordAssociations?.[field.id] ?? {};
      const proposals = new Map(
        openProposals(held.proposals).flatMap((proposal) =>
          proposal.fieldKey === field.id && typeof proposal.value === "string"
            ? [[proposal.value, proposal] as const]
            : [],
        ),
      );
      const sourceInputs = stepInputFields(steps, ticket, found);
      const criteria =
        field.comparisonCriteria === undefined
          ? undefined
          : getComparisonSources(field.comparisonCriteria, sourceInputs);
      const compared = criteria && sourceInputs[criteria.recordsIndex];
      const recordsIndex = compared
        ? ownInputs.findIndex(
            (own) => own.source.id === compared.source.id && own.field.id === compared.field.id,
          )
        : -1;
      return [
        {
          fieldKey: field.id,
          sourceStepId: input.stepId,
          candidates: recordKeys(source.values[field.id]).map((recordKey) => {
            const proposal = proposals.get(recordKey);
            return {
              recordKey,
              sourceRecordKeys: associations[recordKey] ?? [],
              removedFrom: removed[recordKey] ?? [],
              notes: notes[recordKey] ?? {},
              ...(proposal === undefined
                ? {}
                : {
                    proposal: {
                      whyYes: proposal.whyYes,
                      whyNo: proposal.whyNo,
                      ...(proposal.score === undefined ? {} : { score: proposal.score }),
                      ...(proposal.comparison === undefined
                        ? {}
                        : { comparison: proposal.comparison }),
                    },
                  }),
            };
          }),
          ...(criteria === undefined || recordsIndex < 0
            ? {}
            : { comparisonSources: { ...criteria, recordsIndex } }),
        },
      ];
    });
  };

  /** The records people complete on the step, with their fields' definitions and edits. */
  const readItems = Effect.fnUntraced(function* (
    ticket: Ticket,
    destination: StepDefinition,
    step: Step,
    loadedVersion?: WorkflowVersion,
  ) {
    const binding = destination.calculator;
    const config = binding?.items;
    const input = config === undefined ? undefined : binding?.inputs[config.input];
    if (config === undefined || input?.records === undefined) return null;
    const version = loadedVersion ?? (yield* workflows.versions.get(ticket.workflowVersionId));
    const field = version === null ? undefined : getInputField(version.steps, input);
    if (version === null || field?.type !== "records") return null;
    const source = ticket.steps.find(({ stepDefinitionId }) => stepDefinitionId === input.stepId);
    const [collection, linked] = yield* Effect.all(
      [
        collections.get(field.collectionId),
        records.listByKeys(field.collectionId, recordKeys(source?.values[input.fieldId])),
      ],
      { concurrency: "unbounded" },
    );
    if (collection === null) return null;
    const definitions = config.fields.flatMap((id) =>
      collection.fields.filter((definition) => definition.id === id),
    );
    const edits = Object.fromEntries(
      Object.entries(step.calculation?.items ?? {}).map(([key, entered]) => [
        key,
        withoutReadOnlyEdits(config, entered) ?? {},
      ]),
    );
    const excludedItems = step.calculation?.excludedItems ?? {};
    const candidateInputs = readCandidateInputs(ticket, version.steps, destination, step);
    return {
      view: {
        ...config,
        fieldId: input.fieldId,
        definitions,
        edits,
        excludedItems,
        candidateInputs,
      },
      keys: linked.map(({ key }) => key),
      isComplete: linked.every(
        (record) =>
          itemStatus(
            config,
            definitions,
            withItemEdits(definitions, record.values, edits[record.key]),
            Object.hasOwn(excludedItems, record.key),
          ).status !== "missing",
      ),
    };
  });

  return {
    options,
    validate,
    canReadRecordInputs,
    canAttachExport,
    read,
    /** The latest result, even one older than the current inputs. */
    readLatest: (ticket: Ticket, destination: StepDefinition) => latest(ticket.id, destination.id),
    readValues,
    readReview,
    readItems,
    readExport,
    exportFile,
    exportView,
    schedule,
  };
});
