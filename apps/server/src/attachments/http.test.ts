// @effect-diagnostics nodeBuiltinImport:off

import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { type Attachment, type ChatAttachment } from "@t45/contracts/models/Attachment";
import { ATTACHMENT_ROUTE_PREFIX } from "@t45/contracts/resources/Attachments";
import { AuthSessionId } from "@t45/contracts/auth/Authorization";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpRouter } from "effect/http";

import { UserService } from "../org/UserService.ts";
import { SessionInvalidError } from "../auth/Authentication.ts";
import { SESSION_COOKIE_NAME } from "../auth/http.ts";
import * as Fixture from "../chats/Chats.testkit.ts";
import * as CollectionRecordRepository from "../collections/CollectionRecordRepository.ts";
import * as CollectionRepository from "../collections/CollectionRepository.ts";
import * as DataTypeRepository from "../automations/DataTypeRepository.ts";
import * as CollectionService from "../collections/CollectionService.ts";
import * as ServerConfig from "../config.ts";
import * as AttachmentRepository from "./AttachmentRepository.ts";
import * as Attachments from "./Attachments.testkit.ts";
import * as AttachmentsHttp from "./http.ts";
import { attachmentResponseHeaders, downloadContentDisposition } from "./http.ts";

const layerFileResponse = Layer.mergeAll(
  NodeHttpPlatform.layer,
  NodeServices.layer,
  NodeCrypto.layer,
);

const download = (mimeType: string) =>
  attachmentResponseHeaders({
    id: "00000000-0000-4000-8000-000000000001.pdf",
    name: "Q3 report.pdf",
    mimeType,
  });

const sentFile = (file: Attachment): ChatAttachment => ({
  type: "file",
  id: file.id,
  name: file.name,
  mimeType: file.mimeType,
  sizeBytes: file.sizeBytes,
});

describe("attachmentResponseHeaders", () => {
  it("serves inline images as the image type of their extension, without document policy", () => {
    expect(
      attachmentResponseHeaders({
        id: "00000000-0000-4000-8000-000000000002.png",
        name: "diagram.png",
        mimeType: "text/html",
      }),
    ).toEqual({
      "Cache-Control": "private, no-cache",
      "Content-Type": "image/png",
      "X-Content-Type-Options": "nosniff",
    });
  });

  it("downloads other files under their name and mime type without executing them", () => {
    expect(download("application/pdf")).toMatchObject({
      "Content-Disposition": 'attachment; filename="Q3 report.pdf"',
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": "application/pdf",
    });
  });

  it("keeps renderable mime types as octet-stream downloads", () => {
    for (const mimeType of [
      "text/html",
      "text/xml",
      "image/svg+xml",
      "application/xhtml+xml",
      "application/rss+xml",
      "APPLICATION/XML",
      "IMAGE/SVG+XML",
      "application/xml-dtd",
      "application/xml-external-parsed-entity",
      "not a mime",
    ]) {
      expect(download(mimeType)).toHaveProperty("Content-Type", "application/octet-stream");
    }
  });

  it("preserves official Office Open XML mime types", () => {
    for (const mimeType of [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ]) {
      expect(download(mimeType)).toHaveProperty("Content-Type", mimeType);
    }
  });
});

describe("downloadContentDisposition", () => {
  it("quotes plain names and strips quotes and control characters", () => {
    expect(downloadContentDisposition("report.pdf")).toBe('attachment; filename="report.pdf"');
    expect(downloadContentDisposition('we"ird\n.pdf')).toBe('attachment; filename="we_ird_.pdf"');
  });

  it("adds an RFC 5987 encoded name for non-ASCII filenames", () => {
    expect(downloadContentDisposition("répört.pdf")).toBe(
      `attachment; filename="r_p_rt.pdf"; filename*=UTF-8''r%C3%A9p%C3%B6rt.pdf`,
    );
    expect(downloadContentDisposition("résumé'(*).pdf")).toBe(
      `attachment; filename="r_sum_'(*).pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%27%28%2A%29.pdf`,
    );
  });

  it("does not throw on unpaired surrogates in the filename", () => {
    expect(downloadContentDisposition("bad\ud800name.pdf")).toBe(
      `attachment; filename="bad_name.pdf"; filename*=UTF-8''bad%EF%BF%BDname.pdf`,
    );
  });
});

