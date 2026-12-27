import { type Attachment } from "@t45/contracts/models/Attachment";
import {
  ATTACHMENT_ROUTE_PREFIX,
  AttachmentUploadInput,
  type AttachmentUploadResult,
} from "@t45/contracts/resources/Attachments";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse, Mime } from "effect/http";

import { makeActiveActor } from "../auth/Authentication.ts";
import { actor } from "../auth/http.ts";
import { ChartRuns } from "../automations/ChartRuns.ts";
import { ChatService } from "../chats/ChatService.ts";
import { CollectionService } from "../collections/CollectionService.ts";
import { WorkflowService } from "../workflows/WorkflowService.ts";
import {
  AttachmentRepository,
  attachmentIsInlineImage,
  isAttachmentId,
} from "./AttachmentRepository.ts";

// Types a browser may render as a document if a proxy strips the disposition
// header. Downloads of these fall back to octet-stream.
const DOWNLOAD_MIME_TYPE_PATTERN = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/;
const isSafeDownloadMimeType = (mimeType: string): boolean =>
  DOWNLOAD_MIME_TYPE_PATTERN.test(mimeType) &&
  !/(?:^text\/html$|\/xml(?:$|-)|\+xml$)/i.test(mimeType.trim().toLowerCase());

/** RFC 6266 disposition with an ASCII fallback name plus a UTF-8 `filename*`. */
export function downloadContentDisposition(fileName: string): string {
  // toWellFormed: encodeURIComponent throws URIError on unpaired surrogates.
  const sanitized = fileName.toWellFormed().replace(/[\p{Cc}"\\]/gu, "_");
  const asciiFallback = sanitized.replace(/[^\u0020-\u007e]/g, "_");
  const needsExtended = asciiFallback !== sanitized;
  const extendedName = encodeURIComponent(sanitized).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"${
    needsExtended ? `; filename*=UTF-8''${extendedName}` : ""
  }`;
}

/** Inline images render as themselves; everything else downloads inert. */
export function attachmentResponseHeaders(
  attachment: Pick<Attachment, "id" | "name" | "mimeType">,
): Record<string, string> {
  return {
    "Cache-Control": "private, no-cache",
    "X-Content-Type-Options": "nosniff",
    ...(attachmentIsInlineImage(attachment.id)
      ? { "Content-Type": Option.getOrThrow(Mime.getType(attachment.id)) }
      : {
          "Content-Disposition": downloadContentDisposition(attachment.name),
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Content-Type": isSafeDownloadMimeType(attachment.mimeType)
            ? attachment.mimeType
            : "application/octet-stream",
        }),
  };
}

const attachmentRoute = HttpRouter.add(
  "GET",
  `${ATTACHMENT_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const actorId = yield* actor;
    if (HttpServerResponse.isHttpServerResponse(actorId)) return actorId;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const suffix = url.value.pathname.slice(`${ATTACHMENT_ROUTE_PREFIX}/`.length);
    const separatorIndex = suffix.indexOf("/");
    const attachmentId = separatorIndex === -1 ? suffix : suffix.slice(0, separatorIndex);
    const notFound = HttpServerResponse.text("Not Found", { status: 404 });
    const files = yield* AttachmentRepository;
    if (!isAttachmentId(attachmentId)) return notFound;
    const attachment = yield* files.get(attachmentId);
    if (attachment === null) return notFound;

    const chats = yield* ChatService;
    const workflows = yield* WorkflowService;
    const collections = yield* CollectionService;
    const runs = yield* ChartRuns;
    const activeActor = yield* makeActiveActor;
    const readable = Effect.gen(function* () {
      const historical = yield* workflows.completedStepFileAccess(actorId, attachment.id);
      if (historical === true) return true;
      if (attachment.collectionId !== null)
        return yield* collections.canReadFile(actorId, attachment);
      const reader = yield* activeActor(actorId);
      for (const runId of yield* files.runsHolding(attachment.id))
        if (reader !== null && (yield* Effect.isSuccess(runs.getFor(reader, runId)))) return true;
      const holders = yield* files.chatsHolding(attachment.id);
      if (attachment.stepId === null && holders.length === 0) {
        return historical === null && attachment.uploader === actorId;
      }
      for (const chatId of holders) {
        if ((yield* chats.access({ userId: actorId }, chatId)) !== null) return true;
      }
      return yield* workflows.canReadStepFile(actorId, attachment);
    });
    if (!(yield* readable)) return notFound;

    const headers = attachmentResponseHeaders(attachment);
    // The browser fetches the bytes straight from the bucket; a HEAD check stays here.
    if (request.method === "GET") {
      const link = yield* files.link(attachment.id, {
        contentType: headers["Content-Type"] ?? "application/octet-stream",
        contentDisposition: headers["Content-Disposition"] ?? null,
      });
      if (link !== null) {
        return HttpServerResponse.redirect(link, {
          status: 302,
          headers: { "Cache-Control": "private, no-cache" },
        });
      }
    }
    const stored = yield* files.read(attachment.id);
    if (stored === null) return notFound;
    return HttpServerResponse.stream(stored.stream, { contentLength: stored.sizeBytes, headers });
  }),
);

const decodeAttachmentUploadInput = Schema.decodeUnknownOption(AttachmentUploadInput);

const refuse = (error: { readonly message: string }) =>
  Effect.succeed(HttpServerResponse.text(error.message, { status: 400 }));

/**
 * `POST <prefix>?type=file&name=<name>&mimeType=<mime>` with the bytes as the
 * body; `Content-Length` is the size. Answers with the new pending attachment id.
 */
const attachmentUploadRoute = HttpRouter.add(
  "POST",
  ATTACHMENT_ROUTE_PREFIX,
  Effect.gen(function* () {
    const actorId = yield* actor;
    if (HttpServerResponse.isHttpServerResponse(actorId)) return actorId;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const contentLengthHeader = request.headers["content-length"];
    const sizeBytes = Number(contentLengthHeader);
    if (contentLengthHeader === undefined || !Number.isInteger(sizeBytes)) {
      return HttpServerResponse.text("Content-Length is required.", { status: 411 });
    }
    const params = url.value.searchParams;
    const upload = decodeAttachmentUploadInput({
      type: params.get("type"),
      name: params.get("name"),
      mimeType: params.get("mimeType"),
      sizeBytes,
    });
    if (Option.isNone(upload)) {
      return HttpServerResponse.text("Unsupported attachment.", { status: 400 });
    }

    const files = yield* AttachmentRepository;
    return yield* files.upload(upload.value, actorId, request.stream).pipe(
      Effect.map((attachment) =>
        HttpServerResponse.jsonUnsafe(
          { attachmentId: attachment.id } satisfies AttachmentUploadResult,
          { status: 201 },
        ),
      ),
      Effect.catchTags({ AttachmentSizeError: refuse, AttachmentNameError: refuse }),
      Effect.orElseSucceed(() =>
        HttpServerResponse.text("The upload was cut short.", { status: 400 }),
      ),
    );
  }),
);

export const layer = Layer.mergeAll(attachmentRoute, attachmentUploadRoute);
