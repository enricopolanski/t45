// @effect-diagnostics nodeBuiltinImport:off - Hashes the input and program behind each result.
import * as NodeCrypto from "node:crypto";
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
  buildScriptResult,
  getScriptOutputFields,
  isScriptOutputField,
  readScriptCalculator,
  readScriptedReview,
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
  isActionable,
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
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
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
import { RunnerService } from "../runner/RunnerService.ts";
import { makeWorker } from "../persistence/PendingWork.ts";
import { TicketRepository } from "./TicketRepository.ts";
import { WorkflowRepository } from "./WorkflowRepository.ts";

const SCRIPT_RESULT_KEY = "$calculation";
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
  const capabilities = yield* CapabilityRepository;
  const collectionAccess = yield* CollectionService;
  const collections = yield* CollectionRepository;
  const records = yield* CollectionRecordRepository;
  const runner = yield* RunnerService;
  const sql = yield* SqlClient.SqlClient;
  const tickets = yield* TicketRepository;
  const workflows = yield* WorkflowRepository;
  const worker = yield* makeWorker;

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
    const visits = ticket.steps.filter(
      ({ stepDefinitionId }) => stepDefinitionId === destination.id,
    );
    const visit = visits.at(-1);
    const calculation = visit?.calculation;
    const [workflow, automation, sources] = yield* Effect.all(
      [
        workflows.get(version.workflowId),
        automations.get(AutomationId.make(binding.id)),
        Effect.forEach(
          Object.entries(binding.inputs),
          Effect.fnUntraced(function* ([name, input]) {
            const source = ticket.steps.findLast(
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
    // First visits keep the hash of existing saved results. A new visit must receive its own
    // calculated event even when its inputs equal a previous visit's.
    const revision = NodeCrypto.createHash("sha256")
      .update(visits.length > 1 ? visit!.id : "")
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

  const scheduleTicket = (ticketId: string) =>
    tickets.resultHistory.schedule(ticketId).pipe(Effect.andThen(sql.afterCommit(worker.wake)));

  const schedule = (ticketId: string, steps: ReadonlyArray<StepDefinition>) =>
    steps.some(({ calculator }) => calculator?.kind === "script")
      ? scheduleTicket(ticketId)
      : Effect.void;

  const prepare = Effect.fnUntraced(function* (ticketId: string) {
    const ticket = yield* tickets.lock(ticketId);
    if (!ticket) return;
    const version = yield* workflows.versions.get(ticket.workflowVersionId);
    if (!version) return;
    const active = ticket.status.type === "open" ? currentStep(ticket) : null;
    for (const step of version.steps) {
      if (
        step.id !== active?.stepDefinitionId &&
        step.calculator?.kind === "script" &&
        hasRecordInputs(step.calculator)
      )
        yield* tickets.resultHistory.setInputs(ticketId, new Map(), step.id);
    }
    if (!active || !isActionable(active)) return;
    const destination = version.steps.find(({ id }) => id === active.stepDefinitionId);
    if (destination?.calculator?.kind !== "script") return;
    const input = yield* readRequest(ticket, destination, version);
    if (hasRecordInputs(destination.calculator))
      yield* tickets.resultHistory.setInputs(
        ticketId,
        input?.interests ?? new Map(),
        destination.id,
      );
    if (
      !input ||
      (yield* latest(ticketId, destination.id))?.snapshot.inputRevision === input.revision
    )
      return;
    return { visitId: active.id, destination, input };
  }, tickets.transaction);

  type Receiver = (ticket: Ticket, step: Step) => Effect.Effect<void>;
  /** Scripts run in an isolated sandbox. Recomputing a lost result is safe. Only its original
   * visit may consume it, once, and only while its full input revision still matches. */
  const calculate = Effect.fnUntraced(function* (ticketId: string, receive: Receiver) {
    const prepared = yield* prepare(ticketId);
    if (!prepared) return;
    const { visitId, input, destination } = prepared;
    const output = yield* runner.runScript(input.request);
    const report = input.binding.review ? readScriptedReview(output) : null;
    if (input.binding.review && report?.review === undefined)
      return yield* new ExecutionFailed({ reason: "The calculation must return its review." });
    const result = buildScriptResult(input.binding, destination.fields, report?.outputs ?? output);
    if (typeof result === "string") return yield* new ExecutionFailed({ reason: result });
    yield* tickets.transaction(
      Effect.gen(function* () {
        const fresh = yield* tickets.lock(ticketId);
        if (fresh?.status.type !== "open") return;
        const active = currentStep(fresh);
        if (!active || active.id !== visitId || !isActionable(active)) return;
        const current = yield* readRequest(fresh, destination);
        if (current?.revision !== input.revision) return yield* scheduleTicket(ticketId);
        if ((yield* latest(ticketId, destination.id))?.snapshot.inputRevision === input.revision)
          return;
        const snapshot = {
          ...result,
          ...(report?.review === undefined ? {} : { review: report.review }),
          ...(report?.data === undefined ? {} : { data: report.data }),
          inputRevision: input.revision,
          sources: input.sources.map(({ name, label, historyValue: value }) => ({
            id: name,
            title: label,
            values:
              typeof value === "number"
                ? [{ id: name, type: "number" as const, value }]
                : [{ id: name, type: "text" as const, value: encodeJson(value) }],
          })),
        };
        yield* tickets.resultHistory.append(fresh.id, destination.id, [
          { key: SCRIPT_RESULT_KEY, snapshot },
        ]);
        yield* receive(fresh, {
          ...active,
          values: applyScriptResultValues(active.values, readScriptResultValues(snapshot)),
        });
      }),
    );
  });

  // Record edits queue affected tickets in the edit's transaction.
  yield* records.observeChanges(worker.notify);
  const onResult = (receive: Receiver) =>
    worker.start(
      tickets.resultHistory.pending.pipe(
        Effect.flatMap((pending) =>
          Effect.forEach(
            pending,
            ({ id, revision }) =>
              calculate(id, receive).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Calculation failed", { ticketId: id, error }),
                ),
                Effect.andThen(tickets.resultHistory.acknowledge(id, revision)),
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.logError("A calculation is still pending", { ticketId: id, cause }),
                ),
              ),
            { concurrency: "unbounded", discard: true },
          ),
        ),
      ),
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
    if (current === null && ticket.status.type === "open" && isActionable(step))
      yield* scheduleTicket(ticket.id);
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
      const held = ticket.steps.findLast(
        ({ stepDefinitionId }) => stepDefinitionId === input.stepId,
      );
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
    const source = ticket.steps.findLast(
      ({ stepDefinitionId }) => stepDefinitionId === input.stepId,
    );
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
    onResult,
  };
});
