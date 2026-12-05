import { Field } from "@t45/contracts/models/Field";
import { StepFlow } from "@t45/contracts/models/StepFlow";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { DraftStep } from "../workflowLogic";

export type FlowDraft = typeof StepFlow.Encoded;

export const decodeFlow = Schema.decodeUnknownOption(StepFlow);
const decodeField = Schema.decodeUnknownOption(Field);

/** What keeps a drawn flow from being saved, by the node it's on. */
export type FlowDraftIssue =
  | { readonly _tag: "emptyTitle"; readonly nodeId: string }
  | { readonly _tag: "longText"; readonly nodeId: string }
  | { readonly _tag: "incompleteOutputs"; readonly nodeId: string }
  | { readonly _tag: "invalidLabel"; readonly nodeId: string }
  | { readonly _tag: "invalid" };

const isTooLong = (text: string) => text.trim().length > 200;

/** Why the flow can't be saved as drawn; none when it can. */
export const getFlowDraftIssues = (draft: FlowDraft): ReadonlyArray<FlowDraftIssue> => {
  if (Option.isSome(decodeFlow(draft))) return [];
  const issues = [
    ...draft.nodes.flatMap((node): ReadonlyArray<FlowDraftIssue> => {
      const text = node._tag === "decision" ? node.question : node.title;
      if (text.trim() === "") return [{ _tag: "emptyTitle", nodeId: node.id }];
      if (isTooLong(text)) return [{ _tag: "longText", nodeId: node.id }];
      if (
        node._tag === "box" &&
        (node.outputs ?? []).some((output) => Option.isNone(decodeField(output)))
      )
        return [{ _tag: "incompleteOutputs", nodeId: node.id }];
      return [];
    }),
    ...draft.edges.flatMap(({ from, label }): ReadonlyArray<FlowDraftIssue> =>
      label !== undefined && (label.trim() === "" || isTooLong(label))
        ? [{ _tag: "invalidLabel", nodeId: from }]
        : [],
    ),
  ];
  return issues.length > 0 ? issues : [{ _tag: "invalid" }];
};

/** Whether a step, or one of its sub-steps, has a flow that can't be saved as drawn. */
export const hasUnsavableFlow = (steps: ReadonlyArray<DraftStep>): boolean =>
  steps.some(
    (step) =>
      (step.flow !== undefined && Option.isNone(decodeFlow(step.flow))) ||
      hasUnsavableFlow(step.subSteps),
  );
