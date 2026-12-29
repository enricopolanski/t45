/**
 * What a statechart's step does in the browser of its run, as plain data: commands of Playwright CLI
 * (https://github.com/microsoft/playwright-cli), then the pages that the step knows, each an answer.
 * Texts can name the step's data in double braces, such as `{{result.url}}`.
 */
import * as Schema from "effect/Schema";

/** How many of a command's arguments name an element, which come first, for the commands of a step. */
const stepCommands = {
  goto: 0,
  "go-back": 0,
  "go-forward": 0,
  reload: 0,
  click: 1,
  dblclick: 1,
  hover: 1,
  fill: 1,
  select: 1,
  check: 1,
  uncheck: 1,
  type: 0,
  press: 0,
  mousewheel: 0,
  "tab-select": 0,
  "tab-close": 0,
} as const;

/** An agent looks as well. What it can't do: open and close browsers, read files, or see the login. */
const agentCommands = {
  ...stepCommands,
  drag: 2,
  snapshot: 1,
  find: 0,
  eval: 0,
  "generate-locator": 1,
  "tab-list": 0,
  "tab-new": 0,
  "dialog-accept": 0,
  "dialog-dismiss": 0,
} as const;

/** The words of a command line, as a shell reads them. Undefined when a quote stays open. */
function splitLine(line: string): readonly string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    const next = line[index + 1];
    if (char === "\\" && quote !== "'" && next !== undefined) {
      // Inside double quotes, a shell keeps the backslash before any other character.
      word = `${word ?? ""}${quote === '"' && !'"\\$`'.includes(next) ? char : ""}${next}`;
      index++;
    } else if (char === quote) quote = undefined;
    else if (quote !== undefined) word = `${word ?? ""}${char}`;
    else if (char === '"' || char === "'") [quote, word] = [char, word ?? ""];
    else if (/\s/u.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = `${word ?? ""}${char}`;
  }
  if (quote !== undefined) return undefined;
  return word === undefined ? words : [...words, word];
}

/** Options that stand alone. Any other takes the word after it. */
const flags = new Set(["--submit", "--boxes"]);
/** Options that would write a file, of which nobody hears. */
const fileOptions = /^--filename(=|$)/u;

export type BrowserCommand = {
  readonly name: string;
  readonly options: readonly string[];
  /** Those that name an element come first. */
  readonly args: readonly string[];
  /** How many of `args` name an element. */
  readonly targets: number;
};

/** A line such as `click "getByRole('button', { name: 'Search' })"`, or what is wrong with it, in words. */
export function readCommand(line: string, by: "step" | "agent"): BrowserCommand | string {
  const known: Readonly<Record<string, number>> = by === "step" ? stepCommands : agentCommands;
  const words = splitLine(line);
  if (words === undefined) return `A quote stays open in: ${line}`;
  const [name = "", ...rest] = words[0] === "playwright-cli" ? words.slice(1) : words;
  if (!Object.hasOwn(known, name))
    return `"${name}" isn't a command for here. These are: ${Object.keys(known).join(", ")}.`;
  const options: string[] = [];
  const args: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const word = rest[index]!;
    if (word === "--") {
      args.push(...rest.slice(index + 1));
      break;
    }
    if (fileOptions.test(word)) return "There are no files here: leave --filename out.";
    if (!word.startsWith("--")) args.push(word);
    else {
      options.push(word);
      if (!flags.has(word) && !word.includes("=") && rest[index + 1] !== undefined)
        options.push(rest[++index]!);
    }
  }
  const targets = Math.min(known[name]!, args.length);
  if (by === "step" && known[name]! > targets) return `"${name}" has to name an element: ${line}`;
  if (name === "goto" && args.length !== 1) return `"goto" needs one address: ${line}`;
  if (by === "step" && args.slice(0, targets).some((target) => /^(f\d+)?e\d+$/u.test(target)))
    return `A step can't name an element by its number in a snapshot, which changes: ${line}`;
  return { name, options, args, targets };
}

const CommandLine = Schema.String.check(
  Schema.makeFilter((line) => {
    const read = readCommand(line, "step");
    return typeof read === "string" ? read : undefined;
  }),
);

/** An element, as Playwright CLI takes it: a locator such as `getByRole('link')`, or a CSS selector. */
const Target = Schema.NonEmptyString;

export type Reading = { readonly ifThere?: boolean } & (
  | { readonly read: "address" | "title" }
  | { readonly read: "text" | "table"; readonly of: string }
  | { readonly read: "attribute"; readonly of: string; readonly name: string }
  | {
      readonly read: "list";
      readonly of: string;
      readonly each?: { readonly [field: string]: Reading };
    }
);
/** Without `ifThere`, the page isn't there until this is, and isn't empty. */
const ifThere = { ifThere: Schema.optionalKey(Schema.Boolean) };
const makeRead = <const Read extends string, Fields extends Schema.Struct.Fields>(
  read: Read,
  fields: Fields,
) => Schema.Struct({ read: Schema.Literal(read), ...fields, ...ifThere });
// The runner's protocol tells the members apart by the one literal that each has.
export const Reading: Schema.Codec<Reading> = Schema.Union([
  makeRead("address", {}),
  makeRead("title", {}),
  makeRead("text", { of: Target }),
  /** Becomes a Markdown table. */
  makeRead("table", { of: Target }),
  makeRead("attribute", { of: Target, name: Schema.String }),
  /** All that fit: their texts, or with `each` a group for each, read inside it. One that lacks something isn't an entry. */
  makeRead("list", {
    of: Target,
    each: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.suspend((): Schema.Codec<Reading> => Reading),
      ),
    ),
  }),
]).annotate({ identifier: "PageReading" });

