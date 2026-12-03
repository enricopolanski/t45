# Ticket creation inputs

## User story

As the person starting an item in Alfa product, I add the supplier PDFs in the New item dialog. A text there tells me which documents the analysis needs and why. Step 1 then starts from its sources, and I can still add more PDFs while it is open.

## Requirements

1. A step input either comes from an earlier step's field, as today, or is provided by a person. A provided input has a label, a description and a type.
2. Only the first step can have provided inputs.
3. The New item dialog asks for the first step's provided inputs and shows each one's description. `startTicket` takes their values and stores them on step 1.
4. The workflow editor marks each provided input required or optional. Start is refused until every required one is filled. Alfa's Documents is required.
5. While step 1 is open, people can change its provided inputs, for example by adding or removing PDFs. Elsewhere they are read-only.
6. Later steps can pick a provided input as an input, like any step 1 field.
7. Agents read provided inputs the same way people do.
8. A provided input has any field type except a records link, which needs a step to resolve, including a repeatable group. Several files are a repeatable group with a file field, one row per file. Dropping or picking several files on a repeatable group whose only field is a file adds one row per file, in the dialog and on the step.
9. In Alfa product, step 1 gets a "Documents" input, a repeatable group of files (offers and data sheets are PDFs, price lists are often .xlsx), with the explanatory text. It is adopted as a new workflow version.
10. The generic Files card goes from every step: a step holds files only in the file fields and inputs it defines.
11. Existing items get no migration. Their loose step files are no longer shown.
12. The dialog uploads the files before calling `startTicket`, so step 1 holds its inputs before any automation starts on entry.
13. In Alfa product, step 1's extraction runs on step entry, like market analysis, and still completes the step when it ends. Files can be added on step 1 only while the extraction runs. T45 can't reopen a completed step, so a late file needs a new item.

## Implementation

1. **Model.** A step definition gets `providedInputs: [{ field, isRequired }]` beside `inputs`, which stays a list of references. A separate list leaves every existing reader of `inputs` (preview fields, calculator, record association, the editor) untouched. A provided input's value lives in step 1's `values` under its field id, which its fields must not repeat. Writes on step 1, and references from later steps, resolve against `ownFields(definition)`: the provided inputs' fields, then the step's fields. `hasValidInputs` refuses provided inputs outside the first top-level step, repeated ids, and records or reviewed fields. `stepInputFields` returns the step itself as the source of its own provided inputs, so the step view and the automation context list them with no other change. Step completion also needs every required provided input filled, and entering a later step doesn't wait on an empty optional one. The editor saves them with one `set_provided_inputs` edit. [Workflow model](../../packages/contracts/src/models/Workflow.ts) · [Calculation inputs](../../apps/server/src/workflows/ScriptCalculations.ts)
2. **Starting an item.** `listStartableProjects` returns each project's first-step provided inputs. `startTicket` takes `values` for them, refuses one that is missing and required (`required_input_missing`), and checks the rest with `valuesProblem`. It claims each uploaded file for step 1 under its field key and sets the values before any automation starts on entry. [Contract](../../packages/contracts/src/resources/Workflows.ts) · [Service](../../apps/server/src/workflows/WorkflowService.ts)
3. **No more loose files.** `attachStepFile` requires a `fieldKey`, and so does the agents' `step_attach`. `removeStepFile` goes: the Files card was its only caller. The step view's `files` and the automation context's `attachments` list the files held in the step's fields and provided inputs, so the document extraction tools keep working unchanged. Completed steps already keep their field and input files, so their history loses nothing. `exportStepResult` claims its file for the step directly, without a field, for the download. Once downloaded, it is no longer listed anywhere. [Service](../../apps/server/src/workflows/WorkflowService.ts) · [Extraction tools](../../packages/capabilities/src/extraction-tools.ts)
4. **Workflow editor.** On the first step, the Inputs section adds a provided input: a field defined with the step's field editor, plus a Required switch. A later step's input picker lists step 1's provided inputs with its fields. [Step editor](../../apps/web/src/components/workflows/WorkflowStepEditor.tsx) · [Edits](../../apps/web/src/components/workflows/workflowLogic.ts)
5. **New item dialog.** Below the title and description, it shows the chosen project's provided inputs with their descriptions, using the step's field controls. On Start it uploads the files, then calls `startTicket` with the values. [Dialog](../../apps/web/src/components/work/NewItemDialog.tsx)
6. **Step page.** Step 1 shows its provided inputs at the top of an Inputs card, editable while the step is open. A later step that picks them shows them read-only. Dropping or picking several files on a repeatable group whose only field is a file adds a row per file: it sets the group's row ids, then attaches each file to its row. The Files card goes. [Step page](../../apps/web/src/components/work/StepPage.tsx) · [Fields](../../apps/web/src/components/work/StepFields.tsx) · [Files card](../../apps/web/src/components/work/StepConversation.tsx)
7. **Alfa product (prod configuration, no code).** Step 1 gets a required "Documents" input: a repeatable group with a file field, and the explanatory text as its description. Step 1's instructions read the files in Documents, and its extraction runs on step entry. Adopt the new version.

