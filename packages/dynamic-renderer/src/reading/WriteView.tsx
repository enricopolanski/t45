import type { Path } from "@t45/execution-engine/core";
import type { ReactNode } from "react";

import {
  type Blueprint,
  type BlueprintState,
  type BlueprintTransition,
  type Branch,
  type Field,
  getCases,
  getFields,
  findState,
  getPassable,
  getPins,
  getQuestion,
  getProgramsOf,
  getTag,
  isAnswer,
  isEnd,
  type Trigger,
} from "../model/blueprint.ts";
import {
  addMessage,
  addProgram,
  addState,
  addStateBefore,
  connect,
  describeState,
  findTrigger,
  removeState,
  removeTransition,
  removeWork,
  renameAnswer,
  renameQuestion,
  setMessageOf,
  setNeeds,
  setPassed,
  setProgramOf,
  supplyData,
  updateMessage,
  updateProgram,
  updateState,
  updateTransition,
} from "../model/editBlueprint.ts";
import { findGaps } from "../model/findProblems.ts";
import { editDraft } from "../store.ts";
import {
  addAnswer,
  newAnswer,
  newQuestion,
  pointBranch,
  removeAnswer,
  splitBranch,
} from "./decisions.ts";
import { DataList, DataPicker } from "./DataDialog.tsx";
import { expectWords, Small, Words } from "./WordsInput.tsx";
import {
  readDuration,
  toEventWords,
  toLabel,
  toName,
  toPlainLetters,
  toTitle,
  toWords,
} from "./words.ts";

const toMessageName = (words: string) =>
  toPlainLetters(words)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join("_")
    .toUpperCase();

const expectQuestion = (blueprint: Blueprint) => expectWords(newQuestion(blueprint));
/** What an answer's words are known by: they are only the same as another's for the same question. */
const answerKey = (question: string, answer: string) => `${question}\n${answer}`;

const NEW = "+";
const AGAIN = "@";

/** Where something leads: a step, this one again, or a new one. It can ask a question first. */
function Target({
  blueprint,
  branch,
  from,
  isAtOnce,
  onSelect,
  onAsk,
}: {
  readonly blueprint: Blueprint;
  readonly branch: Branch;
  readonly from: string;
  /** Nothing is waited for, so staying here makes no sense. */
  readonly isAtOnce: boolean;
  readonly onSelect: (to: string) => void;
  readonly onAsk: () => void;
}) {
  const isAgain = branch.to === from && branch.starts !== undefined;
  const others = blueprint.states.filter(({ id }) => id !== from);
  return (
    <span className="whitespace-nowrap">
      {" → "}
      <select
        aria-label="Leads to"
        value={isAgain ? AGAIN : branch.to}
        className="rounded px-1 hover:bg-[#eef2f6]"
        style={{ background: "#f7f9fb", border: "1px solid #dde3ea" }}
        onChange={({ target }) => onSelect(target.value)}
      >
        {isAtOnce ? null : (
          <>
            <option value={from}>stays here</option>
            <option value={AGAIN}>starts this step again</option>
          </>
        )}
        {others.map(({ id, name }) => (
          <option key={id} value={id}>
            {toTitle(name)}
          </option>
        ))}
        <option value={NEW}>+ a new step</option>
      </select>
      <button
        type="button"
        aria-label="Ask something first"
        className="mx-1.5 rounded px-1.5"
        style={{ background: "#f8effb", color: "#8a3fa0", fontSize: 12 }}
        onClick={onAsk}
      >
        ask…
      </button>
    </span>
  );
}

const isAtOnce = (on: Trigger) =>
  on.type === "message" && on.after !== undefined && parseFloat(on.after) === 0;

