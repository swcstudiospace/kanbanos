/**
 * File-system port over the Realm client (the RealmFileSystemPort contract
 * shape and its implementation). Split out of ports.ts so each port
 * implementation stays within the repo source-size policy; ports.ts
 * re-exports everything here, so the package public surface is unchanged.
 */
import { join } from "node:path";

import { RealmRefusal } from "./errors.js";
import { REALM_READ_CAP_BYTES, RealmPortBase, isRecord, malformed } from "./ports-base.js";

// ---------------------------------------------------------------------------
// FileSystemPort shape (copied from file-system.port.ts)
// ---------------------------------------------------------------------------

export type FileSystemErrorCode =
  | "not_found"
  | "permission_denied"
  | "is_directory"
  | "not_file"
  | "too_large"
  | "stale_write"
  | "invalid_path"
  | "invalid_pattern"
  | "unsupported"
  | "cancelled"
  | "io_error";

export class FileSystemPortError extends Error {
  readonly code: FileSystemErrorCode;
  readonly path?: string;
  override readonly cause?: unknown;

  constructor(details: {
    readonly code: FileSystemErrorCode;
    readonly path?: string;
    readonly message: string;
    readonly cause?: unknown;
  }) {
    super(details.message);
    this.name = "FileSystemPortError";
    this.code = details.code;
    this.path = details.path;
    this.cause = details.cause;
  }
}

export type FileSystemNodeKind = "file" | "directory" | "symlink" | "other" | "missing";

export interface FileSystemRevision {
  readonly id: string;
  readonly mtimeMs?: number;
  readonly sizeBytes?: number;
  readonly hash?: string;
}

export interface FileSystemStatResult {
  readonly path: string;
  readonly kind: FileSystemNodeKind;
  readonly sizeBytes: number;
  readonly mtimeMs?: number;
  readonly revision?: FileSystemRevision;
}

export interface FileSystemReadTextResult {
  readonly path: string;
  readonly content: string;
  readonly encoding: string;
  readonly lineEndings?: "LF" | "CRLF";
  readonly bytesRead: number;
  readonly sizeBytes: number;
  readonly truncated: boolean;
  readonly revision?: FileSystemRevision;
}

export interface FileSystemReadBytesResult {
  readonly path: string;
  readonly content: Uint8Array;
  readonly bytesRead: number;
  readonly sizeBytes: number;
  readonly revision?: FileSystemRevision;
}

export interface FileSystemReadTextRangeResult extends FileSystemReadTextResult {
  readonly startLine: number;
  readonly lineCount: number;
  readonly totalLines: number;
}

export interface FileSystemWriteTextResult {
  readonly path: string;
  readonly bytesWritten: number;
  readonly revision?: FileSystemRevision;
}

export interface FileSystemListDirectoryResult {
  readonly durationMs: number;
  readonly entries: readonly {
    readonly kind: FileSystemNodeKind;
    readonly name: string;
    readonly path: string;
  }[];
  readonly numEntries: number;
  readonly path: string;
}

export interface RealmFileSystemPort {
  createDirectory(request: { readonly path: string }): Promise<never>;
  stat(request: { readonly path: string }): Promise<FileSystemStatResult>;
  readTextFile(request: {
    readonly path: string;
    readonly encoding?: string;
    readonly maxBytes?: number;
  }): Promise<FileSystemReadTextResult>;
  readBinaryFile(request: {
    readonly path: string;
    readonly maxBytes?: number;
  }): Promise<FileSystemReadBytesResult>;
  readTextFileRange(request: {
    readonly path: string;
    readonly encoding?: string;
    readonly offsetLine?: number;
    readonly limitLines?: number;
    readonly maxBytes?: number;
  }): Promise<FileSystemReadTextRangeResult>;
  writeTextFile(request: {
    readonly path: string;
    readonly content: string;
    readonly encoding?: string;
    readonly lineEndings?: "LF" | "CRLF";
    readonly createParents?: boolean;
    readonly atomic?: boolean;
    readonly expectedRevision?: FileSystemRevision;
    readonly symlinkFreeBase?: string;
  }): Promise<FileSystemWriteTextResult>;
  removeFile(request: { readonly path: string; readonly missingOk?: boolean }): Promise<never>;
  listDirectory(request: { readonly path: string }): Promise<FileSystemListDirectoryResult>;
  searchFiles(request: { readonly path: string; readonly pattern: string }): Promise<never>;
  searchText(request: { readonly path: string; readonly pattern: string }): Promise<never>;
}

interface ReadValue {
  readonly status: "found" | "absent";
  readonly content?: Uint8Array;
  readonly sha256?: string;
  readonly truncated?: boolean;
}

