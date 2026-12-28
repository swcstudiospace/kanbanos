import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { CONNECTORS_BUNDLE_RECEIPT_RELATIVE_PATH } from "./connectors-root.js";
import type {
  ConnectorAdapter,
  ConnectorManifest,
  ConnectorSlashCommand,
  ConnectorStatus,
  ConnectorSurface,
  ProbeContext,
} from "./contract.js";
import { defaultExec, probeRuntime } from "./prerequisites.js";
import type { Exec } from "./prerequisites.js";

export interface AdapterDeps {
  readonly exec: Exec;
  readonly now: () => Date;
  readonly exists: (path: string) => Promise<boolean>;
  readonly listDir: (path: string) => Promise<readonly string[]>;
  readonly readText: (path: string) => Promise<string>;
}

export const defaultAdapterDeps: AdapterDeps = {
  exec: defaultExec,
  now: () => new Date(),
  exists: async (path) => {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  },
  listDir: async (path) => {
    try {
      return await readdir(path);
    } catch {
      return [];
    }
  },
  readText: (path) => readFile(path, "utf8"),
};

const CHECKOUT_REMEDIATION = "Run `git submodule update --init --recursive` in the KanbanOS checkout.";
const REINSTALL_REMEDIATION = "Reinstall KanbanOS.";

interface Frontmatter {
  readonly name?: string;
  readonly description?: string;
}

/** Minimal `---` frontmatter reader: only single-line `name:` and `description:` values are needed. */
export function parseFrontmatter(markdown: string): Frontmatter {
  const lines = markdown.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const fields: { name?: string; description?: string } = {};
  let closed = false;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") {
      closed = true;
      break;
    }
    // Allow whitespace before the colon, matching the CLI's parseFlatYaml
    // (which trims the key): `name : gsd:help` must key identically on both
    // sides or the aggregate rename/withhold maps silently miss the file.
    const match = /^(name|description)\s*:\s*(.*)$/.exec(line);
    if (match === null) continue;
    // Matched-pair quote stripping only, mirroring the CLI's parseScalar:
    // an unbalanced quote stays part of the name on both sides, so the
    // aggregate and discovery derive the same name for such files.
    const rawValue = (match[2] ?? "").trim();
    const value =
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
        ? rawValue.slice(1, -1).trim()
        : rawValue;
    // Last occurrence wins — including an empty one, which clears the key.
    // This mirrors the CLI's parseFlatYaml (values are overwritten, and an
    // empty `name:` falls back to the path-derived name there); skipping
    // empty values here would keep an earlier name the CLI has discarded,
    // and the withhold/rename maps keyed by the aggregate name would miss
    // the file in discovery.
    if (match[1] === "name") fields.name = value;
    else fields.description = value.slice(0, 200);
  }
  // An unterminated block is not frontmatter at all: the CLI's
  // extractFrontmatter returns null without a closing delimiter, so body
  // `name:` lines must not leak into the aggregate name here either.
  if (!closed) return {};
  if (fields.name !== undefined && fields.name.length === 0) delete fields.name;
  if (fields.description !== undefined && fields.description.length === 0) delete fields.description;
  return fields;
}

/** `gsd:add-tests` and `gsd-add-tests` are the same slash command. */
export function normalizeCommandName(raw: string): string {
  // Lowercase, matching the CLI discovery adapter's normalizeCommandName:
  // aggregate names key the discovery withholding sets, so both sides must
  // fold case identically or a mixed-case frontmatter name slips past them.
  return raw.trim().replace(/^\/+/, "").replace(/:/g, "-").toLowerCase();
}

