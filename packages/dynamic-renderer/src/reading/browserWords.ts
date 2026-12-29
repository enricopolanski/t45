/** What a step does in the browser, in people's words. */
import {
  type BrowserCommand,
  type BrowserStep,
  DEFAULT_WAIT_SECONDS,
  type KnownPage,
  readCommand,
} from "@t45/contracts/models/BrowserStep";

import type { Each } from "@t45/contracts/models/Blueprint";

import { type Field, getFields } from "../model/blueprint.ts";
import type { Contract } from "../model/programs.ts";
import { toLabel, toList, toTitle, toWords } from "./words.ts";

const kinds: Readonly<Record<string, string>> = {
  textbox: "field",
  searchbox: "search field",
  combobox: "selection",
  img: "picture",
};
const byWords: Readonly<Record<string, string>> = {
  Text: "the text",
  AltText: "the picture",
  Label: "the field",
  Placeholder: "the field",
  Title: "what is titled",
};

/** An element: `the button “Search”` for `getByRole('button', { name: 'Search' })`. */
function nameElement(target: string): string {
  const role =
    /^getByRole\('(\w+)'(?:, \{ name: (?:'([^']*)'|"([^"]*)"|\/(.*)\/\w*)(?:, exact: \w+)? \})?\)(\.first\(\))?$/u.exec(
      target,
    );
  if (role) {
    const [, kind = "", single, double, pattern, first] = role;
    const called = single ?? double ?? pattern;
    return `${first === undefined ? "the" : "the first"} ${kinds[kind] ?? kind}${called === undefined ? "" : ` “${called}”`}`;
  }
  const [, by, words] =
    /^getBy(Text|Label|Placeholder|AltText|Title)\('([^']*)'(?:, \{.*\})?\)$/u.exec(target) ?? [];
  return by === undefined ? `“${target}”` : `${byWords[by]} “${words}”`;
}

/** Texts with the data that they name, called as people call it: `‹web address›` for `{{url}}`. */
const nameData = (text: string, input: readonly Field[]) =>
  text.replace(/\{\{(.*?)\}\}/gu, (_match, path: string) => {
    if (path.startsWith("login.")) return `‹the login's ${toWords(path.slice("login.".length))}›`;
    const [first = "", ...rest] = path.split(".");
    const field = input.find(({ name }) => name === first);
    return `‹${[field ? toLabel(field) : toWords(first), ...rest.map(toWords)].join(" › ")}›`;
  });

function tellCommand({ name, args: [first = "", second = ""] }: BrowserCommand) {
  const element = nameElement(first);
  switch (name) {
    case "goto":
      return `Opens ${first}`;
    case "go-back":
      return "Goes back to the page before";
    case "go-forward":
      return "Goes forward again";
    case "reload":
      return "Loads the page again";
    case "click":
      return `Clicks ${element}`;
    case "dblclick":
      return `Double-clicks ${element}`;
    case "hover":
      return `Points at ${element}`;
    case "fill":
      return `Writes “${second}” into ${element}`;
    case "select":
      return `Chooses “${second}” in ${element}`;
    case "check":
      return `Ticks ${element}`;
    case "uncheck":
      return `Unticks ${element}`;
    case "type":
      return `Types “${first}”`;
    case "press":
      return `Presses ${first}`;
    case "mousewheel":
      return "Scrolls";
    case "tab-select":
      return "Goes to another tab";
    default:
      return "Closes the tab";
  }
}

const tellSigns = ({
  address,
  status,
  isBlocked,
  shows,
  butNot,
  says,
}: NonNullable<KnownPage["when"]>) =>
  toList([
    ...(isBlocked ? ["the website keeps the browser out"] : []),
    ...(status ? [`the website answers ${status.join(" or ")}`] : []),
    ...(address === undefined ? [] : [`the address has “${address}”`]),
    ...(shows === undefined
      ? []
      : [
          `it shows ${nameElement(shows)}${butNot ? `, but not as ${toList(butNot.map((text) => `“${text}”`))}` : ""}`,
        ]),
    ...(says === undefined ? [] : [`it says “${says}”`]),
  ]);

/** How a statechart does its work for the entries of a list. */
export const tellEach = ({ of, atMost, until }: Each, { input }: Contract) => {
  const list = input.find(({ name }) => name === of);
  return `For one of ${list ? toLabel(list) : toWords(of)} after the other, ${atMost} at most, until: ${until.map(toWords).join(", or ")}.`;
};

const browsers = {
  own: "In the normal browser",
  browserless: "In Browserless",
} as const;

export type StepInWords = {
  /** Which browser and login, and how fast. */
  readonly setup: readonly string[];
  readonly does: readonly string[];
  /** Each answer, with the page that it stands for. */
  readonly pages: readonly {
    readonly answer: string;
    readonly when: string;
    readonly reads: string;
  }[];
};

export function tellBrowserStep(
  { browser, login, pause, commands, waits = DEFAULT_WAIT_SECONDS, pages }: BrowserStep,
  { input, answers }: Contract,
): StepInWords {
  const say = (text: string) => nameData(text, input);
  return {
    setup: [
      ...(browser === undefined ? [] : [browsers[browser]]),
      ...(login === undefined
        ? []
        : [
            login.by === "session"
              ? `Signed in as “${login.name}”, as it was left`
              : `Signs in as “${login.name}”`,
          ]),
      ...(pause === undefined ? [] : [`At least ${pause} seconds between two pages of a website`]),
    ],
    does: commands.map(({ run, ifThere }) => {
      const command = readCommand(run, "step");
      const words = typeof command === "string" ? run : tellCommand(command);
      return `${say(words)}${ifThere ? ", if it's there" : ""}`;
    }),
    pages: pages.map(({ answer, when, reads = {} }) => {
      const message = answers.find(({ name }) => name === answer);
      const fields = message ? getFields(message.payload) : [];
      const read = fields.filter(({ name }) => Object.hasOwn(reads, name)).map(toLabel);
      return {
        answer: toTitle(answer),
        when:
          when === undefined
            ? `when none of the others is there within ${waits} seconds`
            : `when ${say(tellSigns(when)) || "the page is there"}`,
        reads: toList(read),
      };
    }),
  };
}
