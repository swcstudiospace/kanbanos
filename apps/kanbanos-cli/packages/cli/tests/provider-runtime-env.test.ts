import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV,
} from "@kanbanos/provider-node";
import {
  SEA_KANBANOS_BUILTIN_PROVIDER_CONFIG_ASSET_KEY,
  prepareCliProviderRuntimeEnv,
} from "../src/provider-runtime-env.js";

const temporaryDirectories: string[] = [];

test.afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

test("preserves explicitly injected provider runtime paths", async () => {
  const prepared = await prepareCliProviderRuntimeEnv({
    argv: ["--prompt", "hello"],
    env: {
      [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: "/injected/kanbanos-builtin.json",
      [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: "/injected/personal.json",
    },
  });

  assert.deepEqual(prepared, {
    [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: "/injected/kanbanos-builtin.json",
    KANBANOS_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE: "/injected/kanbanos-builtin.json",
    [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: "/injected/personal.json",
  });
});

test("resolves the development KanbanOS Built-in Config and shared Personal Config", async () => {
  const root = await temporaryDirectory();
  const entrypoint = join(root, "apps/kanbanos-cli/packages/cli/src/main.ts");
  const kanbanosBuiltinFilePath = join(root, "config/provider/kanbanos-builtin.json");
  await mkdir(dirname(entrypoint), { recursive: true });
  await mkdir(dirname(kanbanosBuiltinFilePath), { recursive: true });
  // 随包配置按入口真实路径（解析软链接后）定位，入口文件必须真实存在。
  await writeFile(entrypoint, "");
  await writeFile(kanbanosBuiltinFilePath, EMPTY_RELEASE);

  const prepared = await prepareCliProviderRuntimeEnv({
    argv: ["tui"],
    dataBaseDir: join(root, "home"),
    entrypoint,
    env: {},
  });

  // Bundled-only: the config-file env now names the bundled file itself; there is
  // no platform/version/endpoint Active cache anymore.
  assert.equal(
    prepared[KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV],
    await realpath(kanbanosBuiltinFilePath),
  );
  assert.equal(
    prepared[KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV],
    join(root, "home/.kanbanos/v2/provider_config.json"),
  );
  const activeFilePath = prepared[KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV];

  const loginPrepared = await prepareCliProviderRuntimeEnv({
    argv: ["login"],
    dataBaseDir: join(root, "home"),
    entrypoint,
    env: {},
  });
  assert.equal(loginPrepared[KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV], activeFilePath);
  const logoutPrepared = await prepareCliProviderRuntimeEnv({
    argv: ["logout"],
    dataBaseDir: join(root, "home"),
    entrypoint,
    env: {},
  });
  assert.equal(logoutPrepared[KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV], activeFilePath);
  // 临时目录本身可能经过软链接（macOS 的 /tmp、/var），随包配置报告的是真实路径。
  assert.equal(
    prepared.KANBANOS_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE,
    await realpath(kanbanosBuiltinFilePath),
  );
  await assert.rejects(access(join(dirname(activeFilePath!), "kanbanos-builtin-refresh.json")));
});

test("materializes the SEA config in the fixed environment resource path", async () => {
  const root = await temporaryDirectory();
  const kanbanosBuiltinContent = EMPTY_RELEASE;
  let reads = 0;
  const prepared = await prepareCliProviderRuntimeEnv({
    argv: ["--prompt", "hello"],
    dataBaseDir: root,
    env: {},
    sea: {
      getAsset(key, encoding) {
        assert.equal(key, SEA_KANBANOS_BUILTIN_PROVIDER_CONFIG_ASSET_KEY);
        assert.equal(encoding, "utf8");
        reads += 1;
        return kanbanosBuiltinContent;
      },
      isSea: () => true,
    },
  });

  const kanbanosBuiltinFilePath = prepared[KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV];
  assert.ok(kanbanosBuiltinFilePath);
  assert.deepEqual(
    JSON.parse(await readFile(kanbanosBuiltinFilePath, "utf8")),
    JSON.parse(kanbanosBuiltinContent),
  );
  assert.equal(reads, 1);
  const resource = join(
    root,
    ".kanbanos",
    "v2",
    "runtime",
    "provider",
    "bundled",
    "kanbanos-builtin.json",
  );
  // Bundled-only: the materialized resource IS the config file (no Active cache copy).
  assert.equal(resource, kanbanosBuiltinFilePath);
  assert.deepEqual(JSON.parse(await readFile(resource, "utf8")), JSON.parse(kanbanosBuiltinContent));
  assert.equal(prepared.KANBANOS_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE, resource);
  await assert.rejects(access(join(dirname(kanbanosBuiltinFilePath), "kanbanos-builtin-refresh.json")));
});

test("does not resolve provider assets for commands that do not run Core", async () => {
  assert.deepEqual(
    await prepareCliProviderRuntimeEnv({
      argv: ["doctor", "--json"],
      env: {},
    }),
    {},
  );
  for (const flag of ["--help", "-h", "--version", "-v"]) {
    assert.deepEqual(
      await prepareCliProviderRuntimeEnv({
        argv: [flag],
        env: {},
      }),
      {},
    );
  }
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "kanbanos-cli-provider-runtime-"));
  temporaryDirectories.push(directory);
  return directory;
}

const EMPTY_RELEASE =
  '{"schemaVersion":1,"revision":1,"config":{"providerConfigRules":{"templateRules":[],"providerRules":[]},"modelConfigRules":{"modelRules":[],"modelApiRules":[],"providerSiteRules":[],"templateModelRules":[],"builtinProviderModelRules":[]}}}';