/** All that is named has to be so. */
const Signs = Schema.Struct({
  /** A part of its address. */
  address: Schema.optionalKey(Schema.String),
  /** What the website answered with. */
  status: Schema.optionalKey(Schema.Array(Schema.Int)),
  /** The website keeps the browser out: with a 403, or a check that didn't let it through. */
  isBlocked: Schema.optionalKey(Schema.Literal(true)),
  shows: Schema.optionalKey(Target),
  /** Texts that `shows` doesn't count with, such as a placeholder. */
  butNot: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  says: Schema.optionalKey(Schema.NonEmptyString),
}).check(
  Schema.makeFilter(({ butNot, shows }) =>
    butNot !== undefined && shows === undefined
      ? '"butNot" is about what "shows" names'
      : undefined,
  ),
);

/** A page that the step can end up on, which is one of its answers. */
const KnownPage = Schema.Struct({
  answer: Schema.String,
  /** Left out for when none of the others is there in time. */
  when: Schema.optionalKey(Signs),
  /** The data of the answer, by its fields. */
  reads: Schema.optionalKey(Schema.Record(Schema.String, Reading)),
});
export type KnownPage = typeof KnownPage.Type;

export const DEFAULT_WAIT_SECONDS = 15;

export const BrowserStep = Schema.Struct({
  /** Where it opens its website. The run's browser stays the same until a step names another. */
  browser: Schema.optionalKey(Schema.Literals(["own", "browserless"])),
  /**
   * A saved login, by its name: with the session it left when it last signed in, or to sign in anew,
   * with `{{login.username}}`, `{{login.password}}`, `{{login.customerNumber}}` and `{{login.email}}`
   * in the commands.
   */
  login: Schema.optionalKey(
    Schema.Struct({
      name: Schema.NonEmptyString,
      by: Schema.Literals(["session", "password"]),
    }),
  ),
  /** From here on, the seconds from one page of a website to the next, whoever opens it. */
  pause: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
  commands: Schema.Array(
    Schema.Struct({
      run: CommandLine,
      /** Such as for the button of a cookie notice: without its element, the step goes on. */
      ifThere: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** How many seconds it waits for one of the pages. */
  waits: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
  /** The first that fits counts. */
  pages: Schema.Array(KnownPage).check(Schema.isMinLength(1)),
});
export type BrowserStep = typeof BrowserStep.Type;

/** The answer of a step: the page that it recognised, and what it read there. */
export const RecognisedPage = Schema.Struct({ answer: Schema.String, data: Schema.Json });

const placeholder = /\{\{([\w.]+)\}\}/gu;

/** `text` with the data that it names. `write` fits a value to its place, such as inside quotes. */
export const fillIn = (
  text: string,
  data: unknown,
  write: (value: string) => string = (value) => value,
) =>
  text.replace(placeholder, (_match, path: string) => {
    const value = path
      .split(".")
      .reduce<unknown>((held, name) => (held as Record<string, unknown> | null)?.[name], data);
    return write(typeof value === "object" ? JSON.stringify(value) : String(value ?? ""));
  });

/** Whether the step opens a website itself, so that it can do so in a browser of its own. */
export const opensWebsite = ({ commands }: Pick<BrowserStep, "commands">) =>
  commands.some(({ run }) => /^(playwright-cli\s+)?goto\s/u.test(run));

/** Whether a page's text says `part`. "0.00" isn't said by "10.00", nor by "0.005". */
export function saysText(text: string, part: string) {
  const tidy = (words: string) => words.replace(/\s+/gu, " ").trim().toLowerCase();
  const said = tidy(part);
  const before = /^\d/u.test(said) ? String.raw`(?<!\d|\d[.,])` : "";
  const after = /\d$/u.test(said) ? String.raw`(?!\d|[.,]\d)` : "";
  const literal = said.replace(/[\\^$.*+?()[\]{}|/]/gu, String.raw`\$&`);
  return new RegExp(`${before}${literal}${after}`, "u").test(tidy(text));
}

/**
 * What tells one website from another in an address: `shop.example` for `https://www.shop.example/a`.
 * Its other parts, such as `login.shop.example`, are the same website.
 */
export function getWebsite(address: string) {
  const { hostname } = new URL(address);
  if (/^[\d.]+$|:/u.test(hostname)) return hostname;
  const labels = hostname.split(".");
  // Under co.uk or com.tr, each name of three parts is a website of its own.
  const isShared = /^(ac|co|com|edu|gov|gv|net|or|org)\.[a-z]{2}$/u.test(
    labels.slice(-2).join("."),
  );
  return labels.slice(isShared ? -3 : -2).join(".");
}