## Verification

Model tests cover provided inputs: only on the first step, unique ids, references from later steps, and completion with a required input. Then a run of the dev app on the prod copy: start an item with three PDFs, check that the extraction starts and reads them, add a PDF on step 1, and check the Documents input on step 2 read-only. No E2E uploads files or uses the Files card, so none needs changing.

## Dialog design: where each text comes from

Design: `New item dialog (1).html` (states Empty, Documents missing, Ready to start), checked against the Alfa product test copy (workflow "Variant pricing from competitor prices", version 46).

| Text in the design                                                                                                         | Source today                                                             | Derived?                                                                              |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| "Alfa product"                                                                                                             | Project name                                                             | Yes                                                                                   |
| "New item", "Title", "Cancel", "Drop files here, or browse", "Add more files", "Uploaded files", "Your files must contain" | App interface text                                                       | Yes                                                                                   |
| "Start a product evaluation"                                                                                               | Nothing. The workflow is named "Variant pricing from competitor prices". | **No**                                                                                |
| "Documents"                                                                                                                | The provided input's label                                               | Yes                                                                                   |
| "0 files", "3 files", "Step 1 will read 3 files."                                                                          | App text with the file count                                             | Yes                                                                                   |
| "Add a title and at least one file to start.", "Add at least one file to start."                                           | App text from the required inputs                                        | Yes                                                                                   |
| File rows: name, "PDF · 1.2 MB"                                                                                            | The picked file                                                          | Yes                                                                                   |
| "Technical data", "Supplier's offer" and their explanations                                                                | Nothing: an input has a single description                               | **No**                                                                                |
| "For Step 2 · Market analysis", "For Step 3 · Price and target proposal"                                                   | The step names, once each expected content names the step that uses it   | **Partly.** Step 3 is really called "Price and margin proposal".                      |
| "PDF, XLSX, CSV or DOCX · several files at once"                                                                           | Nothing: a file field accepts any type                                   | **No**                                                                                |
| "Analysis phase"                                                                                                           | Nothing: steps have no phases                                            | **No**                                                                                |
| Step names 1–3                                                                                                             | Step names without "Step N —", which the app already strips              | Yes, but the workflow has a 4th step, Management decision, that the design leaves out |
| "Starts right away. Extracts every article…", "Compares each article…", "Proposes a price…"                                | Nothing: step instructions are agent prompts of about 6,000 characters   | **No** (a short summary per step is missing)                                          |
| "Starts right away."                                                                                                       | Step 1 has an automation that runs on step entry                         | Yes, but on the test copy step 1 is still run by hand                                 |
| "Uses: Documents"                                                                                                          | Step 1's provided input                                                  | Yes                                                                                   |
| "Uses: Technical data", "Uses: Supplier's offer"                                                                           | The link between an expected content and its step                        | **No** (same gap as the expected contents)                                            |
| "Start Step 1"                                                                                                             | App text with the step number                                            | Yes                                                                                   |