function asReadValue(value: unknown): ReadValue {
  if (!isRecord(value)) throw malformed("read");
  if (value["status"] === "absent") return { status: "absent" };
  if (value["status"] !== "found") throw malformed("read");
  const content = value["content"];
  let bytes: Uint8Array;
  if (content instanceof Uint8Array) {
    bytes = content;
  } else if (Array.isArray(content) && content.every((byte) => typeof byte === "number")) {
    bytes = Uint8Array.from(content as number[]);
  } else {
    // The transport encoding for read bytes is not part of the frozen schema; anything
    // else (e.g. a base64 string) is refused rather than guessed at.
    throw malformed("read");
  }
  if (typeof value["sha256"] !== "string") throw malformed("read");
  return {
    status: "found",
    content: bytes,
    sha256: value["sha256"],
    truncated: value["truncated"] === true,
  };
}

const decoder = new TextDecoder();

// ---------------------------------------------------------------------------
// File-system port
// ---------------------------------------------------------------------------

export class RealmFileSystemPortImpl extends RealmPortBase implements RealmFileSystemPort {
  async createDirectory(): Promise<never> {
    throw new RealmRefusal({
      code: "unsupported_operation",
      message: "Realm has no mkdir tool (UR-3)",
    });
  }

  async stat(request: { readonly path: string }): Promise<FileSystemStatResult> {
    this.toRealmPath(request.path);
    throw new RealmRefusal({
      code: "unsupported_operation",
      message: "Realm has no stat tool; size/mtime cannot be reported honestly (UR-3)",
    });
  }