describe("attachment routes", () => {
  // The session cookie names whether the test session is an approved member or awaits approval.
  const layerAuth = Layer.mock(UserService)({
    authenticate: (token) =>
      ["member", "pending", "other", "admin"].includes(token)
        ? Effect.succeed({
            avatar: { kind: "initial", color: "slate" },

            sessionId: AuthSessionId.make("session-1"),
            userId: token === "other" ? "user-2" : token === "admin" ? "admin01" : "user-1",
            role: token === "admin" ? "admin" : "member",
            state: token === "pending" ? "pending" : "active",
            locale: null,
            expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
          })
        : Effect.fail(new SessionInvalidError({})),
  });
  const layerContext = layerAuth.pipe(
    Layer.provideMerge(
      CollectionService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            CollectionRepository.layer,
            CollectionRecordRepository.layer,
            DataTypeRepository.layer,
          ),
        ),
      ),
    ),
    Layer.provideMerge(Fixture.layer),
    Layer.provideMerge(layerFileResponse),
  );

  type RequestOptions = { method?: string; body?: string; session?: string };

  const withSeededRoutes = <S, E, A>(
    seed: Effect.Effect<S, E, Layer.Success<typeof layerContext>>,
    use: (input: {
      readonly attachmentsDir: string;
      readonly seeded: S;
      readonly request: (path: string, init?: RequestOptions) => Promise<Response>;
    }) => Promise<A>,
  ) =>
    Effect.gen(function* () {
      // Route handlers read these per request, like the server provides them.
      const requestContext = yield* Layer.build(layerContext);
      const attachmentsDir = yield* ServerConfig.attachmentsDir.pipe(
        Effect.provideContext(requestContext),
      );
      const seeded = yield* seed.pipe(Effect.provideContext(requestContext));
      const layerApp = AttachmentsHttp.layer.pipe(Layer.provide(layerFileResponse));
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(layerApp, { disableLogger: true })),
        ({ handler }) =>
          Effect.promise(() =>
            use({
              attachmentsDir,
              seeded,
              request: (path, { session, ...init }: RequestOptions = {}) =>
                handler(
                  new Request(`http://127.0.0.1${path}`, {
                    ...init,
                    headers: {
                      ...(session ? { cookie: `${SESSION_COOKIE_NAME}=${session}` } : {}),
                      // Browsers send the length of a file body; a web Request leaves it out.
                      ...(typeof init.body === "string"
                        ? { "content-length": String(new TextEncoder().encode(init.body).length) }
                        : {}),
                    },
                  }),
                  requestContext,
                ),
            }),
          ),
        ({ dispose }) => Effect.promise(dispose),
      );
    }).pipe(Effect.scoped);

  const withRoutes = <A>(
    use: (input: {
      readonly attachmentsDir: string;
      readonly request: (path: string, init?: RequestOptions) => Promise<Response>;
    }) => Promise<A>,
  ) => withSeededRoutes(Effect.void, use);

  const upload = (type: "image" | "file", name: string, mimeType: string) =>
    `${ATTACHMENT_ROUTE_PREFIX}?${new URLSearchParams({ type, name, mimeType })}`;

  it.effect("stores an upload and serves it back to a member", () =>
    withRoutes(async ({ request }) => {
      const uploaded = await request(upload("file", "notes.txt", "text/plain"), {
        method: "POST",
        session: "member",
        body: "hello",
      });
      expect(uploaded.status).toBe(201);
      const { attachmentId } = (await uploaded.json()) as { attachmentId: string };
      expect(attachmentId).toMatch(/^[0-9a-f-]{36}\.txt$/);

      const fetched = await request(`${ATTACHMENT_ROUTE_PREFIX}/${attachmentId}/notes.txt`, {
        session: "member",
      });
      expect(fetched.status).toBe(200);
      expect(fetched.headers.get("content-type")).toBe("text/plain");
      expect(fetched.headers.get("content-length")).toBe("5");
      expect(fetched.headers.get("content-disposition")).toBe('attachment; filename="notes.txt"');
      expect(await fetched.text()).toBe("hello");

      const head = await request(`${ATTACHMENT_ROUTE_PREFIX}/${attachmentId}/notes.txt`, {
        method: "HEAD",
        session: "member",
      });
      expect(head.status).toBe(200);

      const image = await request(upload("image", "a.png", "image/png"), {
        method: "POST",
        session: "member",
        body: "png",
      });
      const { attachmentId: imageId } = (await image.json()) as { attachmentId: string };
      const shown = await request(`${ATTACHMENT_ROUTE_PREFIX}/${imageId}/a.png`, {
        session: "member",
      });
      expect(shown.headers.get("content-type")).toBe("image/png");
      expect(await shown.text()).toBe("png");
    }),
  );

  it.effect("keeps an upload private from other members and administrators even with its URL", () =>
    withRoutes(async ({ request }) => {
      const uploaded = await request(upload("file", "private.txt", "text/plain"), {
        method: "POST",
        session: "member",
        body: "private",
      });
      const { attachmentId } = (await uploaded.json()) as { attachmentId: string };
      const path = `${ATTACHMENT_ROUTE_PREFIX}/${attachmentId}/private.txt`;
      expect((await request(path, { session: "other" })).status).toBe(404);
      expect((await request(path, { session: "admin" })).status).toBe(404);
      expect(await (await request(path, { session: "member" })).text()).toBe("private");
    }),
  );

  it.effect("serves a file sent to a chat to whoever may open the chat", () =>
    withSeededRoutes(
      Effect.gen(function* () {
        yield* Fixture.addUser("user-1");
        const agentId = yield* Fixture.addAgent("Clerk");
        const chatId = yield* Fixture.seedChat({
          id: Fixture.testChatId(1),
          ownerUserId: "user-1",
          agentId,
        });
        const files = yield* AttachmentRepository.AttachmentRepository;
        const sent = yield* files.upload(
          { type: "file", name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 },
          "user-1",
          Stream.succeed(new TextEncoder().encode("hello")),
        );
        yield* files.bindToChat(chatId, [sentFile(sent)], "user-1");
        return sent;
      }),
      async ({ request, seeded }) => {
        const path = `${ATTACHMENT_ROUTE_PREFIX}/${seeded.id}/notes.txt`;
        expect(await (await request(path, { session: "member" })).text()).toBe("hello");
        expect((await request(path, { session: "other" })).status).toBe(404);
        expect((await request(path, { session: "admin" })).status).toBe(404);
      },
    ),
  );

  it.effect("serves a step's file sent to an automation chat to the step's members alone", () =>
    withSeededRoutes(
      Effect.gen(function* () {
        yield* Fixture.addUser("admin01", "admin");
        const member = yield* Fixture.addUser("user-1");
        const step = yield* Attachments.seedStep("ticket-1", member);
        const files = yield* AttachmentRepository.AttachmentRepository;
        const stored = yield* files.upload(
          { type: "file", name: "w2.pdf", mimeType: "application/pdf", sizeBytes: 2 },
          member,
          Stream.succeed(new TextEncoder().encode("w2")),
        );
        const claimed = yield* files.claimForStep({
          id: stored.id,
          actor: member,
          ...step,
          fieldKey: null,
        });
        if (claimed === null) return yield* Effect.die("The step did not take its file.");
        const chatId = yield* Fixture.seedChat({
          id: Fixture.testChatId(1),
          ownerUserId: null,
          agentId: yield* Fixture.addAgent("Clerk"),
          stepId: step.stepId,
        });
        yield* files.bindToChat(chatId, [sentFile(claimed)], null);
        return claimed;
      }),
      async ({ request, seeded }) => {
        const path = `${ATTACHMENT_ROUTE_PREFIX}/${seeded.id}/w2.pdf`;
        expect(await (await request(path, { session: "member" })).text()).toBe("w2");
        // An organization admin who isn't a member of the step reads nothing of it.
        expect((await request(path, { session: "admin" })).status).toBe(404);
        expect((await request(path, { session: "other" })).status).toBe(404);
      },
    ),
  );

  it.effect("refuses requests without a session or from a registration awaiting approval", () =>
    withRoutes(async ({ attachmentsDir, request }) => {
      const attachmentId = "00000000-0000-4000-8000-000000000001.png";
      await NodeFSP.mkdir(attachmentsDir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(attachmentsDir, attachmentId), "png");

      const anonymousRead = await request(`${ATTACHMENT_ROUTE_PREFIX}/${attachmentId}/a.png`);
      expect(anonymousRead.status).toBe(401);
      expect(await anonymousRead.json()).toEqual({ error: "unauthenticated" });
      const anonymousUpload = await request(upload("image", "a.png", "image/png"), {
        method: "POST",
        body: "png",
      });
      expect(anonymousUpload.status).toBe(401);
      expect(await anonymousUpload.json()).toEqual({ error: "unauthenticated" });
      const pendingRead = await request(`${ATTACHMENT_ROUTE_PREFIX}/${attachmentId}/a.png`, {
        session: "pending",
      });
      expect(pendingRead.status).toBe(403);
      expect(await pendingRead.json()).toEqual({ error: "inactive" });
      const pendingUpload = await request(upload("image", "a.png", "image/png"), {
        method: "POST",
        session: "pending",
        body: "png",
      });
      expect(pendingUpload.status).toBe(403);
      expect(await pendingUpload.json()).toEqual({ error: "inactive" });
      expect(await NodeFSP.readdir(attachmentsDir)).toEqual([attachmentId]);
    }),
  );

  it.effect("answers 404 for attachments that do not exist", () =>
    withRoutes(async ({ request }) => {
      const missing = await request(
        `${ATTACHMENT_ROUTE_PREFIX}/00000000-0000-4000-8000-000000000009.png/a.png`,
        { method: "HEAD", session: "member" },
      );
      expect(missing.status).toBe(404);
    }),
  );

  it.effect("rejects uploads outside the attachment limits", () =>
    withRoutes(async ({ request }) => {
      const unsupportedImage = await request(upload("image", "diagram.svg", "image/svg+xml"), {
        method: "POST",
        session: "member",
        body: "<svg/>",
      });
      expect(unsupportedImage.status).toBe(400);
      const empty = await request(upload("file", "empty.txt", "text/plain"), {
        method: "POST",
        session: "member",
        body: "",
      });
      expect(empty.status).toBe(400);
    }),
  );
});
