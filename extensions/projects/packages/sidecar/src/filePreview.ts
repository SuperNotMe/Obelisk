/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- standalone non-Effect read-only file preview */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { OutputFileContentResponse } from "@t3-projects/contracts";

import type { ProjectsDb } from "./db.ts";
import { HttpError } from "./httpError.ts";

export const MAX_PREVIEW_BYTES = 512 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

function isSensitiveRelativePath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]+/).filter((seg) => seg.length > 0);
  if (segments.length === 0) return true;
  for (const segment of segments) {
    if (segment.toLowerCase() === ".git") return true;
  }
  const base = segments[segments.length - 1]!.toLowerCase();
  if (base.startsWith(".env")) return true;
  if (base === ".npmrc" || base === ".netrc") return true;
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  if (base.startsWith("id_")) return true;
  if (base.startsWith("credentials")) return true;
  return false;
}

function isStrictlyInsideRoot(realRoot: string, targetPath: string): string | null {
  const rel = NodePath.relative(realRoot, targetPath);
  if (rel === "" || rel.startsWith("..") || NodePath.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

function assertNoSymlinkEscapeAlongPath(realRoot: string, relPath: string): void {
  const segments = relPath.split(NodePath.sep).filter((seg) => seg.length > 0);
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = NodePath.join(cursor, segments[i]!);
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new HttpError(404, "Output file not found.");
      }
      throw new HttpError(403, "Cannot access output file.");
    }
    if (stat.isSymbolicLink()) {
      throw new HttpError(403, "Symlinks are not permitted for file preview.");
    }
  }
}

export function readOutputFileContent(
  db: ProjectsDb,
  messageId: string,
  outputIndex: number,
): OutputFileContentResponse {
  if (!Number.isInteger(outputIndex) || outputIndex < 0) {
    throw new HttpError(400, "Output index must be a non-negative integer.");
  }

  const message = db.getMessage(messageId);
  if (!message) {
    throw new HttpError(404, `Message ${messageId} not found.`);
  }
  const output = message.outputs[outputIndex];
  if (!output) {
    throw new HttpError(404, `Output index ${outputIndex} not found on message ${messageId}.`);
  }
  if (output.kind !== "file") {
    throw new HttpError(400, `Only file outputs can be previewed (got kind="${output.kind}").`);
  }

  const channel = db.getChannel(message.channelId);
  if (!channel) {
    throw new HttpError(404, `Channel ${message.channelId} not found.`);
  }

  let sourceThreadId: string;
  if (message.scope === "thread" && message.threadId) {
    sourceThreadId = message.threadId;
  } else {
    const linkedIds = [...new Set((message.threadLinks ?? []).map((link) => link.threadId))];
    if (linkedIds.length !== 1) {
      throw new HttpError(
        409,
        "Cannot determine a unique source worker thread for this channel message file output.",
      );
    }
    sourceThreadId = linkedIds[0]!;
  }

  const sourceThread = db.getThread(sourceThreadId);
  if (!sourceThread || sourceThread.channelId !== channel.id) {
    throw new HttpError(
      409,
      "Source thread for this file output is not available in this channel.",
    );
  }

  let rawRoot: string;
  if (sourceThread.workspaceMode === "worktree") {
    if (!sourceThread.worktreePath || sourceThread.worktreePath.trim().length === 0) {
      throw new HttpError(409, "Worker worktree path is not available for file preview.");
    }
    rawRoot = sourceThread.worktreePath;
  } else {
    if (!channel.targetWorkspaceRoot || channel.targetWorkspaceRoot.trim().length === 0) {
      throw new HttpError(409, "Channel workspace root is not available for file preview.");
    }
    rawRoot = channel.targetWorkspaceRoot;
  }

  const ref = output.ref.trim();
  if (ref.length === 0 || ref.includes("\0")) {
    throw new HttpError(400, "Output file ref is invalid.");
  }
  if (NodePath.isAbsolute(ref) || ref.startsWith("~") || /^[A-Za-z]:[\\/]/.test(ref)) {
    throw new HttpError(403, "Absolute file paths are not permitted for file preview.");
  }

  let realRoot: string;
  try {
    realRoot = NodeFS.realpathSync(rawRoot);
  } catch {
    throw new HttpError(409, "Source workspace directory is not accessible.");
  }

  const candidatePath = NodePath.resolve(realRoot, ref);
  const lexicalRel = isStrictlyInsideRoot(realRoot, candidatePath);
  if (lexicalRel === null) {
    throw new HttpError(403, "Output file path escapes workspace root.");
  }
  if (isSensitiveRelativePath(lexicalRel)) {
    throw new HttpError(403, "Preview of sensitive files is forbidden.");
  }

  assertNoSymlinkEscapeAlongPath(realRoot, lexicalRel);

  let realFilePath: string;
  try {
    realFilePath = NodeFS.realpathSync(candidatePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new HttpError(404, "Output file not found.");
    }
    throw new HttpError(403, "Cannot resolve output file path.");
  }

  const realRel = isStrictlyInsideRoot(realRoot, realFilePath);
  if (realRel === null) {
    throw new HttpError(403, "Resolved output file path escapes workspace root.");
  }
  if (isSensitiveRelativePath(realRel)) {
    throw new HttpError(403, "Preview of sensitive files is forbidden.");
  }

  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = NodeFS.openSync(candidatePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new HttpError(403, "Symlinks are not permitted for file preview.");
    }
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new HttpError(404, "Output file not found.");
    }
    throw new HttpError(403, "Cannot open output file.");
  }

  try {
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile()) {
      throw new HttpError(403, "Target path is not a regular file.");
    }
    if (stat.size > MAX_PREVIEW_BYTES) {
      throw new HttpError(413, `File exceeds maximum preview size of ${MAX_PREVIEW_BYTES} bytes.`);
    }

    const buffer = Buffer.allocUnsafe(MAX_PREVIEW_BYTES + 1);
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const chunkBytes = NodeFS.readSync(fd, buffer, totalRead, buffer.length - totalRead, null);
      if (chunkBytes === 0) break;
      totalRead += chunkBytes;
      if (totalRead > MAX_PREVIEW_BYTES) {
        throw new HttpError(
          413,
          `File exceeds maximum preview size of ${MAX_PREVIEW_BYTES} bytes.`,
        );
      }
    }

    const contentSlice = buffer.subarray(0, totalRead);
    const sniffSlice = contentSlice.subarray(0, Math.min(totalRead, BINARY_SNIFF_BYTES));
    if (sniffSlice.includes(0)) {
      throw new HttpError(415, "Binary files cannot be previewed.");
    }

    return {
      messageId: message.id,
      outputIndex,
      title: output.title,
      ref: output.ref,
      content: contentSlice.toString("utf8"),
      sizeBytes: totalRead,
      updatedAt: Number.isFinite(stat.mtimeMs) ? new Date(stat.mtimeMs).toISOString() : null,
    };
  } finally {
    NodeFS.closeSync(fd);
  }
}