  async #readBytes(
    absolutePath: string,
    maxBytes?: number,
  ): Promise<{ bytes: Uint8Array; sha256: string; truncated: boolean }> {
    const relative = this.toRealmPath(absolutePath);
    const capped = Math.min(maxBytes ?? REALM_READ_CAP_BYTES, REALM_READ_CAP_BYTES);
    const value = asReadValue(
      await this.callTool({ tool: "read", input: { path: relative, maxBytes: capped } }),
    );
    if (value.status === "absent" || value.content === undefined || value.sha256 === undefined) {
      throw new FileSystemPortError({
        code: "not_found",
        path: absolutePath,
        message: `no such file in the Realm worktree: ${absolutePath}`,
      });
    }
    return { bytes: value.content, sha256: value.sha256, truncated: value.truncated ?? false };
  }

  async readTextFile(request: {
    readonly path: string;
    readonly encoding?: string;
    readonly maxBytes?: number;
  }): Promise<FileSystemReadTextResult> {
    if (
      request.encoding !== undefined &&
      request.encoding !== "utf8" &&
      request.encoding !== "utf-8"
    ) {
      throw new RealmRefusal({
        code: "unsupported_operation",
        message: `Realm read returns bytes; transcoding from ${request.encoding} is not supported here`,
      });
    }
    const { bytes, sha256, truncated } = await this.#readBytes(request.path, request.maxBytes);
    const raw = decoder.decode(bytes);
    const lineEndings = raw.includes("\r\n") ? "CRLF" : "LF";
    return {
      path: request.path,
      content: raw.replace(/\r\n/g, "\n"),
      encoding: "utf8",
      lineEndings,
      bytesRead: bytes.byteLength,
      // When the read was capped, the true total is unknowable from the tool result;
      // sizeBytes then reports the bytes actually read and `truncated` says so.
      sizeBytes: bytes.byteLength,
      truncated,
      revision: { id: sha256, hash: sha256, sizeBytes: bytes.byteLength },
    };
  }

  async readBinaryFile(request: {
    readonly path: string;
    readonly maxBytes?: number;
  }): Promise<FileSystemReadBytesResult> {
    const { bytes, sha256, truncated } = await this.#readBytes(request.path, request.maxBytes);
    if (request.maxBytes !== undefined && bytes.byteLength > request.maxBytes) {
      throw new FileSystemPortError({
        code: "too_large",
        path: request.path,
        message: `file exceeds the ${request.maxBytes}-byte guard`,
      });
    }
    if (truncated) {
      // A truncated read is partial content: returning it as a complete file
      // would corrupt silently. Whichever cap bit — the caller's maxBytes or
      // the Realm read cap — the honest answer is too_large.
      throw new FileSystemPortError({
        code: "too_large",
        path: request.path,
        message:
          request.maxBytes !== undefined
            ? `file exceeds the ${request.maxBytes}-byte guard`
            : `file exceeds the Realm read cap of ${REALM_READ_CAP_BYTES} bytes (UR-4)`,
      });
    }
    return {
      path: request.path,
      content: bytes,
      bytesRead: bytes.byteLength,
      sizeBytes: bytes.byteLength,
      revision: { id: sha256, hash: sha256 },
    };
  }

  async readTextFileRange(request: {
    readonly path: string;
    readonly encoding?: string;
    readonly offsetLine?: number;
    readonly limitLines?: number;
    readonly maxBytes?: number;
  }): Promise<FileSystemReadTextRangeResult> {
    // A negative or fractional offset would slice from the end / mid-line and
    // report a startLine <= 0; refuse before any tool call instead.
    for (const [name, value] of [
      ["offsetLine", request.offsetLine],
      ["limitLines", request.limitLines],
    ] as const) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        throw new FileSystemPortError({
          code: "invalid_path",
          path: request.path,
          message: `${name} must be a non-negative integer, got ${value}`,
        });
      }
    }
    const full = await this.readTextFile({
      path: request.path,
      encoding: request.encoding,
      maxBytes: request.maxBytes,
    });
    const lines = full.content === "" ? [] : full.content.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const offset = request.offsetLine ?? 0;
    const selected =
      request.limitLines === undefined
        ? lines.slice(offset)
        : lines.slice(offset, offset + request.limitLines);
    return {
      ...full,
      content: selected.join("\n"),
      startLine: offset + 1,
      lineCount: selected.length,
      totalLines: lines.length,
    };
  }

  async writeTextFile(request: {
    readonly path: string;
    readonly content: string;
    readonly encoding?: string;
    readonly lineEndings?: "LF" | "CRLF";
    readonly createParents?: boolean;
    readonly atomic?: boolean;
    readonly expectedRevision?: FileSystemRevision;
    readonly symlinkFreeBase?: string;
  }): Promise<FileSystemWriteTextResult> {
    this.assertWritable("write");
    const relative = this.toRealmPath(request.path);
    if (
      request.encoding !== undefined &&
      request.encoding !== "utf8" &&
      request.encoding !== "utf-8"
    ) {
      throw new RealmRefusal({
        code: "unsupported_operation",
        message: `Realm write takes text; transcoding to ${request.encoding} is not supported here`,
      });
    }
    if (request.expectedRevision !== undefined) {
      throw new RealmRefusal({
        code: "unsupported_operation",
        message:
          "expectedRevision is refused: port revisions are content hashes, not the contract's revision tokens",
      });
    }
    if (request.atomic === true) {
      throw new RealmRefusal({
        code: "unsupported_operation",
        message: "atomic write is not a Realm write guarantee (UR-3)",
      });
    }
    if (request.createParents === true) {
      throw new RealmRefusal({
        code: "unsupported_operation",
        message:
          "createParents is not a Realm write guarantee: Realm has no mkdir tool and its write creates no parent directories (UR-3)",
      });
    }
    if (request.symlinkFreeBase !== undefined) {
      throw new RealmRefusal({
        code: "unsupported_operation",
        message:
          "symlinkFreeBase verification is a host-filesystem check; Realm canonicalises inside the sandbox instead",
      });
    }
    const content =
      request.lineEndings === "CRLF"
        ? request.content.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")
        : request.content;
    const value = await this.callTool({ tool: "write", input: { path: relative, content } });
    if (
      !isRecord(value) ||
      typeof value["sha256"] !== "string" ||
      typeof value["bytes"] !== "number"
    )
      throw malformed("write");
    return {
      path: request.path,
      bytesWritten: value["bytes"],
      revision: { id: value["sha256"], hash: value["sha256"] },
    };
  }

  async removeFile(): Promise<never> {
    throw new RealmRefusal({
      code: "unsupported_operation",
      message: "Realm has no remove tool (UR-3)",
    });
  }

  async listDirectory(request: { readonly path: string }): Promise<FileSystemListDirectoryResult> {
    const relative = this.toRealmPath(request.path);
    const started = this.now();
    const value = await this.callTool({ tool: "list", input: { path: relative, depth: 1 } });
    if (!isRecord(value)) throw malformed("list");
    if (value["status"] === "absent") {
      throw new FileSystemPortError({
        code: "not_found",
        path: request.path,
        message: `no such directory in the Realm worktree: ${request.path}`,
      });
    }
    if (value["status"] !== "found" || !Array.isArray(value["entries"])) throw malformed("list");
    const entries = value["entries"].map((entry) => {
      if (!isRecord(entry) || typeof entry["name"] !== "string") throw malformed("list");
      const entryName = entry["name"];
      // Entry names come from the daemon: anything that is not a single path
      // segment ("../evil", "a/b", an absolute path) would forge a path
      // outside the listed directory in the returned listing.
      if (
        entryName === "" ||
        entryName === "." ||
        entryName === ".." ||
        entryName.includes("/") ||
        entryName.includes("\\")
      )
        throw malformed("list");
      const kind: FileSystemNodeKind =
        entry["kind"] === "dir"
          ? "directory"
          : entry["kind"] === "file"
            ? "file"
            : entry["kind"] === "symlink"
              ? "symlink"
              : "other";
      return { kind, name: entryName, path: join(request.path, entryName) };
    });
    return {
      durationMs: this.now() - started,
      entries,
      numEntries: entries.length,
      path: request.path,
    };
  }

  async searchFiles(): Promise<never> {
    throw new RealmRefusal({
      code: "unsupported_operation",
      message: "Realm has no glob/search tool; host-side search would bypass isolation (UR-3)",
    });
  }

  async searchText(): Promise<never> {
    throw new RealmRefusal({
      code: "unsupported_operation",
      message: "Realm has no text search tool; host-side ripgrep would bypass isolation (UR-3)",
    });
  }
}
