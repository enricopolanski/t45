import * as Schema from "effect/Schema";

import { StringId, AttachmentId, NonNegativeInt, TrimmedNonEmptyString } from "./primitives.ts";

export const MESSAGE_MAX_ATTACHMENTS = 100;
export const ATTACHMENT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_MAX_FILE_BYTES = 50 * 1024 * 1024;
/**
 * A message's or question response's attachments together: a file's own limit, so any file can go
 * alone, with room left in the runner's request for the agent's setup.
 */
export const MESSAGE_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const ATTACHMENT_IMAGE_MIME_TYPES = [
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
const ATTACHMENT_IMAGE_MIME_TYPE_SET = new Set<string>(ATTACHMENT_IMAGE_MIME_TYPES);

/** Whether a pasted or picked image mime type can be sent on a provider turn. */
export function isAttachmentImageMimeType(mimeType: string): boolean {
  return ATTACHMENT_IMAGE_MIME_TYPE_SET.has(mimeType.toLowerCase());
}

export { AttachmentId } from "./primitives.ts";

/** Stable identity of an attachment's inline references, chosen before upload. */
export const ChatContextId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z0-9_-]+$/i),
).pipe(Schema.brand("ChatContextId"));
export type ChatContextId = typeof ChatContextId.Type;

export const ChatContextKind = Schema.Literals(["image", "file"]);
export type ChatContextKind = typeof ChatContextKind.Type;

export const ChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  id: AttachmentId,
  contextId: Schema.optional(ChatContextId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(ATTACHMENT_MAX_IMAGE_BYTES)),
});
export type ChatImageAttachment = typeof ChatImageAttachment.Type;

export const ChatFileAttachment = Schema.Struct({
  type: Schema.Literal("file"),
  id: AttachmentId,
  contextId: Schema.optional(ChatContextId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  sizeBytes: NonNegativeInt.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(ATTACHMENT_MAX_FILE_BYTES),
  ),
});
export type ChatFileAttachment = typeof ChatFileAttachment.Type;

export const ChatAttachment = Schema.Union([ChatImageAttachment, ChatFileAttachment]);
export type ChatAttachment = typeof ChatAttachment.Type;

export function limitRefusal(
  attachments: ReadonlyArray<Pick<ChatAttachment, "sizeBytes">>,
): "too_many_files" | "attachments_too_large" | null {
  if (attachments.length > MESSAGE_MAX_ATTACHMENTS) return "too_many_files";
  const bytes = attachments.reduce((total, attachment) => total + attachment.sizeBytes, 0);
  return bytes > MESSAGE_MAX_ATTACHMENT_BYTES ? "attachments_too_large" : null;
}

export class Attachment extends Schema.Opaque<Attachment>()(
  Schema.Struct({
    id: AttachmentId,
    name: TrimmedNonEmptyString,
    mimeType: TrimmedNonEmptyString,
    sizeBytes: NonNegativeInt,
    uploader: TrimmedNonEmptyString,
    /** The step it was uploaded to; null for a chat's or a collection's attachment. */
    stepId: Schema.NullOr(StringId),
    /** The collection whose record holds it in a file field. */
    collectionId: Schema.NullOr(StringId),
    fieldKey: Schema.NullOr(TrimmedNonEmptyString),
    createdAt: Schema.DateTimeUtcFromString,
  }),
) {}
