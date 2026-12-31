// @effect-diagnostics nodeBuiltinImport:off - Build-time packaging reads and writes generated assets.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";
import { Name as SkillName } from "@t45/contracts/models/Skill";
import { BuiltIns } from "@t45/contracts/resources/BuiltIns";
import * as Schema from "effect/Schema";
import { build } from "vite-plus/pack";

import { workflowDrafting } from "../src/workflows.ts";
import { stepOperations } from "../src/steps.ts";
import { stepCompletion } from "../src/step-completion.ts";
import { stepScripts } from "../src/step-scripts.ts";
import { statechartDrawing } from "../src/statechart-drawing.ts";
import { projectOperations } from "../src/projects.ts";
import { agents } from "../src/agents.ts";
import { webBrowser } from "../src/browser.ts";
import { describeBrowserTool, makePlaywrightCli } from "../src/playwright-cli.ts";
import { progressReporting, runReporting } from "../src/reporting.ts";
import { collections } from "../src/collections.ts";
import { benchmarking } from "../src/benchmarking.ts";
import { automationRunning } from "../src/automation-running.ts";
import {
  documentExtraction,
  documentReading,
  extractionSaving,
} from "../src/document-extraction.ts";

const require = NodeModule.createRequire(import.meta.url);
/** Playwright ships it with its commands, but doesn't export it. */
const playwrightSkill = await NodeFSP.readFile(
  NodePath.join(
    NodePath.dirname(require.resolve("playwright-core/package.json")),
    "lib/tools/skills/playwright-cli/SKILL.md",
  ),
  "utf8",
);

const programs = [
  { name: "report-tools", definition: progressReporting },
  { name: "run-report-tools", definition: runReporting },
  { name: "workflow-tools", definition: workflowDrafting },
  { name: "step-tools", definition: stepOperations },
  { name: "step-completion-tools", definition: stepCompletion },
  { name: "step-script-tools", definition: stepScripts },
  {
    name: "statechart-tools",
    also: "playwright-cli-tools",
    definition: {
      ...statechartDrawing,
      note: `${statechartDrawing.note}\n\n${describeBrowserTool(playwrightSkill)}`,
    },
  },
  {
    name: "extraction-tools",
    definition: documentExtraction,
    plugin: "document-extraction/server.js",
  },
  // Reading and saving split an extraction in two runs, each with its own agent.
  {
    name: "extraction-tools",
    definition: documentReading,
    plugin: "document-extraction/server.js",
  },
  {
    name: "extraction-tools",
    definition: extractionSaving,
    plugin: "document-extraction/server.js",
  },
  { name: "project-tools", definition: projectOperations },
  { name: "collection-tools", definition: collections },
  { name: "benchmark-tools", definition: benchmarking },
  { name: "automation-tools", definition: automationRunning },
  { name: "browser-open", definition: webBrowser },
];
const encodeCapabilities = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Capability)));
const encodeBuiltIns = Schema.encodeSync(Schema.fromJsonString(BuiltIns));

const names = new Set(
  programs.flatMap(({ name, also }) => (also === undefined ? name : [name, also])),
);
for (const [index, name] of [...names].entries()) {
  await build({
    config: false,
    entry: { [name]: `src/${name}.ts` },
    outDir: "dist/runtime",
    clean: index === 0,
    dts: false,
    fixedExtension: true,
    outputOptions: { codeSplitting: false },
    deps: {
      alwaysBundle: (id) => !id.startsWith("node:"),
      onlyBundle: false,
    },
  });
}

const capabilities = await Promise.all(
  programs.map(async ({ name, also, definition, plugin }) =>
    Capability.make({
      ...definition,
      files: {
        [`${name}.mjs`]: await NodeFSP.readFile(`dist/runtime/${name}.mjs`, "utf8"),
        ...(also !== undefined && {
          [`${also}.mjs`]: await NodeFSP.readFile(`dist/runtime/${also}.mjs`, "utf8"),
        }),
        ...(plugin === undefined
          ? {}
          : {
              [plugin]: await NodeFSP.readFile(`src/${plugin}`, "utf8"),
              "document-extraction/package.json": '{"type":"module"}',
            }),
      },
    }),
  ),
);
const excelDescription =
  "Fills cells in an Excel template using a JSON map of values and formulas.";
capabilities.push(
  makePlaywrightCli(playwrightSkill),
  Capability.make({
    id: "excel-workbook",
    name: "Excel",
    description: excelDescription,
    files: {
      "excel/fill.py": await NodeFSP.readFile("src/excel/fill.py", "utf8"),
      // The standalone bundle can be loaded by a Node script in the offline sandbox.
      "excel/workbook.cjs": await NodeFSP.readFile(
        require.resolve("exceljs/dist/exceljs.min.js"),
        "utf8",
      ),
    },
    skill: {
      name: SkillName.make("excel"),
      description: excelDescription,
      content: await NodeFSP.readFile("src/excel/SKILL.md", "utf8"),
      files: {},
    },
    note: `For Excel templates, use the excel skill with the bundled program at ${CAPABILITIES_DIR}/excel/fill.py.`,
  }),
);

await NodeFSP.writeFile("dist/capabilities.json", `${encodeCapabilities(capabilities)}\n`);
await NodeFSP.writeFile("dist/built-ins.json", `${encodeBuiltIns({ capabilities, agents })}\n`);
