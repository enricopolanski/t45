import type { Model, OpenCode, Session, SessionMessage } from "@opencode/client/effect";
import { ReportTranslations } from "@t45/contracts/models/Chat";
import { TrimmedNonEmptyString } from "@t45/contracts/models/primitives";
import { type ExecutionUpdate, isSettled } from "@t45/contracts/resources/Runner";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

type OpencodeClient = Effect.Success<ReturnType<typeof OpenCode.make>>;

/** Marks the summarizer's session, so no execution of the chat, now or later, shows it. */
const SUMMARIZER_KEY = "t45Summarizer";

export const isSummarizerSession = (info: Session.Info) => info.metadata?.[SUMMARIZER_KEY] === true;

/** How much of a step's input or text the summarizer reads. */
const STEP_CHARS = 400;

const Update = Schema.fromJsonString(
  Schema.Struct({ en: TrimmedNonEmptyString, ...ReportTranslations.fields }),
);
const decodeUpdate = Schema.decodeUnknownOption(Update);

const clip = (text: string) => (text.length > STEP_CHARS ? `${text.slice(0, STEP_CHARS)}…` : text);

const instructions = (goal: string) =>
  [
    "You tell people who are not technical what an AI agent is doing right now on a piece of work. This is what the work is for, as they read it:",
    goal,
    'I will send you the agent\'s latest steps, as they happen. After each batch, answer with only a JSON object, without a code fence: {"en": "…", "de": "…", "it": "…"}, one short sentence in English, German and Italian saying what the agent is doing now, in plain words, such as "It\'s reading the supplier\'s offer.", "It\'s removing the background from the product photo." or "It\'s checking the technical data against the datasheet."',
    "Never mention tools, file paths, code, ids or JSON, and don't repeat your last sentence: say what is new. You have no tools.",
  ].join("\n\n");

/** The steps a settled message of the agent holds: its task too, so a run is told from its start. */
const stepsOf = (message: SessionMessage.Info) => {
  if (message.type === "user") return [`The agent was given this task: ${clip(message.text)}`];
  if (message.type !== "assistant") return [];
  return message.content.flatMap((part) => {
    if (part.type === "text") {
      const text = part.text.trim();
      return text === "" ? [] : [`The agent wrote: ${clip(text)}`];
    }
    if (part.type !== "tool") return [];
    if (part.state.status !== "completed" && part.state.status !== "error") return [];
    const failed = part.state.status === "error" ? " (it failed)" : "";
    return [`The agent used ${part.name}${failed}: ${clip(JSON.stringify(part.state.input))}`];
  });
};

/**
 * A second session in the run's OpenCode, with no tools, that turns the agent's steps into one
 * plain sentence in each language T45 speaks, as they happen. It keeps its own updates in its
 * conversation, so it reads each step once. Its failures never touch the run.
 *
 * Its session is made once the agent's first turn is under way: made while that turn starts, a
 * fresh OpenCode can leave the turn without its MCP tools.
 */
export const makeSummarizer = Effect.fnUntraced(function* (
  client: OpencodeClient,
  model: Model.Ref,
  goal: string,
  emit: (event: ExecutionUpdate) => Effect.Effect<void>,
) {
  const sessionIds = new Set<string>();
  const steps = yield* Queue.unbounded<string>();
  /** The agent's settled messages it already read. */
  const settled = new Set<string>();
  const hasAgentAnswered = yield* Deferred.make<void>();

  const lastAnswer = Effect.fnUntraced(function* (sessionID: Session.Info["id"]) {
    const { data } = yield* client.message.list({ sessionID, order: "desc", limit: 5 });
    const answer = data.find((message) => message.type === "assistant");
    if (answer?.type !== "assistant") return null;
    return answer.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("")
      .trim()
      .replace(/^```(?:json)?\s*|\s*```$/gu, "");
  });

  const run = Effect.gen(function* () {
    yield* Deferred.await(hasAgentAnswered);
    const { id: sessionID } = yield* client.session.create({
      title: "Summarizer",
      model,
      metadata: { [SUMMARIZER_KEY]: true },
      // No tool at all: it only writes the sentences the runner reads.
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    });
    sessionIds.add(sessionID);
    let intro = `${instructions(goal)}\n\n`;
    while (true) {
      const batch = [yield* Queue.take(steps), ...(yield* Queue.clear(steps))];
      yield* client.session.prompt({
        sessionID,
        text: `${intro}The agent's latest steps:\n${batch.map((step) => `- ${step}`).join("\n")}`,
        delivery: "queue",
      });
      intro = "";
      yield* client.session.wait({ sessionID });
      const update = decodeUpdate((yield* lastAnswer(sessionID)) ?? "");
      if (update._tag === "None") continue;
      const { en, de, it } = update.value;
      yield* emit({ _tag: "progress", message: en, translations: { de, it } });
    }
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("The summarizer stopped", cause)));

  return {
    /** Whether the session is one of the summarizer's own. */
    isOwn: (sessionId: string) => sessionIds.has(sessionId),
    /** Hands it the steps of the agent's messages that settled since it last looked. */
    observe: (messages: ReadonlyArray<SessionMessage.Info>) =>
      Effect.gen(function* () {
        for (const message of messages) {
          if (message.type === "assistant") yield* Deferred.succeed(hasAgentAnswered, undefined);
          if (settled.has(message.id) || !isSettled(message)) continue;
          settled.add(message.id);
          yield* Queue.offerAll(steps, stepsOf(message));
        }
      }),
    run,
  };
});
