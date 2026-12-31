#!/usr/bin/env node
/**
 * 桌面包内置 connector 的暂存与校验（specs/connectors/connectors-contract.md 规则 7）。
 *
 *   node connectors-package-assets.mjs stage --out <dir> [--repo-root <dir>]
 *   node connectors-package-assets.mjs verify <resourcesDir> [--repo-root <dir>]
 *
 * 文件内容取自 pin 提交的 git 对象而不是工作区：开发者子模块里的 .env、缓存、本地改动和
 * Windows 的 CRLF 转换都不会进安装包。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const LOCK_PATH = "connectors/connectors.lock.json";
const RECEIPT_PATH = "connectors/connectors.bundle.json";
const GIT_MAX_BUFFER = 512 * 1024 * 1024;

/** 运行时文件集：以 `/` 结尾的是目录前缀，否则是单个文件。每一项都必须匹配到文件。 */
export const CONNECTOR_BUNDLE_FILES = {
  core: [
    "LICENSE",
    "ATTRIBUTION.md",
    "omp-plugin/",
    "gsd-core/LICENSE",
    "gsd-core/package.json",
    "gsd-core/commands/gsd/",
    "gsd-core/skills/",
    "gsd-core/agents/",
    // gsd-core/bin 不带：它 require 的 lib 由 src/*.cts 编译得到，不在 git 里，检出内无法运行。
    "gsd-core/gsd-core/contexts/",
    "gsd-core/gsd-core/references/",
    "gsd-core/gsd-core/templates/",
    "gsd-core/gsd-core/workflows/",
    // cursor/plugins 没有仓库级许可，只带自带 LICENSE 的插件目录。
    "plugins/advisor/",
    "plugins/agent-compatibility/",
    "plugins/cli-for-agent/",
    "plugins/create-plugin/",
    "plugins/cursor-sdk/",
    "plugins/cursor-team-kit/",
    "plugins/docs-canvas/",
    "plugins/orchestrate/",
    "plugins/pr-review-canvas/",
    "plugins/thermos/",
    "plugins/pstack/LICENSE",
    "plugins/pstack/README.md",
    "plugins/pstack/plugin.json",
    "plugins/pstack/skills/",
    "plugins/pstack/agents/",
    "plugins/pstack/automations/",
  ],
  swarm: [
    "LICENSE",
    "README.md",
    "01-architecture.md",
    "02-message-protocol.md",
    "agents.json",
    "pyproject.toml",
    ".claude/agents/",
    "skills/",
    "omp/package.json",
    "omp/src/",
    "omp/agents/",
    "omp/skills/",
    "agents/",
    "prompts/",
    "contracts/",
    "scripts/",
    "swarm/",
    "hooks/",
    "migrations/",
  ],
  substrate: ["LICENSE", "packages/miner/skills/", "packages/projector/omp/substrate-status.ts"],
  ultrathink: [
    "LICENSE",
    "package.json",
    ".claude-plugin/",
    "commands/",
    "skills/",
    "bin/",
    "hooks/",
    "src/",
    "adapters/",
    "core/",
    "scripts/",
    "services/ultrathink/",
    "plugins/",
  ],
  realm: ["LICENSE", "NOTICE", "licenses/", "package.json", "adapters/", "src/omp/plugin.ts"],
  // The Cosmo connector is a client of the remote host; the bundle carries the licence and the
  // served-tool contract sources the checkout marker points at, not the host itself.
  cosmo: [
    "LICENSE",
    "README.md",
    "cosmo_host/lib/cosmo_host/tool_catalogue.ex",
    "cosmo_host/lib/cosmo_host/kept_tools.ex",
  ],
};

const EXCLUDED = [
  /(^|\/)(test|tests|fixtures|__snapshots__)\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)(test_[^/]*|[^/]*_test)\.py$/,
  /(^|\/)\.git(ignore|modules|attributes)$/,
];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** 与清单顺序无关的内容摘要。 */
function treeDigest(files) {
  const hash = createHash("sha256");
  for (const [path, digest] of files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(`${path}\0${digest}\n`);
  }
  return hash.digest("hex");
}

function git(cwd, args, input) {
  return execFileSync("git", ["-C", cwd, ...args], { input, maxBuffer: GIT_MAX_BUFFER });
}

