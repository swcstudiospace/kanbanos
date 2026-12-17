// ============================================================
// Node Custom Command Adapter
// ============================================================

import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import type {
  CustomCommandContent,
  CustomCommandDiagnostic,
  CustomCommandLoadOutcome,
  CustomCommandMetadata,
  CustomCommandOperationOptions,
  CustomCommandPort,
  CustomCommandRoot,
} from "@kanbanos/contracts";
import {
  resolveDefaultCustomCommandRoots,
  type CustomCommandRootResolutionOptions,
} from "./roots.js";

const COMMAND_EXTENSION = ".md";
const COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,63}$/;
const DEFAULT_MAX_COMMAND_BYTES = 100_000;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_SCAN_DEPTH = 12;
const SAFE_FRONTMATTER_KEYS = new Set([
  "allowed-tools",
  "argument-hint",
  "description",
  "disable-noninteractive",
  "model",
  "name",
  "skills",
]);

export interface NodeCustomCommandAdapterOptions extends CustomCommandRootResolutionOptions {
  // 被禁用的命令 .md 绝对路径集合（来自 config.json 的 command.<path>.enable=false）。
  // 命中的命令在发现阶段直接剔除，使 discover/load/inspect 全链路保持一致。
  disabledPaths?: Iterable<string>;
  // 按根路径的聚合改名表（connector 聚合判定裸名不属于该命令时，把它改名为
  // 聚合的 qualified 名 `<connector>:<name>`）：必须在去重之前改名，命令以
  // qualified 名留在发现结果里可被 load/list 触达，裸名则归聚合胜者。
  // 键为根的绝对路径，值为 原名 -> qualified 名。
  qualifiedRootCommandNames?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  // 按根路径扣留的命令名集合（connector 聚合的 shadowedBuiltins）：裸名属于
  // KanbanOS 内置的 connector 命令整体扣留（不改名、不出现），与碰撞落选者的
  // qualified 改名不同。必须在去重之前剔除，理由同改名表。
  withheldRootCommandNames?: ReadonlyMap<string, ReadonlySet<string>>;
  // 仅这些根（绝对路径）下的顶层 .md 允许用 frontmatter `name` 覆盖路径名——即 connector 根：
  // 聚合 surface 按 frontmatter 名命名，发现侧必须同名才能让扣留名单生效。用户/项目/插件根
  // 不在此列，frontmatter 名与文件名不一致时保持路径名，避免既有命令静默改名。
  frontmatterNameRoots?: ReadonlySet<string>;
}

export class NodeCustomCommandAdapter implements CustomCommandPort {
  private readonly disabledPaths: ReadonlySet<string>;
  private readonly qualifiedRootCommandNames: ReadonlyMap<string, ReadonlyMap<string, string>>;
  private readonly withheldRootCommandNames: ReadonlyMap<string, ReadonlySet<string>>;
  private readonly frontmatterNameRoots: ReadonlySet<string>;

  constructor(private readonly options: NodeCustomCommandAdapterOptions = {}) {
    this.disabledPaths = new Set(Array.from(options.disabledPaths ?? [], (path) => resolve(path)));
    this.qualifiedRootCommandNames = new Map(
      Array.from(options.qualifiedRootCommandNames ?? [], ([rootPath, names]) => [resolve(rootPath), names]),
    );
    this.withheldRootCommandNames = new Map(
      Array.from(options.withheldRootCommandNames ?? [], ([rootPath, names]) => [resolve(rootPath), names]),
    );
    this.frontmatterNameRoots = new Set(Array.from(options.frontmatterNameRoots ?? [], (path) => resolve(path)));
  }

