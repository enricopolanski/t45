// @effect-diagnostics nodeBuiltinImport:off - File tools exist only where there is a working folder.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { ATTACHMENT_MAX_FILE_BYTES } from "@t45/contracts/models/Attachment";
import { AttachmentUploadResult } from "@t45/contracts/resources/Attachments";
import * as Schema from "effect/Schema";
import { makeOperations, refuse, type ToolEnvironment } from "../tool-host.ts";

const decodeUploadResult = Schema.decodeUnknownSync(AttachmentUploadResult);

/** The working folder's file at `path`, refused when it lies outside the folder. */
export const resolveInWorkingFolder = async (path: string) => {
  const file = await NodeFSP.realpath(NodePath.resolve(path));
  const root = await NodeFSP.realpath(process.cwd());
  if (!file.startsWith(`${root}${NodePath.sep}`))
    refuse("The file must be in your working folder.");
  return file;
};

/** Uploads a file of the working folder as an attachment of the caller, answering its id. */
export const makeUploadFile = (environment: ToolEnvironment) => {
  const { apiHeaders, apiUrl } = makeOperations(environment);
  return async (path: string) => {
    const file = await resolveInWorkingFolder(path);
    const stat = await NodeFSP.stat(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > ATTACHMENT_MAX_FILE_BYTES)
      refuse(`Upload a file of at most ${ATTACHMENT_MAX_FILE_BYTES / 1024 / 1024} MB.`);
    const params = new URLSearchParams({
      type: "file",
      name: NodePath.basename(file),
      mimeType: "application/octet-stream",
    });
    const response = await environment.fetch(apiUrl(`/api/attachments?${params}`), {
      method: "POST",
      headers: apiHeaders,
      body: await NodeFSP.readFile(file),
    });
    if (!response.ok) refuse(await response.text());
    return decodeUploadResult(await response.json()).attachmentId;
  };
};