/** 没有自带 `.git` 时 `git -C` 会读到外层仓库，所以先检查。 */
function requireCheckout(directory, label) {
  if (!existsSync(join(directory, ".git"))) {
    throw new Error(
      `${label} is not checked out. Run \`git submodule update --init --recursive\`.`,
    );
  }
}

/** pin 提交的全部 blob；只进入文件清单涉及到的嵌套子模块。 */
function listBlobs(repository, commit, include, label, prefix = "") {
  const blobs = [];
  const listing = git(repository, ["ls-tree", "-r", "-z", "--full-tree", commit]).toString("utf8");
  for (const entry of listing.split("\0")) {
    if (entry === "") continue;
    const tab = entry.indexOf("\t");
    const [mode, type, object] = entry.slice(0, tab).split(" ");
    const name = entry.slice(tab + 1);
    const path = `${prefix}${name}`;
    if (type === "commit") {
      if (!include.some((item) => item.startsWith(`${path}/`))) continue;
      const nested = join(repository, name);
      requireCheckout(nested, `${label}/${path}`);
      blobs.push(...listBlobs(nested, object, include, label, `${path}/`));
    } else {
      blobs.push({ path, mode, object, repository });
    }
  }
  return blobs;
}

function readBlobs(repository, blobs) {
  const output = git(
    repository,
    ["cat-file", "--batch"],
    `${blobs.map((blob) => blob.object).join("\n")}\n`,
  );
  let offset = 0;
  return blobs.map((blob) => {
    const headerEnd = output.indexOf(10, offset);
    const [object, type, size] = output.toString("utf8", offset, headerEnd).split(" ");
    if (object !== blob.object || type !== "blob") {
      throw new Error(`cannot read git object ${blob.object} for ${blob.path}`);
    }
    const start = headerEnd + 1;
    offset = start + Number(size) + 1;
    return output.subarray(start, offset - 1);
  });
}

function readLock(repoRoot) {
  const bytes = readFileSync(join(repoRoot, LOCK_PATH));
  return { bytes, connectors: JSON.parse(bytes.toString("utf8")).connectors };
}

function stageConnector(repoRoot, connector, outRoot) {
  const include = CONNECTOR_BUNDLE_FILES[connector.id];
  if (include === undefined) throw new Error(`no bundle file set for connector ${connector.id}`);
  const source = join(repoRoot, connector.submodulePath);
  requireCheckout(source, connector.submodulePath);
  const matched = new Set();
  const selected = listBlobs(source, connector.pinnedSha, include, connector.submodulePath).filter(
    (blob) => {
      const items = include.filter((item) =>
        item.endsWith("/") ? blob.path.startsWith(item) : blob.path === item,
      );
      if (items.length === 0 || EXCLUDED.some((pattern) => pattern.test(blob.path))) return false;
      for (const item of items) matched.add(item);
      return true;
    },
  );
  const unmatched = include.filter((item) => !matched.has(item));
  if (unmatched.length > 0) {
    throw new Error(
      `${connector.submodulePath}: nothing matches ${unmatched.join(", ")} at the pinned commit`,
    );
  }
  const files = [];
  const target = join(outRoot, connector.id);
  for (const [repository, blobs] of Map.groupBy(selected, (blob) => blob.repository)) {
    const contents = readBlobs(repository, blobs);
    blobs.forEach((blob, index) => {
      if (blob.mode === "120000") {
        throw new Error(`${connector.submodulePath}/${blob.path}: symlinks are not bundled`);
      }
      const path = join(target, blob.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents[index]);
      chmodSync(path, blob.mode === "100755" ? 0o755 : 0o644);
      files.push([blob.path, sha256(contents[index])]);
    });
  }
  return { sha: connector.pinnedSha, files: files.length, digest: treeDigest(files) };
}