export function createConnectorAdapter(
  manifest: ConnectorManifest,
  deps: AdapterDeps = defaultAdapterDeps,
): ConnectorAdapter {
  const root = (ctx: ProbeContext): string => join(ctx.repoRoot, manifest.submodulePath);

  async function probe(ctx: ProbeContext): Promise<ConnectorStatus> {
    const checkedAt = deps.now().toISOString();
    const dir = root(ctx);
    // 根因：打包副本不是 git 仓库，`git -C` 会向上采用任意外层仓库的 HEAD（装在 git 管理的目录，
    // 或直接从 dist/ 运行时，五个 connector 全部误报 version_mismatch）。只有目录自带 `.git`
    // 时才问 git，打包副本以随包回执为准。
    const checkout = await deps.exists(join(dir, ".git"));
    const receiptPath = join(ctx.repoRoot, CONNECTORS_BUNDLE_RECEIPT_RELATIVE_PATH);
    const bundled = !checkout && (await deps.exists(receiptPath));
    const restore = bundled ? REINSTALL_REMEDIATION : CHECKOUT_REMEDIATION;
    if (!(await deps.exists(join(dir, manifest.checkoutMarker)))) {
      return {
        state: "unavailable",
        code: "not-checked-out",
        reasons: [`${manifest.submodulePath} is not checked out`],
        remediation: restore,
        checkedAt,
      };
    }
    const missing: string[] = [];
    for (const required of manifest.requiredPaths) {
      if (!(await deps.exists(join(dir, required)))) missing.push(required);
    }
    if (missing.length > 0) {
      return {
        state: "unavailable",
        code: "incomplete-checkout",
        reasons: [`${manifest.submodulePath} is incomplete; missing ${missing.join(", ")} (nested submodule not initialised?)`],
        remediation: restore,
        checkedAt,
      };
    }

    let actual: string | undefined;
    if (checkout) {
      const head = await deps.exec("git", ["-C", dir, "rev-parse", "HEAD"], { timeoutMs: 5000, signal: ctx.signal });
      if (head.code === 0) actual = head.stdout.trim();
    } else if (bundled) {
      const receipt = JSON.parse(await deps.readText(receiptPath)) as {
        readonly connectors?: Readonly<Record<string, { readonly sha?: string } | undefined>>;
      };
      actual = receipt.connectors?.[manifest.id]?.sha ?? "unrecorded";
    }
    if (actual !== undefined && actual !== manifest.pinnedSha) {
      return {
        state: "version_mismatch",
        code: "pin-mismatch",
        version: actual.slice(0, 12),
        reasons: [`${bundled ? "bundled" : "checked out"} ${actual.slice(0, 12)} but KanbanOS pins ${manifest.pinnedSha.slice(0, 12)}`],
        remediation: bundled ? REINSTALL_REMEDIATION : "Run `git submodule update --init --recursive` to restore the pinned commit.",
        checkedAt,
      };
    }

    const probes = await Promise.all(manifest.runtimes.map((runtime) => probeRuntime(runtime, deps.exec, ctx.signal, manifest.runtimeMinimums[runtime])));
    const failed = probes.filter((p) => !p.ok);
    if (failed.length === 0) {
      return { state: "ready", version: manifest.pinnedSha.slice(0, 12), reasons: [], checkedAt };
    }
    const reasons = failed.flatMap((p) => (p.reason === undefined ? [] : [p.reason]));
    const remediation = failed.flatMap((p) => (p.install === undefined ? [] : [p.install])).join("; ");
    const everyRuntimeFailed = failed.length === probes.length;
    return {
      state: everyRuntimeFailed ? "unavailable" : "degraded",
      code: everyRuntimeFailed ? "prerequisite-missing" : "prerequisite-partial",
      version: manifest.pinnedSha.slice(0, 12),
      reasons,
      ...(remediation.length > 0 ? { remediation } : {}),
      checkedAt,
    };
  }

  async function surface(ctx: ProbeContext): Promise<ConnectorSurface> {
    const byName = new Map<string, ConnectorSlashCommand>();
    for (const command of manifest.codeCommands) {
      byName.set(normalizeCommandName(command.name), {
        name: normalizeCommandName(command.name),
        source: "code",
      });
    }
    for (const commandDir of manifest.commandDirs) {
      const dir = join(root(ctx), commandDir);
      // Extension match is case-insensitive, matching CLI discovery's
      // scanMarkdownFiles: a `PLAN.MD` file must enter the aggregate or it
      // can bind a bare builtin name in discovery with no withhold entry.
      const entries = (await deps.listDir(dir)).filter((entry) => entry.toLowerCase().endsWith(".md")).sort();
      for (const entry of entries) {
        let frontmatter: Frontmatter = {};
        try {
          frontmatter = parseFrontmatter(await deps.readText(join(dir, entry)));
        } catch {
          // An unreadable command file is skipped; the checkout probe reports real checkout problems.
          continue;
        }
        const name = normalizeCommandName(frontmatter.name ?? entry.slice(0, -".md".length));
        if (name.length === 0 || byName.has(name)) continue;
        byName.set(name, {
          name,
          source: "markdown",
          ...(frontmatter.description === undefined ? {} : { description: frontmatter.description }),
        });
      }
    }
    return { slashCommands: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)) };
  }

  return { manifest, probe, surface };
}