function makeLeads({
  blueprint,
  transition,
}: {
  readonly blueprint: Blueprint;
  readonly transition: BlueprintTransition;
}) {
  const { id, from, on, branches } = transition;
  const change = (make: (blueprint: Blueprint) => readonly Branch[]) =>
    editDraft((blueprint) => updateTransition(blueprint, id, { branches: make(blueprint) }));
  const select = (index: number, to: string) => {
    if (to === AGAIN)
      return change((blueprint) => pointBranch(blueprint, from, branches, index, from, true));
    if (to !== NEW) return change((blueprint) => pointBranch(blueprint, from, branches, index, to));
    return editDraft((blueprint) => {
      const step = addState(blueprint, null, from);
      expectWords(step.id);
      return updateTransition(step.blueprint, id, {
        branches: pointBranch(step.blueprint, from, branches, index, step.id),
      });
    });
  };
  const target = (branch: Branch) => (
    <Target
      blueprint={blueprint}
      branch={branch}
      from={from}
      isAtOnce={isAtOnce(on)}
      onSelect={(to) => select(branches.indexOf(branch), to)}
      onAsk={() =>
        change((blueprint) => {
          expectQuestion(blueprint);
          return splitBranch(blueprint, branches, branches.indexOf(branch));
        })
      }
    />
  );
  /** What goes along to where it leads. One that stays only has what is new to take in. */
  const passing = (branch: Branch) => {
    const offered = getPassable(blueprint, transition, branch.to);
    const { name, fields, needs = [] } = findState(blueprint, branch.to);
    const index = branches.indexOf(branch);
    const passed =
      branch.passes ??
      offered.flatMap(({ name }) => (fields.some((field) => field.name === name) ? [name] : []));
    // One that stays has what it needs already.
    const needed = branch.to === from ? [] : needs;
    const missing = needed.filter(({ name }) => !offered.some((field) => field.name === name));
    const supply = (source: "message" | "state") => () =>
      editDraft((blueprint) => supplyData(blueprint, id, index, missing, source));
    return (
      <div style={{ marginLeft: 10 }}>
        <DataPicker
          title={branch.to === from ? "takes in" : "passes on"}
          offered={offered}
          picked={passed}
          needed={needed.map(({ name }) => name)}
          onChange={(names) => editDraft((blueprint) => setPassed(blueprint, id, index, names))}
        />
        {missing.length === 0 ? null : (
          <div
            role="group"
            aria-label={`Missing for ${toTitle(name)}`}
            className="flex flex-wrap items-center"
            style={{ color: "#9a5b00", fontSize: 12 }}
          >
            {toTitle(name)} still needs {missing.map(toLabel).join(", ")}
            {on.type === "message" && on.after === undefined ? (
              <Small onClick={supply("message")}>
                {isAnswer(blueprint, from, on.message) ? "+ given back here" : "+ comes with this"}
              </Small>
            ) : null}
            {blueprint.initial === from ? null : (
              <Small onClick={supply("state")}>
                + needed in {toTitle(findState(blueprint, from).name)} too
              </Small>
            )}
          </div>
        )}
      </div>
    );
  };
  /** The question asked after this way, then each answer with where it leads or the next question. */
  const renderQuestion = (inside: readonly Branch[], path: Path): ReactNode => {
    const question = getQuestion(inside, path.length);
    return (
      <div style={{ marginLeft: 10, paddingLeft: 10, borderLeft: "1px solid #d3bfdc" }}>
        {question === undefined ? null : (
          <div className="flex flex-wrap items-center" style={{ minHeight: 24 }}>
            <Words
              label="The question"
              of={question}
              color="#8a3fa0"
              value={question}
              onFinish={(next) =>
                editDraft((blueprint) => renameQuestion(blueprint, question, next))
              }
            />
            <Small
              onClick={() =>
                change((blueprint) => {
                  expectWords(answerKey(question, newAnswer(blueprint, question)));
                  return addAnswer(blueprint, branches, path, question);
                })
              }
            >
              + an answer
            </Small>
          </div>
        )}
        {getCases(inside, path.length).map(({ answer, inside, leadsTo }) => {
          const step = answer === null || question === undefined ? undefined : { question, answer };
          return (
            <div key={answer ?? leadsTo?.to} style={{ marginLeft: 12 }}>
              <div className="flex flex-wrap items-center" style={{ minHeight: 24 }}>
                {step ? (
                  <Words
                    label="An answer"
                    of={answerKey(step.question, step.answer)}
                    color="#8a3fa0"
                    value={step.answer}
                    onFinish={(next) =>
                      editDraft((blueprint) =>
                        renameAnswer(blueprint, step.question, step.answer, next),
                      )
                    }
                  />
                ) : (
                  <span style={{ color: "#8a3fa0" }}>or</span>
                )}
                {leadsTo ? target(leadsTo) : null}
                {step ? (
                  <Small
                    label={`Remove ${step.answer}`}
                    onClick={() => change(() => removeAnswer(branches, [...path, step]))}
                  >
                    ×
                  </Small>
                ) : null}
              </div>
              {leadsTo ? passing(leadsTo) : null}
              {leadsTo || !step ? null : renderQuestion(inside, [...path, step])}
            </div>
          );
        })}
      </div>
    );
  };
  const isAsking = branches.some((branch) => branch.path?.length);
  return {
    target: isAsking ? null : target(branches[0]!),
    passing: isAsking ? null : passing(branches[0]!),
    cases: isAsking ? renderQuestion(branches, []) : null,
  };
}