/** 把锁文件、各 connector 的 pin 内容与回执写进 `outDir`（即包内的 `resources/connectors`）。 */
export function stageConnectors({ repoRoot, outDir }) {
  const lock = readLock(repoRoot);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const receipt = { version: 1, connectors: {} };
  for (const connector of lock.connectors) {
    receipt.connectors[connector.id] = stageConnector(repoRoot, connector, outDir);
  }
  writeFileSync(join(outDir, "connectors.lock.json"), lock.bytes);
  writeFileSync(join(outDir, "connectors.bundle.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

function isNativeBinary(path) {
  const header = Buffer.alloc(4);
  const descriptor = openSync(path, "r");
  try {
    readSync(descriptor, header, 0, 4, 0);
  } finally {
    closeSync(descriptor);
  }
  const magic = header.toString("hex");
  return (
    magic.startsWith("4d5a") || // PE
    ["7f454c46", "cffaedfe", "cefaedfe", "feedface", "feedfacf", "cafebabe"].includes(magic)
  );
}

function walkPackaged(directory, relative, files, problems, label) {
  for (const entry of readdirSync(join(directory, relative), { withFileTypes: true })) {
    const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.name === ".git" || entry.isSymbolicLink()) {
      problems.push(`${label}/${path}: .git entries and symlinks must not be packaged`);
    } else if (entry.isDirectory()) {
      walkPackaged(directory, path, files, problems, label);
    } else {
      const file = join(directory, path);
      // macOS 签名按 signIgnore 跳过这棵树，混入原生二进制会让公证失败。
      if (isNativeBinary(file)) problems.push(`${label}/${path}: native binary`);
      files.push([path, sha256(readFileSync(file))]);
    }
  }
}

/** 校验打包后的 `resources` 目录；返回问题列表，空列表表示通过。 */
export function verifyStagedConnectors({ repoRoot, resourcesDir }) {
  const lock = readLock(repoRoot);
  for (const path of [LOCK_PATH, RECEIPT_PATH]) {
    if (!existsSync(join(resourcesDir, path))) return [`missing ${path}`];
  }
  const problems = [];
  if (!readFileSync(join(resourcesDir, LOCK_PATH)).equals(lock.bytes)) {
    problems.push(`${LOCK_PATH} differs from the repository lock`);
  }
  const receipt = JSON.parse(readFileSync(join(resourcesDir, RECEIPT_PATH), "utf8"));
  const expected = new Set([
    LOCK_PATH,
    RECEIPT_PATH,
    ...lock.connectors.map((connector) => connector.submodulePath),
  ]);
  for (const name of readdirSync(join(resourcesDir, "connectors"))) {
    if (!expected.has(`connectors/${name}`)) problems.push(`unexpected entry connectors/${name}`);
  }
  for (const connector of lock.connectors) {
    const label = connector.submodulePath;
    const root = join(resourcesDir, label);
    const recorded = receipt.connectors?.[connector.id];
    if (recorded?.sha !== connector.pinnedSha) {
      problems.push(`${label}: receipt commit ${recorded?.sha} != pin ${connector.pinnedSha}`);
      continue;
    }
    if (!existsSync(root)) {
      problems.push(`${label}: missing`);
      continue;
    }
    const files = [];
    walkPackaged(root, "", files, problems, label);
    if (files.length !== recorded.files || treeDigest(files) !== recorded.digest) {
      problems.push(`${label}: ${files.length} files do not match the receipt (${recorded.files})`);
    }
    for (const required of [
      connector.checkoutMarker,
      ...(connector.requiredPaths ?? []),
      ...connector.codeCommands.map((command) => command.source),
      ...connector.commandDirs,
    ]) {
      if (!existsSync(join(root, required))) problems.push(`${label}/${required}: missing`);
    }
  }
  return problems;
}

function main(argv) {
  const [command, ...rest] = argv;
  const options = { repoRoot: resolve(import.meta.dirname, "../../..") };
  const positional = [];
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === "--out") options.outDir = resolve(rest[++index]);
    else if (rest[index] === "--repo-root") options.repoRoot = resolve(rest[++index]);
    else positional.push(resolve(rest[index]));
  }
  if (command === "stage" && options.outDir !== undefined) {
    const receipt = stageConnectors(options);
    for (const [id, { sha, files }] of Object.entries(receipt.connectors)) {
      console.log(`[connectors] staged ${id} ${sha.slice(0, 12)} files=${files}`);
    }
    return 0;
  }
  if (command === "verify" && positional[0] !== undefined) {
    const problems = verifyStagedConnectors({ ...options, resourcesDir: positional[0] });
    for (const problem of problems) console.error(`[connectors] ${problem}`);
    if (problems.length === 0) console.log("[connectors] verify ok");
    return problems.length === 0 ? 0 : 1;
  }
  console.error(
    "usage: connectors-package-assets.mjs stage --out <dir> | verify <resourcesDir> [--repo-root <dir>]",
  );
  return 2;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