  async discoverCommands(
    request: { roots?: CustomCommandRoot[]; workingDirectory: string },
    options?: CustomCommandOperationOptions,
  ): Promise<CustomCommandLoadOutcome> {
    throwIfAborted(options);

    const workingDirectory = resolve(request.workingDirectory);
    const roots =
      request.roots ?? (await resolveDefaultCustomCommandRoots(workingDirectory, this.options));
    const diagnostics: CustomCommandDiagnostic[] = [];
    const selected = new Map<string, CustomCommandMetadata>();
    let totalDiscovered = 0;

    for (const root of roots.toSorted((a, b) => a.priority - b.priority)) {
      throwIfAborted(options);
      const commandPaths = await this.commandFilesUnderRoot(root, diagnostics);
      for (const path of commandPaths) {
        throwIfAborted(options);
        const parsed = await this.parseCommand(path, root, diagnostics);
        if (!parsed) continue;
        // 命中 config 禁用名单的命令不进入可用集合
        if (this.disabledPaths.has(resolve(parsed.path))) continue;
        // shadowedBuiltins（裸名属于 KanbanOS 内置）在去重前整体扣留：
        // 不改名、不出现——内置名永不被 connector 命令以任何拼写占用。
        if (this.withheldRootCommandNames.get(resolve(root.path))?.has(parsed.name)) {
          diagnostics.push({
            code: "custom_command_withheld_by_connector_aggregate",
            commandName: parsed.name,
            message: `Custom command withheld by connector aggregate: ${parsed.name}`,
            path,
            severity: "warning",
          });
          continue;
        }
        // 碰撞落选者（裸名归属另一 connector）在去重前改名为 qualified 名：
        // 命令不消失、不占裸名，且可按 qualified 名 load。
        const qualifiedName = this.qualifiedRootCommandNames.get(resolve(root.path))?.get(parsed.name);
        const effective =
          qualifiedName !== undefined && qualifiedName !== parsed.name ? { ...parsed, name: qualifiedName } : parsed;
        totalDiscovered++;
        if (selected.has(effective.name)) {
          diagnostics.push({
            code: "custom_command_duplicate_name",
            commandName: effective.name,
            message: `Duplicate custom command ignored: ${effective.name}`,
            path,
            severity: "warning",
          });
          continue;
        }
        selected.set(effective.name, effective);
      }
    }

    return {
      commands: Array.from(selected.values()).toSorted((a, b) => a.name.localeCompare(b.name)),
      diagnostics,
      totalDiscovered,
    };
  }

  async loadCommand(
    request: {
      maxBytes?: number;
      name: string;
      roots?: CustomCommandRoot[];
      workingDirectory: string;
    },
    options?: CustomCommandOperationOptions,
  ): Promise<CustomCommandContent> {
    throwIfAborted(options);

    const outcome = await this.discoverCommands(
      {
        roots: request.roots,
        workingDirectory: request.workingDirectory,
      },
      options,
    );
    const normalizedName = normalizeCommandName(request.name);
    const metadata = outcome.commands.find((command) => command.name === normalizedName);
    if (!metadata) {
      throw new Error(`Custom command not found: ${request.name}`);
    }

    const maxBytes = request.maxBytes ?? DEFAULT_MAX_COMMAND_BYTES;
    const info = await stat(metadata.path);
    const truncated = info.size > maxBytes;
    const buffer = truncated
      ? await readFirstBytes(metadata.path, maxBytes)
      : await readFile(metadata.path);

    return {
      metadata,
      bytesRead: buffer.byteLength,
      content: stripFrontmatter(buffer.toString("utf8")).trim(),
      sizeBytes: info.size,
      truncated,
    };
  }

  private async commandFilesUnderRoot(
    root: CustomCommandRoot,
    diagnostics: CustomCommandDiagnostic[],
  ): Promise<string[]> {
    try {
      const info = await stat(root.path);
      if (!info.isDirectory()) return [];
      // Symlink containment applies to connector roots only: they become
      // system-scope roots from a pinned checkout. User/project roots keep
      // the established symlink-following behavior (imported commands).
      return await scanMarkdownFiles(
        root.path,
        diagnostics,
        0,
        this.frontmatterNameRoots.has(resolve(root.path)),
      );
    } catch (error) {
      if (isNotFoundError(error)) return [];
      diagnostics.push({
        code: "custom_command_scan_failed",
        message:
          error instanceof Error ? error.message : `Failed to scan command root: ${root.path}`,
        path: root.path,
        severity: "warning",
      });
      return [];
    }
  }

