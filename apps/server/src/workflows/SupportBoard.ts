import { StepDefinition } from "@t45/contracts/models/Workflow";
import * as Schema from "effect/Schema";

/**
 * The board anyone signed in asks for support on and sees. The server makes it on the first
 * request, run by the organization's admins; everyone is a member of its one step.
 */
export const SUPPORT_BOARD = {
  workflowId: "support-board",
  projectId: "support-board",
  stepId: "support-request",
  name: "Support",
  /** The fields of the request's first step: the page it came from and the step seen there. */
  pageField: "page-url",
  stepField: "step-view",
  attachmentsField: "attachments",
  attachmentFileField: "attached-file",
};

export const supportSteps = Schema.decodeSync(Schema.Array(StepDefinition))([
  {
    id: SUPPORT_BOARD.stepId,
    name: "Request",
    summary: "Someone's problem, with the page they asked from.",
    instructions: "",
    fields: [],
    subSteps: [],
    providedInputs: [
      {
        field: {
          id: SUPPORT_BOARD.pageField,
          label: "Page",
          type: "url",
          translations: { de: { label: "Seite" }, it: { label: "Pagina" } },
        },
        isRequired: true,
      },
      {
        field: {
          id: SUPPORT_BOARD.stepField,
          label: "Step as they saw it",
          type: "file",
          translations: {
            de: { label: "Schritt, wie sie ihn sahen" },
            it: { label: "Fase come la vedevano" },
          },
        },
        isRequired: false,
      },
      {
        field: {
          id: SUPPORT_BOARD.attachmentsField,
          label: "Attachments",
          type: "group",
          repeatable: true,
          translations: { de: { label: "Anhänge" }, it: { label: "Allegati" } },
          fields: [
            {
              id: SUPPORT_BOARD.attachmentFileField,
              label: "File",
              type: "file",
              translations: { de: { label: "Datei" }, it: { label: "File" } },
            },
          ],
        },
        isRequired: false,
      },
    ],
  },
]);

/** A request's title: the first line of its problem, cut to fit a board card. */
export const supportRequestTitle = (problem: string) => {
  const line = problem.split("\n", 1)[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};
