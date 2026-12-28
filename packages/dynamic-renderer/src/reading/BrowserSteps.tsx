import {
  type BrowserStep,
  DEFAULT_WAIT_SECONDS,
  readCommand,
} from "@t45/contracts/models/BrowserStep";
import { X } from "lucide-react";
import { type ReactNode, useState } from "react";

import type { Contract } from "../model/programs.ts";
import { tellBrowserStep } from "./browserWords.ts";

const grey = { color: "#616e7c" };
const line = { borderColor: "#dde3ea" };
const heading = { fontWeight: 650 };

/** Words with the step's data in them, which stands in ‹ ›, set apart. */
const Words = ({ text }: { readonly text: string }) =>
  text.split(/(‹.*?›)/u).map((part, index) =>
    part.startsWith("‹") ? (
      <span
        key={index}
        className="rounded px-1"
        style={{ background: "#e3edfb", color: "#2458b8" }}
      >
        {part.slice(1, -1)}
      </span>
    ) : (
      part
    ),
  );

/** What a step does in the browser, in people's words. */
export function BrowserSteps({
  step,
  contract,
}: {
  readonly step: BrowserStep;
  readonly contract: Contract;
}) {
  const { setup, does, pages } = tellBrowserStep(step, contract);
  return (
    <div className="grid gap-3 wrap-anywhere" style={{ lineHeight: "20px" }}>
      {setup.length > 0 ? <p style={grey}>{setup.join(". ")}.</p> : null}
      <ol className="list-decimal pl-5">
        {does.length === 0 ? <li className="-ml-5 list-none">Only looks at the page.</li> : null}
        {does.map((words, index) => (
          <li key={index}>
            <Words text={words} />
          </li>
        ))}
      </ol>
      <div>
        <h3 style={heading}>Then it answers</h3>
        <ul className="grid gap-1">
          {pages.map(({ answer, when, reads }, index) => (
            <li key={index}>
              <b>{answer}</b> <Words text={when} />
              {reads === "" ? null : <span style={grey}>, and reads: {reads}</span>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** Changes what a step does. Which page stands for which answer stays as it is. */
export function BrowserStepForm({
  step,
  logins,
  onSave,
  onCancel,
}: {
  readonly step: BrowserStep;
  /** The names of the saved logins. */
  readonly logins: readonly string[];
  readonly onSave: (step: BrowserStep) => void;
  readonly onCancel: () => void;
}) {
  const [draft, setDraft] = useState(step);
  const { browser, login, pause, commands, waits } = draft;
  /** Without a value, the step doesn't say anything about it. */
  const set = <Key extends "browser" | "login" | "pause" | "waits">(
    key: Key,
    value: BrowserStep[Key] | undefined,
  ) => {
    const { [key]: _, ...rest } = draft;
    setDraft(value === undefined ? (rest as BrowserStep) : { ...draft, [key]: value });
  };
  const setCommand = (at: number, change: Partial<(typeof commands)[number]> | undefined) =>
    setDraft({
      ...draft,
      commands: commands.flatMap((command, index) => {
        if (index !== at) return [command];
        return change === undefined ? [] : [{ ...command, ...change }];
      }),
    });
  const mistakes = commands.map(({ run }) => {
    const command = readCommand(run, "step");
    return typeof command === "string" ? command : undefined;
  });
  const names = login && !logins.includes(login.name) ? [...logins, login.name] : logins;
  const toNumber = (text: string) => (Number(text) > 0 ? Number(text) : undefined);
  const input = "min-w-0 rounded border px-2 py-1";
  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(draft);
      }}
    >
      <Row words="Browser">
        <select
          className={input}
          style={line}
          value={browser ?? ""}
          onChange={({ target }) =>
            set("browser", target.value === "" ? undefined : (target.value as typeof browser))
          }
        >
          <option value="">The one that is open</option>
          <option value="own">The normal one</option>
          <option value="browserless">Browserless</option>
        </select>
      </Row>
      <Row words="Login">
        <select
          className={input}
          style={line}
          value={login?.name ?? ""}
          onChange={({ target }) =>
            set(
              "login",
              target.value === "" ? undefined : { by: "session", ...login, name: target.value },
            )
          }
        >
          <option value="">None of its own</option>
          {names.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </Row>
      {login ? (
        <Row words="Signed in by">
          <select
            className={input}
            style={line}
            value={login.by}
            onChange={({ target }) =>
              set("login", { ...login, by: target.value as typeof login.by })
            }
          >
            <option value="session">going on as it was left</option>
            <option value="password">entering the saved data</option>
          </select>
        </Row>
      ) : null}
      <Row words="Seconds between two pages">
        <input
          className={input}
          style={line}
          type="number"
          min="0"
          step="any"
          placeholder="as before"
          value={pause ?? ""}
          onChange={({ target }) => set("pause", toNumber(target.value))}
        />
      </Row>
      <Row words="Seconds it waits for the page">
        <input
          className={input}
          style={line}
          type="number"
          min="0"
          step="any"
          placeholder={String(DEFAULT_WAIT_SECONDS)}
          value={waits ?? ""}
          onChange={({ target }) => set("waits", toNumber(target.value))}
        />
      </Row>
      <fieldset className="grid gap-2">
        <legend className="mb-1" style={heading}>
          What it does
        </legend>
        {commands.map(({ run, ifThere = false }, index) => (
          <div key={index} className="grid gap-1">
            <div className="flex items-center gap-2">
              <input
                aria-label={`Command ${index + 1}`}
                aria-invalid={mistakes[index] !== undefined}
                className={`${input} flex-1`}
                style={{ ...line, font: "12px/18px ui-monospace, Menlo, monospace" }}
                value={run}
                onChange={({ target }) => setCommand(index, { run: target.value })}
              />
              <label className="flex items-center gap-1 whitespace-nowrap" style={grey}>
                <input
                  type="checkbox"
                  checked={ifThere}
                  onChange={({ target }) => setCommand(index, { ifThere: target.checked })}
                />
                if it's there
              </label>
              <button
                type="button"
                aria-label={`Remove command ${index + 1}`}
                className="rounded p-1 hover:bg-[#eef2f6]"
                onClick={() => setCommand(index, undefined)}
              >
                <X aria-hidden size={14} />
              </button>
            </div>
            {mistakes[index] === undefined ? null : (
              <p style={{ color: "#b3432f" }}>{mistakes[index]}</p>
            )}
          </div>
        ))}
        <button
          type="button"
          className="justify-self-start rounded px-2 py-1"
          style={{ background: "#e3edfb", color: "#2458b8" }}
          onClick={() => setDraft({ ...draft, commands: [...commands, { run: "" }] })}
        >
          Add a command
        </button>
      </fieldset>
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={mistakes.some((mistake) => mistake !== undefined)}
          className="rounded px-3 py-1 disabled:opacity-50"
          style={{ background: "#2458b8", color: "#fff" }}
        >
          Take over
        </button>
        <button type="button" className="rounded px-3 py-1 hover:bg-[#eef2f6]" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const Row = ({ words, children }: { readonly words: string; readonly children: ReactNode }) => (
  <label className="grid grid-cols-[11rem_1fr] items-center gap-2">
    <span style={grey}>{words}</span>
    {children}
  </label>
);