function Line({
  blueprint,
  transition,
}: {
  readonly blueprint: Blueprint;
  readonly transition: BlueprintTransition;
}) {
  const { id, on } = transition;
  const { target, passing, cases } = makeLeads({ blueprint, transition });
  const { kind, text } = toEventWords(blueprint, transition);
  const timer = on.type === "message" && on.after !== undefined ? on.after : undefined;
  // Time passing carries nothing.
  const message =
    on.type === "message" && timer === undefined
      ? blueprint.messages.find(({ name }) => name === on.message)
      : undefined;
  const data = message && getFields(message.payload);
  const brings = kind === "answer" ? "gives back" : "comes with";
  const setData = (payload: readonly Field[]) =>
    message && editDraft((blueprint) => updateMessage(blueprint, message.name, { payload }));
  return (
    <div>
      <div className="flex flex-wrap items-center" style={{ minHeight: 24 }}>
        {isAtOnce(on) ? (
          <span style={{ color: "#7a5a00" }}>right away</span>
        ) : timer !== undefined ? (
          <>
            <span style={{ color: "#7a5a00" }}>still in this step after</span>
            <Words
              label="How long"
              of={id}
              color="#7a5a00"
              value={timer}
              onFinish={(text) => {
                const after = readDuration(text, timer);
                if (after)
                  editDraft((blueprint) =>
                    updateTransition(blueprint, id, { on: { ...on, after } as typeof on }),
                  );
              }}
            />
          </>
        ) : on.type === "message" ? (
          <>
            <Words
              label="What happens"
              of={id}
              color={kind === "answer" ? "#0f7a64" : "#2458b8"}
              value={toWords(on.message)}
              onFinish={(words) =>
                editDraft((blueprint) => setMessageOf(blueprint, id, toMessageName(words)))
              }
            />
          </>
        ) : (
          <span style={{ color: kind === "answer" ? "#0f7a64" : "#b3432f" }}>{text}</span>
        )}
        <span className="whitespace-nowrap">
          {target}
          <Small
            label="Remove this line"
            onClick={() => editDraft((blueprint) => removeTransition(blueprint, id))}
          >
            ×
          </Small>
        </span>
        {data?.length === 0 ? <DataList title={brings} fields={data} onChange={setData} /> : null}
      </div>
      {data?.length ? (
        <div style={{ marginLeft: 10 }}>
          <DataList title={brings} fields={data} onChange={setData} />
        </div>
      ) : null}
      {passing}
      {cases}
    </div>
  );
}

