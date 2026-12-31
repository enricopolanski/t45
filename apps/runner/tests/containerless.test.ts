import { NodeServices } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, layer } from "@effect/vitest";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { AttachmentId } from "@t45/contracts/models/Attachment";
import { ExecutionFailed } from "@t45/contracts/resources/Runner";
import { Effect, Layer, Redacted, Stream } from "effect";
import { FetchHttpClient } from "effect/http";

import { makeExecutions, Sandboxes } from "../src/ExecutionOrchestrator.ts";
import * as OpenCodeWorkerd from "../src/OpenCodeWorkerd.ts";
import { workerdsOf } from "./runs.testkit.ts";

const id = AttachmentId.make("00000000-0000-4000-8000-000000000001.xlsx");
const attachment = {
  type: "file" as const,
  id,
  name: "prices.xlsx",
  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  sizeBytes: 1,
};

layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom, FetchHttpClient.layer))(
  "a run without a container",
  (it) => {
    it.effect("has its own OpenCode process, and fails on a file that no model reads", () =>
      Effect.gen(function* () {
        const sandboxes = yield* OpenCodeWorkerd.make;
        const { execute } = yield* makeExecutions.pipe(
          Effect.provideService(Sandboxes, {
            start: (request, agent) =>
              sandboxes
                .start(request, agent)
                .pipe(
                  Effect.tap(() => Effect.sync(() => assert.lengthOf(workerdsOf(process.pid), 1))),
                ),
          }),
        );
        const failure = yield* execute({
          agent: {
            instructions: "",
            model: "openai/gpt-6.1-terra",
            permissions: { network: "provider" },
            isContainerless: true,
            capabilities: [],
            files: {},
            skills: [],
          },
          serverUrl: "http://localhost",
          context: {},
          toolToken: Redacted.make("secret-tool-token"),
          providerKey: Redacted.make("secret-provider-key"),
          rootId: Session.ID.make("ses_root"),
          title: "",
          summarizerGoal: null,
          allowQuestions: false,
          disk: null,
          files: { [`attachments/${id}`]: new Uint8Array([1]) },
          messages: [
            {
              id: SessionMessage.ID.make("msg_input"),
              text: "Read this.",
              metadata: { t45: { text: "Read this.", attachments: [attachment] } },
            },
          ],
        }).pipe(Stream.runDrain, Effect.flip);
        assert.deepStrictEqual(
          failure,
          new ExecutionFailed({
            reason:
              'Without a container, an agent reads only PDFs, images and text files, not "prices.xlsx".',
          }),
        );
        assert.lengthOf(workerdsOf(process.pid), 0);
      }),
    );
  },
);
