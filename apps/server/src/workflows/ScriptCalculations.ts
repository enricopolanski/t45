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
  SCRIPT_PROTOCOL,
  scriptProgramId,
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
import { CALCULATE, INPUTS_CHANGED } from "@t45/contracts/models/WorkflowProgram";
import type { CalculatorOption } from "@t45/contracts/resources/Workflows";
import {
  ExecutionFailed,
  type ScriptFileRequest,
  ScriptOutputs,
  type ScriptRequest,
} from "@t45/contracts/resources/Runner";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AgentRepository } from "../agents/AgentRepository.ts";
import { AttachmentRepository } from "../attachments/AttachmentRepository.ts";
import { AutomationRepository } from "../automations/AutomationRepository.ts";
import { CapabilityRepository } from "../capabilities/CapabilityRepository.ts";
import { CollectionRecordRepository } from "../collections/CollectionRecordRepository.ts";
import { CollectionRepository } from "../collections/CollectionRepository.ts";
import { CollectionService } from "../collections/CollectionService.ts";
import { RunnerService } from "../runner/RunnerService.ts";
import { ProgramRepository } from "../runtime/ProgramRepository.ts";
import { type LeafOutcome, type RaisedEvent, Runtime } from "../runtime/Runtime.ts";
import { TicketRepository } from "./TicketRepository.ts";
import { WorkflowRepository } from "./WorkflowRepository.ts";

