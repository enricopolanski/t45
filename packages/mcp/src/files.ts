// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Moves files between this machine and the server.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { Tool } from "@t45/capabilities/tool-host";
import { refuse } from "@t45/capabilities/mcp-stdio";
import { isAttachmentImageMimeType } from "@t45/contracts/models/Attachment";
import {
  ATTACHMENT_ROUTE_PREFIX,
  AttachmentUploadResult,
} from "@t45/contracts/resources/Attachments";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Mime } from "effect/http";

import { serverHeaders, serverUrl } from "./server.ts";

const Upload = Schema.Struct({ path: Schema.String });
const Download = Schema.Struct({ attachmentId: Schema.String, path: Schema.String });
const decodeUploaded = Schema.decodeUnknownSync(AttachmentUploadResult);

const explain = (error: unknown) => (error instanceof Error ? error.message : String(error));

const upload = async ({ path }: typeof Upload.Type) => {
  const bytes = await NodeFSP.readFile(path).catch((error: unknown) => refuse(explain(error)));
  const name = NodePath.basename(path);
  const mimeType = Option.getOrElse(Mime.getType(path), () => "application/octet-stream");
  const type = isAttachmentImageMimeType(mimeType) ? "image" : "file";
  const query = new URLSearchParams({ type, name, mimeType });
  const response = await fetch(serverUrl(`${ATTACHMENT_ROUTE_PREFIX}?${query}`), {
    method: "POST",
    headers: serverHeaders(),
    body: bytes,
  });
  if (!response.ok) refuse(`${response.status}: ${await response.text()}`);
  const { attachmentId } = decodeUploaded(await response.json());
  return JSON.stringify({ type, id: attachmentId, name, mimeType, sizeBytes: bytes.length });
};

const download = async ({ attachmentId, path }: typeof Download.Type) => {
  const response = await fetch(
    serverUrl(`${ATTACHMENT_ROUTE_PREFIX}/${encodeURIComponent(attachmentId)}`),
    { headers: serverHeaders() },
  );
  if (!response.ok) refuse(`${response.status}: ${await response.text()}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  // `wx`: a download never replaces a file.
  await NodeFSP.writeFile(path, bytes, { flag: "wx" }).catch((error: unknown) =>
    refuse(explain(error)),
  );
  return `Saved ${bytes.length} bytes to ${path}.`;
};

const fileTool = <S extends Schema.ConstraintDecoder<unknown>>(
  name: string,
  description: string,
  input: S,
  run: (input: S["Type"]) => Promise<string>,
): Tool => {
  const decode = Schema.decodeUnknownSync(input);
  return {
    name,
    description,
    inputSchema: Schema.toJsonSchemaDocument(input).schema,
    call: (args) => {
      let decoded: S["Type"];
      try {
        decoded = decode(args);
      } catch (error) {
        return refuse(explain(error));
      }
      return run(decoded);
    },
  };
};

/** What the web app does with files outside its operations. */
export const fileTools: ReadonlyArray<Tool> = [
  fileTool(
    "files_upload",
    "Uploads a file from this machine. Answers with the attachment as chats_send takes it in `attachments`; its `id` is the `attachmentId` other operations take.",
    Upload,
    upload,
  ),
  fileTool(
    "files_download",
    "Saves an attachment to a new file on this machine.",
    Download,
    download,
  ),
];