  private async parseCommand(
    path: string,
    root: CustomCommandRoot,
    diagnostics: CustomCommandDiagnostic[],
  ): Promise<CustomCommandMetadata | null> {
    let rawContent: string;
    try {
      rawContent = await readFile(path, "utf8");
    } catch (error) {
      if (isNotFoundError(error)) return null;
      diagnostics.push({
        code: "custom_command_read_failed",
        message: error instanceof Error ? error.message : `Failed to read custom command: ${path}`,
        path,
        severity: "warning",
      });
      return null;
    }

    const frontmatter = extractFrontmatter(rawContent);
    const parsed = frontmatter ? parseFlatYaml(frontmatter, path, diagnostics) : emptyFrontmatter();
    // frontmatter `name` 优先于路径名，与 @kanbanos/connectors 的 surface 命名保持一致
    // （如 Core 的 `name: gsd:help` → `gsd-help`）：否则聚合表的 shadowed/落选扣留名单
    // 按聚合名键控，永远匹配不上发现侧的路径名，裸名副本还会遮蔽用户命令。
    // 适用范围严格受限：仅 frontmatterNameRoots 指定根（connector 根）的顶层文件——
    // 聚合 surface 只读顶层 .md，嵌套文件若也改名会绕开聚合扣留；其他根保持路径名，
    // 既有命令不静默改名。空 frontmatter 名按未声明处理，回退路径名。
    const frontmatterName = parseScalar(parsed.values.name)?.trim();
    const isFrontmatterNameRoot = this.frontmatterNameRoots.has(resolve(root.path));
    const isTopLevelFile = !relative(resolve(root.path), path).includes(sep);
    const honorsFrontmatterName = isFrontmatterNameRoot && isTopLevelFile;
    const name =
      honorsFrontmatterName && frontmatterName !== undefined && frontmatterName.length > 0
        ? normalizeCommandName(frontmatterName).replace(/:/g, "-")
        : commandNameFromPath(path, root.path, isFrontmatterNameRoot && isTopLevelFile);
    if (!COMMAND_NAME_PATTERN.test(name)) {
      diagnostics.push({
        code: "custom_command_invalid_name",
        commandName: name,
        message: `Invalid custom command name: ${name}`,
        path,
        severity: "error",
      });
      return null;
    }

    const body = stripFrontmatter(rawContent).trim();
    const description = parseScalar(parsed.values.description) ?? extractDescription(body);
    if (!description) {
      diagnostics.push({
        code: "custom_command_invalid_frontmatter",
        commandName: name,
        message: `Custom command must include a description or non-empty body: ${path}`,
        path,
        severity: "error",
      });
      return null;
    }

    for (const key of parsed.keys) {
      // `name` is in SAFE_FRONTMATTER_KEYS because connector roots honor it;
      // on roots where it is NOT honored, keep the unknown-key diagnostic so
      // a user who expected the frontmatter name to win is not silently
      // ignored (the path name still wins there).
      if (key === "name" && !honorsFrontmatterName) {
        diagnostics.push({
          code: "custom_command_unknown_frontmatter",
          commandName: name,
          message: `Unknown custom command frontmatter key: ${key}`,
          path,
          severity: "warning",
        });
        continue;
      }
      if (SAFE_FRONTMATTER_KEYS.has(key)) continue;
      diagnostics.push({
        code: "custom_command_unknown_frontmatter",
        commandName: name,
        message: `Unknown custom command frontmatter key: ${key}`,
        path,
        severity: "warning",
      });
    }

    return {
      allowedTools: parseList(parsed.values["allowed-tools"]),
      argumentHint: parseScalar(parsed.values["argument-hint"]),
      description: truncate(description, MAX_DESCRIPTION_LENGTH),
      disableNonInteractive: parseBoolean(parsed.values["disable-noninteractive"]),
      frontmatterKeys: parsed.keys,
      model: parseScalar(parsed.values.model),
      name: root.namespace ? `${root.namespace.toLowerCase()}/${name}` : name,
      path,
      plugin: root.plugin,
      rootPath: root.path,
      scope: root.scope,
      skills: parseList(parsed.values.skills),
      source: root.source,
    };
  }
}

export function createNodeCustomCommandAdapter(
  options: NodeCustomCommandAdapterOptions = {},
): NodeCustomCommandAdapter {
  return new NodeCustomCommandAdapter(options);
}

async function scanMarkdownFiles(
  directory: string,
  diagnostics: CustomCommandDiagnostic[],
  depth = 0,
  containSymlinks = false,
  realRoot?: string,
): Promise<string[]> {
  if (depth > MAX_SCAN_DEPTH) return [];
  try {
    // Symlink containment (connector roots only): a symlinked dir/file
    // inside such a root must not pull commands from outside it — the root
    // becomes a system-scope root, so an escaping symlink in a pinned
    // checkout would otherwise be scanned as built-in commands. The root's
    // real path is computed once and every symlink target checked against it.
    const containedRoot = containSymlinks
      ? (realRoot ?? (await realpath(directory).catch(() => resolve(directory))))
      : undefined;
    const entries = await readdir(directory, { withFileTypes: true });
    const results: string[] = [];
    for (const entry of entries) {
      const path = resolve(directory, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const target = await stat(path);
          isDirectory = target.isDirectory();
          isFile = target.isFile();
        } catch {
          // 悬空 symlink 或无权限：跳过该条目，继续扫描其余命令
          continue;
        }
        const realTarget =
          containedRoot === undefined ? undefined : await realpath(path).catch(() => undefined);
        if (
          containedRoot !== undefined &&
          (realTarget === undefined ||
            (realTarget !== containedRoot && !realTarget.startsWith(`${containedRoot}${sep}`)))
        ) {
          diagnostics.push({
            code: "custom_command_symlink_outside_root",
            message: `Custom command path escapes its root through a symlink: ${path}`,
            path,
            severity: "warning",
          });
          continue;
        }
      }
      if (isDirectory) {
        results.push(
          ...(await scanMarkdownFiles(path, diagnostics, depth + 1, containSymlinks, containedRoot)),
        );
      } else if (isFile && entry.name.toLowerCase().endsWith(COMMAND_EXTENSION)) {
        results.push(path);
      }
    }
    return results;
  } catch (error) {
    diagnostics.push({
      code: "custom_command_scan_failed",
      message:
        error instanceof Error ? error.message : `Failed to scan command directory: ${directory}`,
      path: directory,
      severity: "warning",
    });
    return [];
  }
}