Missing configuration: a heading for starting an item, the expected contents of an input (each with its explanation and the step that uses it), the file types a file field accepts, phases that group steps, and a short summary for each step.

### Decisions on the gaps

1. **Heading:** the dialog's heading is the workflow's name, so Alfa renames its workflow (for example to "Product evaluation"). The line above it stays "‹project› · New item".
2. **What the files must contain:** a provided input's description renders as Markdown above its drop zone, and Alfa writes the expected contents there (Technical data for Market analysis, Supplier's offer for Price and margin proposal). The structured cards and the "Uses: Technical data / Supplier's offer" tags on steps 2 and 3 go, because nothing links contents to steps. "Uses:" shows only real inputs.
3. **File types:** a hint in that same Markdown description. The drop zone keeps a generic "several files at once". No new setting.
4. **Phases:** the step list has no heading.
5. **Step summaries:** each step gets an optional short summary, set in the step editor and shown in the dialog's step list.

The step list shows the workflow's steps under their real names, but only those the person starting the item is a member of, as the board does. Members don't get to know other steps. For the same reason "Uses:" appears only on step 1, listing its provided inputs. Step 1's extraction runs on step entry, which shows as "Starts right away".

## Polish backlog

Found while building and rolling this out (2026-11-27/28). None blocks the feature.

**Product**

- **A group of files is easy to set up wrong.** On prod, Documents was saved with its "File" field typed Text, so the dialog fell back to the generic table/form editor. The editor could offer "Files" as a ready-made input type, or warn when a group meant for files has no file field.
- **A provided input that isn't a group of files looks broken in the dialog.** Its section shows a lone grey dot, and the field's own label and editor sit below it. Give the generic case its heading in the section, like Title and Documents.
- **Workflow text can't be localized.** Workflow and step names, step summaries, input labels and descriptions, and the example title are a single string each. German-speaking members read whatever language they're written in.
- **Default values don't show in the dialog.** A provided input with a default shows empty, but the server fills the default if it's left blank.
- **Only a field's description in a group renders Markdown.** A provided input of another type shows its description as plain text.
- **Files list in upload order, not pick order.** In the dialog and on step 1, a group of files lists each file when its upload finishes.
- **The step list shows only the starter's own steps.** Members don't get to know other steps, so most Alfa step-1 members see two of four steps. Decide whether starting an item may show every step's name and summary.
- **"Starts right away" is set elsewhere.** The step-entry trigger lives in the project's settings, while the step editor lists the step's automations. People look for it in the step editor.
- **A late file means a new item.** Step 1 closes itself when its extraction ends, and T45 can't reopen a completed step.
- **Agents can't attach a loose file anymore.** `step_attach` needs a file field, so a step whose agent should hand back a report needs a file field for it.
- **"Item" and "ticket" are mixed.** English says item, German and Italian say Ticket, and the code says ticket.
- **The step editor's header counts fields but not inputs.** Step 1 reads "2 fields" with a required Documents input.
- **Configuration doesn't move between environments.** Prod was configured by hand after being tried on a copy. There's no export or import of a step's setup.
- **Not checked yet:** the dialog for a project with no inputs, and the first real extraction run reading Documents.

**Development**

- **The commit hook's E2Es need email sign-in.** The dev app runs with `BUILD_SHA=local` for Clerk sign-in, so it has to be stopped before every commit.
- **Email sign-in on a prod copy creates a new pending user.** That user is keyed by the email, not the Clerk account, so it has no roles until activated.
- **The calculation-review E2E is slow.** Each recalculation runs the script again, which takes about 25 of its 60 seconds.
- **`gh pr edit` fails on this repo.** GitHub's Projects (classic) deprecation error makes it fail, so edit PRs through `gh api`.