const SCRIPT_RESULT_KEY = "$calculation";
const decodeScriptValues = Schema.decodeUnknownSync(ScriptOutputs);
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
  const programs = yield* ProgramRepository;
  const runner = yield* RunnerService;
  const tickets = yield* TicketRepository;
  const runtime = yield* Runtime;
  const workflows = yield* WorkflowRepository;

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
    return { request, revision, sources, binding, interests, automation };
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

  /**
   * What the ticket's top step calculates now, when its last result was calculated from other
   * inputs: a CALCULATE event with the inputs, after publishing the step's script as it is now.
   * The records the inputs read are kept, so a change to one reaches the ticket.
   */
  const refresh = Effect.fnUntraced(function* (
    ticket: Ticket,
    version: WorkflowVersion,
  ): Effect.fn.Return<ReadonlyArray<RaisedEvent>> {
    const active = ticket.status.type === "open" ? currentStep(ticket) : null;
    const destination =
      active === null ? undefined : findStep(version.steps, active.stepDefinitionId)?.step;
    const binding = destination?.calculator;
    if (destination === undefined || binding?.kind !== "script") return [];
    const prepared = yield* readRequest(ticket, destination, version);
    if (hasRecordInputs(binding))
      yield* tickets.resultHistory.setInputs(
        ticket.id,
        prepared?.interests ?? new Map(),
        destination.id,
      );
    if (prepared === null) return [];
    const previous = yield* latest(ticket.id, destination.id);
    if (previous?.snapshot.inputRevision === prepared.revision) return [];
    // A script's protocol is T45's own and the same in every version, so its publish breaks no
    // chart that starts it.
    yield* programs
      .publish({
        id: scriptProgramId(prepared.automation.id),
        kind: "script",
        name: prepared.automation.title,
        protocol: SCRIPT_PROTOCOL,
        implementation: {
          kind: "script",
          entrypoint: prepared.request.entrypoint,
          files: prepared.request.files,
        },
        effect: "idempotent",
      })
      .pipe(Effect.orDie);
    return [
      {
        type: CALCULATE,
        payload: {
          step: destination.id,
          revision: prepared.revision,
          inputs: prepared.request.inputs,
        },
      },
    ];
  });

  /** Keeps a script's output as its step's result while the step still has the inputs it ran on. */
  const apply = Effect.fnUntraced(function* (
    ticketId: string,
    destinationId: string,
    revision: string,
    output: typeof ScriptOutputs.Type,
  ) {
    const fresh = yield* tickets.get(ticketId);
    const active = fresh?.status.type === "open" ? currentStep(fresh) : null;
    if (fresh === null || active?.stepDefinitionId !== destinationId) return;
    const version = yield* workflows.versions.get(fresh.workflowVersionId);
    const destination = version === null ? undefined : findStep(version.steps, destinationId)?.step;
    if (version === null || destination === undefined) return;
    const input = yield* readRequest(fresh, destination, version);
    if (input?.revision !== revision) return;
    const report = input.binding.review ? readScriptedReview(output) : null;
    const result =
      input.binding.review && report?.review === undefined
        ? "The calculation must return its review."
        : buildScriptResult(input.binding, destination.fields, report?.outputs ?? output);
    if (typeof result === "string")
      return yield* Effect.logWarning("Calculation failed", { ticketId, reason: result });
    const snapshot = {
      ...result,
      ...(report?.review === undefined ? {} : { review: report.review }),
      ...(report?.data === undefined ? {} : { data: report.data }),
      inputRevision: revision,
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
    yield* tickets.update(
      putTicketStep(fresh, {
        ...active,
        values: applyScriptResultValues(active.values, readScriptResultValues(snapshot)),
      }),
    );
  });

  /** A step left reads no records any more: their changes no longer reach its ticket. */
  const forget = (ticketId: string, destination: StepDefinition) =>
    destination.calculator?.kind === "script" && hasRecordInputs(destination.calculator)
      ? tickets.resultHistory.setInputs(ticketId, new Map(), destination.id)
      : Effect.void;

  // A calculation's job runs its script on the runner; running it again gives the same output.
  yield* runtime.registerWorker("script", {
    run: (leaf) => {
      const script = leaf.version.implementation;
      if (script.kind !== "script")
        return Effect.succeed<LeafOutcome>({ type: "failed", message: "Not a script." });
      return runner
        .runScript({
          entrypoint: script.entrypoint,
          files: script.files,
          inputs: decodeScriptValues(leaf.input),
        })
        .pipe(
          Effect.map((output): LeafOutcome => ({ type: "done", output })),
          Effect.catchTags({
            ExecutionFailed: ({ reason }) =>
              Effect.succeed<LeafOutcome>({ type: "failed", message: reason }),
            // The sandbox failed rather than the script, or the runner was out of reach or didn't
            // answer in time: it runs again, as a script may.
            SandboxUnavailable: () => Effect.succeed<LeafOutcome>({ type: "lost" }),
            RpcClientError: () => Effect.succeed<LeafOutcome>({ type: "lost" }),
          }),
        );
    },
  });

  // What a calculation reads outside its ticket changed: the ticket checks its inputs again.
  const notify = (affected: ReadonlyArray<{ readonly id: string; readonly projectId: string }>) =>
    Effect.forEach(
      affected,
      ({ id, projectId }) =>
        runtime
          .send({
            executionId: id,
            event: { type: INPUTS_CHANGED, payload: null },
            sender: [{ kind: "project", id: projectId }],
          })
          // A ticket closed meanwhile, or its project archived, calculates nothing.
          .pipe(
            Effect.catchTags({
              ProgramRefused: () => Effect.void,
              EffectRefused: () => Effect.void,
            }),
          ),
      { discard: true },
    );
  const recordChanges = yield* Queue.unbounded<readonly [collectionId: string, key: string]>();
  yield* records.observeChanges((collectionId, key) => {
    Queue.offerUnsafe(recordChanges, [collectionId, key]);
  });
  yield* Queue.takeBetween(recordChanges, 1, 128).pipe(
    Effect.flatMap(tickets.resultHistory.calculationsForRecords),
    Effect.flatMap(notify),
    Effect.forever,
    Effect.forkScoped,
  );
  const scriptChanges = yield* Queue.unbounded<string>();
  yield* agents.observeChanges((agentId) => {
    Queue.offerUnsafe(scriptChanges, agentId);
  });
  yield* Queue.take(scriptChanges).pipe(
    Effect.flatMap(tickets.resultHistory.calculationsForAgent),
    Effect.flatMap(notify),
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
    refresh,
    apply,
    forget,
    readReview,
    readItems,
    readExport,
    exportFile,
    exportView,
  };
});