function commandNameFromPath(path: string, rootPath: string, foldBasenameColon = false): string {
  const relativePath = relative(rootPath, path);
  const withoutExtension = relativePath.slice(0, -COMMAND_EXTENSION.length);
  // 仅 connector 根的顶层文件（foldBasenameColon）把文件名段内的 `:` 折
  // 为 `-`，与 @kanbanos/connectors 的聚合命名对齐（顶层文件 `gsd:help.md`
  // 与聚合名 `gsd-help` 必须一致，否则聚合改名/扣留表按 `-` 键控时静默
  // 漏过）。嵌套文件与非 connector 根保持既有拼写，避免静默改名；子目录
  // 段之间的 `:` 是既有命名空间分隔符（`frontend:review`），一律不变。
  const segments = withoutExtension.split(/[\\/]+/);
  if (foldBasenameColon) {
    const last = segments.length - 1;
    segments[last] = (segments[last] ?? "").replace(/:/g, "-");
  }
  return normalizeCommandName(segments.join(":"));
}

function normalizeCommandName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}

function extractFrontmatter(content: string): string | null {
  const normalized = content.replace(/^\uFEFF/, "");
  if (!normalized.startsWith("---")) return null;
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (endIndex <= 0) return null;
  return lines.slice(1, endIndex).join("\n");
}

function stripFrontmatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/, "");
  if (!normalized.startsWith("---")) return content;
  const lines = normalized.split(/\r?\n/);
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (endIndex <= 0) return content;
  return lines.slice(endIndex + 1).join("\n");
}

function emptyFrontmatter(): { keys: string[]; values: Record<string, string> } {
  return { keys: [], values: {} };
}

function parseFlatYaml(
  frontmatter: string,
  path: string,
  diagnostics: CustomCommandDiagnostic[],
): { keys: string[]; values: Record<string, string> } {
  const values: Record<string, string> = {};
  const keys: string[] = [];

  for (const [index, line] of frontmatter.split(/\r?\n/).entries()) {
    if (line.trim().length === 0 || line.trim().startsWith("#")) continue;
    if (/^\s/.test(line)) continue;

    const separator = line.indexOf(":");
    if (separator <= 0) {
      diagnostics.push({
        code: "custom_command_invalid_frontmatter",
        message: `Invalid frontmatter line ${index + 1} in ${basename(path)}`,
        path,
        severity: "warning",
      });
      continue;
    }

    const key = line.slice(0, separator).trim();
    keys.push(key);
    values[key] = line.slice(separator + 1).trim();
  }

  return { keys, values };
}

function parseScalar(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseBoolean(value: string | undefined): boolean {
  const scalar = parseScalar(value)?.toLowerCase();
  return scalar === "true" || scalar === "yes";
}

function parseList(value: string | undefined): string[] {
  const scalar = parseScalar(value);
  if (!scalar) return [];
  const withoutBrackets = scalar.replace(/^\[/, "").replace(/\]$/, "");
  return withoutBrackets
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function extractDescription(body: string): string | undefined {
  const line = body
    .split(/\r?\n/)
    .map((candidate) =>
      candidate
        .replace(/^#+\s*/, "")
        .replace(/^[-*]\s*/, "")
        .trim(),
    )
    .find(Boolean);
  return line ? truncate(line, MAX_DESCRIPTION_LENGTH) : undefined;
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

async function readFirstBytes(path: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, maxBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function throwIfAborted(options: CustomCommandOperationOptions | undefined): void {
  if (options?.signal?.aborted) {
    throw new Error("Custom command operation cancelled");
  }
}