function Step({
  blueprint,
  state,
}: {
  readonly blueprint: Blueprint;
  readonly state: BlueprintState;
}) {
  const { id, name, needs = [] } = state;
  const missing = findGaps(blueprint).flatMap((gap) => (gap.state === id ? [gap.name] : []));
  const others = state.fields.filter(({ name }) => !needs.some((need) => need.name === name));
  const [program] = getProgramsOf(blueprint, id);
  const own = blueprint.transitions.filter(({ from }) => from === id);
  const isOf = ({ on }: BlueprintTransition) =>
    program !== undefined &&
    (on.type === "stop" ? on.program === program.name : program.emits.includes(on.message));
  const isStart = blueprint.initial === id;
  /** Work begins when the process comes to the step, so something has to lead there. */
  const isReached = blueprint.transitions.some(
    ({ from, branches }) => from !== id && branches.some(({ to }) => to === id),
  );

  const addBefore = () =>
    editDraft((blueprint) => {
      const step = addStateBefore(blueprint, id);
      expectWords(step.id);
      return step.blueprint;
    });
  const addLine = () =>
    editDraft((blueprint) => {
      const line = connect(blueprint, id, undefined, id);
      expectWords(line.id);
      return line.blueprint;
    });
  const addQuestion = () =>
    editDraft((blueprint) => {
      const message = addMessage(blueprint, "RIGHT_AWAY");
      const { states } = message.blueprint;
      const next = states[states.findIndex((state) => state.id === id) + 1];
      const other = next ?? states.find((state) => state.id !== id);
      const step = other
        ? { id: other.id, blueprint: message.blueprint }
        : addState(message.blueprint, null, id);
      const on = { type: "message", message: message.name, after: "0 seconds" } as const;
      const line = connect(step.blueprint, id, on, step.id);
      const { branches } = line.blueprint.transitions.find((one) => one.id === line.id)!;
      expectQuestion(line.blueprint);
      return updateTransition(line.blueprint, line.id, {
        branches: splitBranch(line.blueprint, branches, 0),
      });
    });
  const addTimer = () =>
    editDraft((blueprint) => {
      const { name: message, blueprint: told } = addMessage(blueprint, "TIME_PASSED");
      const line = connect(told, id, { type: "message", message, after: "2 days" }, id);
      expectWords(line.id);
      return line.blueprint;
    });
  const addWork = () =>
    editDraft((blueprint) => {
      const work = addProgram(blueprint, "SomethingAutomatic");
      const answer = addMessage(work.blueprint, "IT_HAS_AN_ANSWER");
      const answering = updateProgram(answer.blueprint, work.name, { emits: [answer.name] });
      const running = setProgramOf(answering, id, work.name);
      const wire = (blueprint: Blueprint, tag: string) =>
        connect(blueprint, id, findTrigger(blueprint, id, tag), id).blueprint;
      return wire(wire(running, answer.name), `${work.name}.Stopped`);
    });
  const addSaying = () =>
    program &&
    editDraft((blueprint) => {
      const answer = addMessage(blueprint, "IT_HAS_AN_ANSWER");
      const said = updateProgram(answer.blueprint, program.name, {
        emits: [...program.emits, answer.name],
      });
      return connect(said, id, findTrigger(said, id, answer.name), id).blueprint;
    });
  const isMissing =
    program &&
    getPins(blueprint, state, false).programs.length > 0 &&
    !own.some(({ on }) => getTag(on) === `${program.name}.Stopped`);

  return (
    <section className="rounded border p-2" style={{ borderColor: "#dde3ea", background: "#fff" }}>
      <header className="flex items-center gap-1.5">
        {isStart ? (
          <span
            className="rounded-full px-1.5"
            style={{ background: "#1f9d55", color: "#fff", fontSize: 11 }}
          >
            start
          </span>
        ) : null}
        <Words
          label="Name of the step"
          isTitle
          of={id}
          value={toTitle(name)}
          onFinish={(words) =>
            editDraft((blueprint) => updateState(blueprint, id, { name: toName(words) }))
          }
        />
        {isEnd(blueprint, id) ? (
          <span style={{ color: "#7b8794", fontSize: 12 }}>the end</span>
        ) : null}
        {isStart ? null : (
          <span className="ml-auto">
            <Small
              label={`Remove ${toTitle(name)}`}
              onClick={() => editDraft((blueprint) => removeState(blueprint, id))}
            >
              ×
            </Small>
          </span>
        )}
      </header>
      <textarea
        key={state.description}
        aria-label={`Comment on ${toTitle(name)}`}
        placeholder="a comment"
        rows={1}
        defaultValue={state.description}
        className="field-sizing-content block w-full resize-none rounded px-1 hover:bg-[#eef2f6] focus:bg-[#eef2f6]"
        style={{ color: "#616e7c", fontSize: 12 }}
        onBlur={({ target }) => {
          const words = target.value.trim();
          if (words !== (state.description ?? ""))
            editDraft((blueprint) => describeState(blueprint, id, words));
        }}
      />
      {isStart && needs.length === 0 ? null : (
        <DataList
          title="needs"
          add="+ what has to be there"
          fields={needs}
          missing={missing}
          onChange={(needs) => editDraft((blueprint) => setNeeds(blueprint, id, needs))}
        />
      )}
      {others.length > 0 ? (
        <p className="px-1" style={{ color: "#52606d", fontSize: 12 }}>
          {needs.length > 0 ? "also has" : "has"} {others.map(toLabel).join(", ")}
        </p>
      ) : null}
      {program ? (
        <div className="my-1 rounded px-1 pb-1" style={{ background: "#eefaf6" }}>
          <div className="flex items-center" style={{ color: "#0f7a64" }}>
            ⚙
            <Words
              label="What runs here"
              color="#0f7a64"
              value={toWords(program.name)}
              onFinish={(words) =>
                editDraft((blueprint) =>
                  updateProgram(blueprint, program.name, { name: toName(words) }),
                )
              }
            />
            <span className="ml-auto">
              <Small
                label="Remove this work"
                onClick={() => editDraft((blueprint) => removeWork(blueprint, id, program.name))}
              >
                ×
              </Small>
            </span>
          </div>
          <div className="pl-4">
            <DataPicker
              title="gets"
              offered={state.fields}
              picked={program.input.map(({ name }) => name)}
              onChange={(names) =>
                editDraft((blueprint) =>
                  updateProgram(blueprint, program.name, {
                    input: state.fields.filter(({ name }) => names.includes(name)),
                  }),
                )
              }
            />
            {own
              .filter(isOf)
              .toSorted((a, b) => Number(a.on.type === "stop") - Number(b.on.type === "stop"))
              .map((transition) => (
                <Line key={transition.id} blueprint={blueprint} transition={transition} />
              ))}
            <Small onClick={addSaying}>+ another answer</Small>
            {isMissing ? (
              <Small
                onClick={() =>
                  editDraft(
                    (blueprint) =>
                      connect(
                        blueprint,
                        id,
                        findTrigger(blueprint, id, `${program.name}.Stopped`),
                        id,
                      ).blueprint,
                  )
                }
              >
                + if it goes wrong
              </Small>
            ) : null}
          </div>
        </div>
      ) : null}
      {own
        .filter((one) => !isOf(one))
        .map((transition) => (
          <Line key={transition.id} blueprint={blueprint} transition={transition} />
        ))}
      <footer className="flex flex-wrap">
        <Small onClick={addBefore}>+ a step before</Small>
        <Small onClick={addLine}>+ something happens</Small>
        <Small onClick={addTimer}>+ some time passes</Small>
        {program || !isReached ? null : (
          <Small onClick={addWork}>+ something done automatically</Small>
        )}
        {own.some(({ on }) => isAtOnce(on)) ? null : (
          <Small onClick={addQuestion}>+ a question, asked right away</Small>
        )}
      </footer>
    </section>
  );
}

/** The chart as sentences to write, next to its drawing. */
export function WriteView({ blueprint }: { readonly blueprint: Blueprint }) {
  return (
    <div className="grid content-start gap-2 p-3">
      {blueprint.states.map((state) => (
        <Step key={state.id} blueprint={blueprint} state={state} />
      ))}
      <span>
        <Small onClick={() => editDraft((blueprint) => addState(blueprint, null).blueprint)}>
          + another step
        </Small>
      </span>
    </div>
  );
}
