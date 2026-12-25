import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ProviderConfig,
  ProviderConfigMap,
  ZhipuAccountAccessConfig,
  createAccountProviderConfigSnapshot,
} from "@kanbanos/provider";
import { kanbanosProviderUpdateAccountConfigParamsSchema } from "@kanbanos/shared";
import {
  KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV,
  KANBANOS_BUILTIN_RELEASE_SCHEMA_VERSION,
  createNodeModelSelectionFacade,
} from "@kanbanos/provider-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSharedKanbanOSCredentialStore,
  type SharedKanbanOSCredentialStore,
} from "@kanbanos/adapters/auth";
import {
  parseProcessAccountProviderConfigSnapshot,
  startProcessProviderRegistryRuntime,
} from "../src/app/process-provider-registry-runtime.js";
import {
  standaloneAccountAuthSourceCredentialKey,
  standaloneAccountIdentityCredentialKey,
  standaloneAccountProviderCredentialKey,
} from "../src/app/standalone-account-provider-runtime.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("process provider registry runtime", () => {
  it("Standalone 只用随包 Built-in，不下载远端 Release；Managed Worker 不下载", async () => {
    const root = await temporaryDirectory();
    const builtin = JSON.parse(
      await readFile(
        new URL("../../../../../config/provider/kanbanos-builtin.json", import.meta.url),
        "utf8",
      ),
    );
    const bundled = join(root, "bundled.json");
    const active = join(root, "active.json");
    await writeFile(bundled, JSON.stringify(builtin));
    await writeFile(active, JSON.stringify(builtin));
    const fileRevision = builtin.revision as number;
    builtin.revision += 1;
    const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(
        String(url).includes("/api/v1/client/configs?") ? "Bearer <redacted>" : null,
      );
      if (String(url).includes("/api/v1/client/configs?"))
        return new Response(
          JSON.stringify({
            code: 0,
            data: { configs: { builtin_provider_config_json: "https://cdn.example.com/new.json" } },
          }),
        );
      return new Response(JSON.stringify(builtin));
    });
    const credentialStore = createSharedKanbanOSCredentialStore({
      env: { KANBANOS_DATA_BASE_DIR: root, KANBANOS_CREDENTIAL_SECRET: "process-registry-test" },
    });
    await credentialStore.save("kanbanosjwttoken", "fixture-cli-config");
    // Production wiring (prepareCliProviderRuntimeEnv) points BOTH env vars at
    // the bundled file; the legacy active cache path is never referenced.
    const env = {
      [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: bundled,
      [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: join(root, "personal.json"),
      KANBANOS_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE: bundled,
    };
    const runtime = await startProcessProviderRegistryRuntime(env, {
      standalone: {
        credentialStore,
        request,
        legacyCliUserConfigFilePath: join(root, "absent.json"),
      },
    });
    try {
      // Bundled-only: even though the remote would offer revision + 1, the
      // standalone runtime never fetches it and the Registry stays on the
      // bundled revision; neither the bundled nor the legacy active file moves.
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(request).not.toHaveBeenCalled();
      const snapshot = runtime.runtime.registryService.getSnapshot()!;
      expect(snapshot.config.kanbanosBuiltinRevision).toMatch(`kanbanos-builtin:${fileRevision}:`);
      expect(snapshot.account.basedOnKanbanOSBuiltinRevision).toBe(
        snapshot.config.kanbanosBuiltinRevision,
      );
      expect(JSON.parse(await readFile(bundled, "utf8")).revision).toBe(fileRevision);
      const worker = await startProcessProviderRegistryRuntime(env);
      try {
        expect(worker.snapshot.config.kanbanosBuiltinRevision).toBe(
          snapshot.config.kanbanosBuiltinRevision,
        );
        expect(request).not.toHaveBeenCalled();
      } finally {
        worker.dispose();
      }
    } finally {
      runtime.dispose();
    }
  });
  it("Standalone 无凭据时 Built-in 文件更新仍重新解析 Account 并整体发布 Registry", async () => {
    const root = await temporaryDirectory();
    const builtin = JSON.parse(
      await readFile(
        new URL("../../../../../config/provider/kanbanos-builtin.json", import.meta.url),
        "utf8",
      ),
    );
    const filePath = join(root, "builtin.json");
    await writeFile(filePath, JSON.stringify(builtin));
    const credentialStore = createSharedKanbanOSCredentialStore({
      env: { KANBANOS_DATA_BASE_DIR: root },
    });
    const runtime = await startProcessProviderRegistryRuntime(
      {
        [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: filePath,
        [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: join(root, "personal.json"),
      },
      { standalone: { credentialStore, legacyCliUserConfigFilePath: join(root, "absent.json") } },
    );
    try {
      const tmpPath = join(root, "builtin.json.tmp");
      const writeAtomically = async () => {
        await writeFile(tmpPath, JSON.stringify(builtin));
        await rename(tmpPath, filePath);
      };
      // 单次原子替换可能在 watcher 就绪前丢失（竞态），无第二次写入即无法恢复。
      // 故用有界重试环：每轮先 await 一次递增 revision 的原子写入，再短等快照；
      // 写入不与计时器 race（race 的失败者不会被取消，会与下一轮写同一 tmpPath 竞争），
      // 全部写入均已 await 后才进入 finally 的 dispose，不留任何在途 rename 竞争，
      // 失败时抛出最后一次等待的错误。递增 revision 保证每次重试都是新内容而非同内容重写。
      // F-19 (review): 重试预算 2×1.5s 观察窗 + 收尾追平窗单独的 6s waitFor（timeout: 6_000）共约 9s，并给本 it 显式 20s 超时，为 finally 的 dispose 与 afterEach 清理留余量，
      // 避免诊断错误被 Vitest 默认 5s 超时吞掉。
      // 最多两次写入、每次固定 1.5s 等待窗：先写一次递增 revision 并等快照发布，
      // 仅当该写未被观察到才写第二次，避免 watcher 迟滞时每轮无条件递增+重写。
      // 观察谓词保留精确契约：只认当前轮写入的精确 revision（== initial+attempts），
      // 收尾再有界轮询等快照追平最后一次落盘写入后才做 getProvider 断言——
      // “>= 任一新 revision”会放行快照尚未反映盘上最新写入的过期快照。
      const initialRevision = builtin.revision as number;
      // F-29 (review): pin the expected suffix from the initial snapshot.
      const initialSnapshot = runtime.runtime.registryService.getSnapshot();
      expect(initialSnapshot, "initial snapshot must be present to pin suffix").toBeDefined();
      const initialSuffix = initialSnapshot!.config.kanbanosBuiltinRevision.split(":").slice(2).join(":");
      // F-22: pin only a suffix the poll parser accepts — an invalid-char/colon suffix fails here naming the format change, not as a masked shape regression in the poll loop (and a tampered invalid suffix is never pinned as expected).
      const initialPin = /^kanbanos-builtin:(\d+):([A-Za-z0-9._-]+)$/.exec(initialSnapshot!.config.kanbanosBuiltinRevision);
      expect(initialPin && initialPin[2] === initialSuffix && !/^0\d/.test(initialPin[1]) && initialPin[1].length <= 16, "initial snapshot suffix must match parseBuiltinRevision shape [A-Za-z0-9._-] (no colon/invalid chars), got: " + initialSnapshot!.config.kanbanosBuiltinRevision).toBeTruthy();
      expect(initialSuffix, "initial snapshot suffix must be non-empty").not.toBe("");
      // F-15 (review round-3): the retry guarantee "incrementing revision
      // ensures new content" only holds for safe integers — at/above 2^53
      // `+1` is lost (2^53+1===2^53), the rewrite is byte-identical and the
      // watcher may legitimately coalesce it, and String(number) would not
      // round-trip the snapshot's digit string. Fail loudly here instead
      // of silently defeating the retry (and the exact-string comparisons).
      expect(Number.isSafeInteger(initialRevision), `initial revision must be a safe integer, got ${initialRevision}`).toBe(true);
      let observed = false;
      let attempts = 0;
      // F-19 (review): count writes actually issued — `attempts` diverges
      // from issued writes on the snapNow catch-up path.
      let issuedWrites = 0;
      // F-17: pin the exact revision each attempt issued (const per write),
      // never re-read the mutable `builtin` object at assertion time.
      let lastIssuedRevision = initialRevision;
      // F-11: last stale-snapshot diagnostics recorded inside the retry loop so
      // a fatal throw reports attempts + last disk/snapshot revision, not nothing.
      let lastStaleSnapshotRevision: string | undefined;
      let lastStaleDiskRevision: number | undefined;
      // F-5 (round-3): diagnostics recorded inside the poll, not re-read in catch.
      let polledSnapshotRevision: string | undefined;
      let polledAccountMismatch = false;
      // F-16 (review): fatality of the last COMPLETELY captured poll,
      // decided inside assertObservedExact from that poll's own snapshot.
      // A later invocation that throws on a momentarily-undefined snapshot
      // must not reset this (entry resets of the two vars above did).
      let polledFatalKind: "shape" | "mismatch" | null = null;
      // F-13 (this round): strict full-string revision parse — anchored,
      // no leading zeros, suffix required, and compared as digit strings
      // (never Number(), which loses precision beyond MAX_SAFE_INTEGER
      // and would let a tampered 'kanbanos-builtin:123:evil'-style or
      // oversized revision pass/fail spuriously).
      const parseBuiltinRevision = (value: string | undefined): string | null => {
        if (typeof value !== "string") return null;
        // F-15 (review): reject leading zeros instead of normalising them
        // away — a non-canonical 'kanbanos-builtin:000123:...' spelling must
        // not satisfy the exact String(expectedRevision) comparison.
        const m = /^kanbanos-builtin:(\d+):([A-Za-z0-9._-]+)$/.exec(value);
        // F-19 (review round-4): bound digit length/value — an oversized
        // tampered revision is a shape failure here, not a confusing
        // exact-string mismatch against String(expected).
        if (!m || /^0\d/.test(m[1]) || m[1].length > 16 || BigInt(m[1]) > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        return m[1];
      };
      const assertObservedExact = (expectedRevision: number) => {
        const next = runtime.runtime.registryService.getSnapshot();
        if (!next) {
          // F-28 (review): the LAST poll is undefined — reset fatality so
          // a stale shape/mismatch from an earlier poll in this attempt
          // cannot fail fast, and a stale null cannot mask a shape fail.
          polledFatalKind = null; polledSnapshotRevision = undefined; polledAccountMismatch = false;
          throw new Error("snapshot momentarily undefined (mid-republish); retrying poll");
        }
        polledSnapshotRevision = next.config.kanbanosBuiltinRevision;
        polledAccountMismatch = next.account.basedOnKanbanOSBuiltinRevision !== next.config.kanbanosBuiltinRevision;
        const parsed = parseBuiltinRevision(next.config.kanbanosBuiltinRevision);
        // F-21 (review) + F-15 (this round): a transient unparseable
        // revision on one poll is retried by waitFor within the window
        // (a mid-republish snapshot can carry a partial revision), but a
        // present-but-unparseable revision still failing when the window
        // expires is a fatal shape regression — record "shape" from this
        // captured poll so the loop catch fails fast instead of burning
        // the second retry window and the final catch-up window.
        polledFatalKind =
          parsed === null
            ? "shape"
            : polledAccountMismatch && parsed === String(expectedRevision)
              ? "mismatch"
              : null;
        expect(parsed).toBe(String(expectedRevision));
        expect(polledAccountMismatch).toBe(false);
      };
      for (let attempt = 0; attempt < 2 && !observed; attempt++) {
        // F-17: reset poll-recorded diagnostics per attempt so a momentarily
        // undefined first poll cannot attribute the prior attempt's values.
        polledSnapshotRevision = undefined;
        polledAccountMismatch = false;
        polledFatalKind = null;
        attempts += 1;
        const issuedRevision = initialRevision + attempts;
        // F-19 (review round-4): recheck EVERY issued revision, not only
        // the initial one — initial=MAX_SAFE-1 passes once, attempt 2
        // reaches MAX_SAFE and the catch-up write would overflow to 2^53.
        expect(Number.isSafeInteger(issuedRevision), `issued revision must be a safe integer, got ${issuedRevision}`).toBe(true);
        builtin.revision = issuedRevision;
        lastIssuedRevision = issuedRevision;
        await writeAtomically();
        issuedWrites += 1;
        try {
          await vi.waitFor(() => assertObservedExact(issuedRevision), { timeout: 1_500, interval: 100 }); // F-14: pinned const, not recomputed attempts arithmetic
          observed = true;
        } catch (loopError) {
          // F-31/F-11: fatal only when (a) the snapshot revision is unparseable
          // (shape regression), or (b) the snapshot has caught up to this
          // attempt's revision but the account still mismatches. A parseable
          // but stale revision (snapRev < expected) is not-yet-caught-up and
          // retried even if that stale snapshot is internally mismatched.
          // F-12: diagnostics come ONLY from values recorded inside the poll
          // (polledSnapshotRevision/polledAccountMismatch) plus the revision
          // this attempt itself issued to disk — never a fresh getSnapshot()/
          // disk re-read here, which could describe a different snapshot
          // than the one that timed out and misattribute the failure.
          // F-17 (review round): decide fatality from the SAME polled
          // snapshot the diagnostics report (polledSnapshotRevision /
          // polledAccountMismatch, recorded inside the poll) — never a
          // fresh getSnapshot() after the timeout, which could count a
          // publish landing between poll and catch (or a shape regression
          // cleared by catch time) against a different snapshot than the
          // one that timed out, weakening the exact-revision contract.
          lastStaleSnapshotRevision = polledSnapshotRevision;
          lastStaleDiskRevision = lastIssuedRevision;
          // F-13/F-14 (this round): a present-but-unparseable CURRENT
          // revision is a genuine shape regression and FAILS HERE with
          // the loop error as cause (via polledFatalKind below), instead
          // of consuming the retry budget silently until the final
          // window. A momentarily absent snapshot
          // (polledSnapshotRevision === undefined, mid-republish) is
          // NOT fatal here — it is retried/caught up in the final window
          // below; a caught-up account mismatch also fails here.
          // F-16 (review): fatality comes from the last completely captured
          // poll (polledFatalKind, set inside assertObservedExact), not from
          // re-deriving it from possibly-reset polled vars in this catch.
          if (polledFatalKind === "mismatch" || polledFatalKind === "shape") {
            throw new Error(
              `builtin snapshot shape regression after ${attempts} attempts (latest on disk=${String(lastStaleDiskRevision ?? "unknown")}, snapshot=${String(lastStaleSnapshotRevision ?? polledSnapshotRevision ?? "none")})`,
              { cause: loopError instanceof Error ? loopError : undefined },
            );
          }
          // 未观察到本轮写入：下一轮递增 revision 重写；末轮失败由下方收尾追平窗（单独 6s waitFor，timeout: 6_000）再等。
        }
      }
      // 收尾追平窗对两种结局都执行：已观察时立即通过，未观察时先补一次写入再给额外
      // 6s waitFor 窗（合计至多 2×1.5s 循环观察 + 6s 收尾 ≈9s）才判定失败——不得在此先抛 !observed，否则该窗永不可达。
      // F-3 (round-1) + F-12 (round-2): the final assertion must enforce the same
      // exact contract as the loop, not >= on a snapshot read once. Re-read the
      // file on every poll and require snapshot revision == on-disk revision at
      // that moment; if the watcher coalesced past a loop revision (or an external
      // writer moves the file) the disk target moves with the newest write.
      // F-12: retain the last disk revision observed by the polling assertion and
      // report it in the failure diagnostic — a single pre-read value would pin a
      // stale revision while the waitFor failed against the fresh disk value.
      let lastObservedDiskRevision: string | undefined;
      let lastDiskReadError: string | undefined;
      // F-11: snapshot revision last seen inside the poll; the diagnostic must
      // not re-read getSnapshot() once outside the poll (it may have moved).
      let lastPolledSnapshotRevision: string | undefined;
      // F-13: no new write was issued between loop and catch-up, so a watcher
      // that coalesced/lagged past both 1.5s windows needs a fresh write to
      // observe; issue one and pin its revision as the fixed target instead
      // of re-reading disk as the moving target on every poll.
      // F-17: pin the last revision actually issued this attempt; only
      // issue a third write when the snapshot has not already caught up
      // to it (a loop write landing just after its window counts).
      // F-14: if the loop never observed a write, issue one fresh write so a
      // watcher that only reacts to a fresh write can publish it in the final window.
      if (!observed) {
        // F-16 (review): re-check a FRESH snapshot before the third write —
        // the loop's last write may have been published after its waitFor
        // timed out but before this point; issuing another write would
        // bump the revision and weaken the exact-revision intent. The
        // dead in-poll branch that claimed this case is removed above.
        const freshSnap = runtime.runtime.registryService.getSnapshot();
        const freshMatches =
          !!freshSnap &&
          parseBuiltinRevision(freshSnap.config.kanbanosBuiltinRevision) ===
            String(lastIssuedRevision) &&
          freshSnap.account.basedOnKanbanOSBuiltinRevision ===
            freshSnap.config.kanbanosBuiltinRevision;
        if (freshMatches && freshSnap.config.kanbanosBuiltinRevision.split(":").slice(2).join(":") === initialSuffix) {
          observed = true;
        } else {
          const freshRevision = lastIssuedRevision + 1;
          expect(Number.isSafeInteger(freshRevision), `catch-up issued revision must be a safe integer, got ${freshRevision}`).toBe(true);
          builtin.revision = freshRevision;
          lastIssuedRevision = freshRevision;
          await writeAtomically();
          issuedWrites += 1;
        }
      }
      let expectedDiskRevision = lastIssuedRevision; // F-23: may adopt a newer external revision (below) instead of burning the full window
      const assertObservedMatchesDisk = async () => {
        // F-13: snapshot -> disk -> snapshot again; if the snapshot moved
        // during the async disk read the pair is not atomic, so retry the
        // poll instead of failing a correct snapshot as stale (or vice versa).
        const beforeRead = runtime.runtime.registryService.getSnapshot();
        if (!beforeRead) {
          lastPolledSnapshotRevision = undefined;
          lastDiskReadError = "Error: snapshot momentarily undefined before disk read (mid-republish); retrying poll";
          throw new Error("snapshot momentarily undefined before disk read (mid-republish); retrying poll");
        }
        // F-21 (review): compare the disk revision as an exact digit
        // STRING from the raw file text — JSON.parse as Number loses
        // precision beyond 2^53, so an oversized external disk value
        // could spuriously equal the expected Number.
        let diskRevision: string;
        try {
          const rawDisk = await readFile(filePath, "utf8");
          // F-23: read the TOP-LEVEL revision via JSON.parse — a raw regex picks the first "revision" anywhere (nested fields first would compare the wrong field); require a safe integer so String() is exact.
          const topRevision = (() => { let depth = 0, inStr = false, esc = false, str = "", expectKey = false, pendingKey = false; for (let i = 0; i < rawDisk.length; i++) { const ch = rawDisk[i]; if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') { inStr = false; if (depth === 1 && expectKey) { pendingKey = str === "revision"; expectKey = false; } str = ""; } else str += ch; continue; } if (ch === '"') { inStr = true; str = ""; if (depth === 1) expectKey = true; continue; } if (ch === "{" || ch === "[") depth++; else if (ch === "}" || ch === "]") depth--; else if (ch === ":" && depth === 1 && pendingKey) { let j = i + 1; while (j < rawDisk.length && /\s/.test(rawDisk[j])) j++; let k = j; while (k < rawDisk.length && /[0-9-]/.test(rawDisk[k])) k++; return rawDisk.slice(j, k); } else if (ch === "," && depth === 1) pendingKey = false; } return null; })();
          if (!topRevision || !/^(0|[1-9]\d*)$/.test(topRevision) || BigInt(topRevision) > BigInt(Number.MAX_SAFE_INTEGER) || String(Number(topRevision)) !== topRevision) throw new Error("disk top-level revision missing/non-safe-integer/inexact digit string");
          diskRevision = topRevision;
        } catch (readError) {
          // F-19: keep the last successfully-read disk revision for the
          // diagnostic (do not blank it); a parse error here is a torn
          // read the atomic rename should prevent — it is surfaced via
          // lastDiskReadError in the failure diagnostic, not hidden.
          lastDiskReadError = readError instanceof Error ? `${readError.name}: ${readError.message}` : String(readError);
          throw readError;
        }
        const afterRead = runtime.runtime.registryService.getSnapshot();
        if (!afterRead) {
          lastPolledSnapshotRevision = undefined;
          lastObservedDiskRevision = diskRevision;
          lastDiskReadError = "Error: snapshot momentarily undefined after disk read (mid-republish); retrying poll";
          throw new Error("snapshot momentarily undefined after disk read (mid-republish); retrying poll");
        }
        if (afterRead.config.kanbanosBuiltinRevision !== beforeRead.config.kanbanosBuiltinRevision) {
          lastPolledSnapshotRevision = afterRead.config.kanbanosBuiltinRevision;
          // F-19: record the disk revision actually read and a distinct
          // transient marker — do not leave a stale prior lastDiskReadError
          // (or undefined) to mask this poll in the final diagnostic, and
          // do not conflate it with a genuine disk read/parse error above.
          lastObservedDiskRevision = diskRevision;
          lastDiskReadError = "Error: snapshot changed during disk read; retrying poll";
          throw new Error("snapshot changed during disk read; retrying poll");
        }
        lastDiskReadError = undefined;
        lastObservedDiskRevision = diskRevision;
        if (diskRevision !== String(expectedDiskRevision)) { const dn = Number(diskRevision); if (Number.isSafeInteger(dn) && String(dn) === diskRevision && dn > expectedDiskRevision) { expectedDiskRevision = dn; lastDiskReadError = "Error: disk revision advanced past pinned target; adopting newer external revision and retrying poll"; throw new Error("disk revision advanced past pinned target; adopting newer external revision and retrying poll"); } expect(diskRevision).toBe(String(expectedDiskRevision)); } // F-23: adopt newer external disk revision; F-17/F-21 exact digit-string requirement otherwise
        // F-12: exact-revision contract (same == as the loop above) — the
        // snapshot must equal the pinned issued revision, not merely
        // reach it as a floor; a snapshot ahead (external/concurrent
        // write) fails this poll instead of masking the issued write.
        const next = afterRead;
        lastPolledSnapshotRevision = next.config.kanbanosBuiltinRevision;
        expect(parseBuiltinRevision(next.config.kanbanosBuiltinRevision)).toBe(String(expectedDiskRevision));
        // F-29 (review): suffix must match the initial snapshot's suffix —
        // correct digits with a corrupted suffix is not 'caught up'.
        expect(next.config.kanbanosBuiltinRevision.split(":").slice(2).join(":")).toBe(initialSuffix);
        expect(next.account.basedOnKanbanOSBuiltinRevision).toBe(next.config.kanbanosBuiltinRevision);
        // F-7/F-15: assert provider state against this same captured snapshot:
        // pin the snapshot identity (revision+account) around the getProvider()
        // read inside this poll, and fail/retry the poll if a newer snapshot
        // replaced `next` in between, so pass/fail never mixes snapshots.
        const pinnedRevision = next.config.kanbanosBuiltinRevision;
        // F-16 (continued): pin to the fixed expected revision, not merely
        // snapshot-before == snapshot-after; re-read disk after getProvider
        // so an external write before/after the provider read fails here.
        expect(parseBuiltinRevision(pinnedRevision)).toBe(String(expectedDiskRevision));
        const provider = runtime.runtime.registryService.getProvider("account:bigmodel-individual-coding-plan");
        const after = runtime.runtime.registryService.getSnapshot();
        if (!after) {
          lastPolledSnapshotRevision = undefined;
          lastDiskReadError = "Error: snapshot momentarily undefined after getProvider (mid-republish); retrying poll";
          throw new Error("snapshot momentarily undefined after getProvider (mid-republish); retrying poll");
        }
        if (after.config.kanbanosBuiltinRevision !== pinnedRevision) { const an = parseBuiltinRevision(after.config.kanbanosBuiltinRevision); if (an && Number(an) > expectedDiskRevision) { expectedDiskRevision = Number(an); lastDiskReadError = "Error: snapshot advanced after getProvider to newer external revision; adopting and retrying poll"; throw new Error("snapshot advanced after getProvider; adopting newer external revision and retrying poll"); } } // F-23
        expect(after.config.kanbanosBuiltinRevision).toBe(pinnedRevision);
        expect(after.account.basedOnKanbanOSBuiltinRevision).toBe(pinnedRevision);
        // F-30 (review): no second post-getProvider disk read — a
        // concurrent writer/watcher rename landing there spuriously
        // failed a correct poll until the 6s timeout, masking the real
        // failure. Snapshot identity is already pinned around getProvider.
        lastObservedDiskRevision = diskRevision;
        expect(provider).toBeUndefined();
      };
      try {
        // F-20 (round-2) + F-13 (review): interval must exceed one poll's
        // two sequential disk reads on a loaded Windows runner, and the
        // window must fit a full snapshot->disk->provider->disk sequence —
        // the prior 1.5s timeout expired mid-poll (two disk reads plus
        // getProvider per poll can exceed 1.5s) and masked the diagnostic
        // behind the waitFor timeout. Use the intended separate 6s window.
        // F-18 (review): interval 500 exceeds one poll's two disk reads
        // on loaded Windows runners (the prior 100 let polls overlap in
        // practice and the timeout masked the real failure).
        await vi.waitFor(assertObservedMatchesDisk, { timeout: 6_000, interval: 500 });
      } catch (error) {
        throw new Error(
          // F-20 (round-2): derive issued writes from the pinned revision
          // arithmetic, not the attempts counter — a snapNow catch-up sets
          // observed without a third write, so attempts alone misreports.
          // F-19 (review): report issued writes (not loop attempts) as the
          // count — a snapNow catch-up sets observed without a third write,
          // so attempts and the issued floor (initial+issuedWrites) diverge.
          `builtin snapshot did not catch up after ${issuedWrites} issued writes (loop attempts=${attempts}, issued floor=${expectedDiskRevision}, latest successfully-read on disk=${String(lastObservedDiskRevision ?? "unknown")}${lastDiskReadError ? `, last disk read error=${lastDiskReadError}` : ""}, snapshot=${String(lastPolledSnapshotRevision ?? lastStaleSnapshotRevision ?? "none")})`,
          { cause: error ?? undefined },
        );
      }
    } finally {
      runtime.dispose();
    }
    // F-13 (review): explicit 20s test budget (2×1.5s loop + 6s catch-up ≈9s
    // plus dispose/cleanup) so the default 5s timeout cannot mask the diagnostic.
  }, 20_000);
  it("真实 Built-in 下完整状态跨协议往返；仅切 current 即更新 Worker 的有效选择", async () => {
    const root = await temporaryDirectory();
    const runtime = await startProcessProviderRegistryRuntime({
      [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: fileURLToPath(
        new URL("../../../../../config/provider/kanbanos-builtin.json", import.meta.url),
      ),
      [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: join(root, "personal.json"),
    });
    const personal = "account:bigmodel-individual-coding-plan";
    const team = "account:bigmodel-team-coding-plan";
    const original = Object.freeze({
      providerId: personal,
      modelId: "GLM-5.3",
      options: Object.freeze({ reasoningLevel: "high" }),
    });
    const facade = createNodeModelSelectionFacade(runtime.runtime.registryService);
    const providers = new ProviderConfigMap(
      [personal, team].map((id) => [
        id,
        new ProviderConfig({ access: new ZhipuAccountAccessConfig({ entitled: true }) }),
      ]),
    );
    const revisions = new Set<string>();
    try {
      for (const current of [personal, team, personal]) {
        const snapshot = createAccountProviderConfigSnapshot(
          runtime.snapshot.config.kanbanosBuiltinRevision,
          providers,
          {
            [personal]: {
              availability: "available",
              entitled: true,
              current: current === personal,
            },
            [team]: { availability: "available", entitled: true, current: current === team },
          },
        );
        revisions.add(snapshot.revision);
        const wire = kanbanosProviderUpdateAccountConfigParamsSchema.parse(
          JSON.parse(
            JSON.stringify({
              ...snapshot,
              providers: Object.fromEntries(
                [...snapshot.providers.entries()].map(([id, config]) => [id, config.toJSON()]),
              ),
            }),
          ),
        );
        await runtime.syncAccountProviderConfig(parseProcessAccountProviderConfigSnapshot(wire));
        expect(runtime.runtime.registryService.getProvider(current)).toBeDefined();
        expect(
          runtime.runtime.registryService.getProvider(current === personal ? team : personal),
        ).toBeUndefined();
        expect(
          facade.getView(undefined, undefined, { selection: original }).effectiveSelection,
        ).toEqual({ ...original, providerId: current });
        expect(original.providerId).toBe(personal);
      }
      expect(revisions.size).toBe(2);
    } finally {
      runtime.dispose();
    }
  });

  it("解析独立同步的 Account Provider Config", () => {
    const states = {
      account: { availability: "available", entitled: true, current: false },
    } as const;
    const parsed = parseProcessAccountProviderConfigSnapshot({
      revision: "account-1",
      basedOnKanbanOSBuiltinRevision: "kanbanos-builtin:1",
      states,
      providers: {
        account: {
          access: { type: "zhipu-account", entitled: true },
          builtinModelIds: ["model-a"],
        },
      },
    });

    expect(
      Object.fromEntries(
        [...parsed.providers.entries()].map(([id, config]) => [id, config.toJSON()]),
      ),
    ).toEqual({
      account: {
        access: { type: "zhipu-account", entitled: true },
        builtinModelIds: ["model-a"],
      },
    });
    expect(parsed.basedOnKanbanOSBuiltinRevision).toBe("kanbanos-builtin:1");
    expect(parsed.states).toEqual(states);
  });

  it("独立 Account Config 同步拒绝 API Provider", () => {
    expect(() =>
      parseProcessAccountProviderConfigSnapshot({
        revision: "account-invalid",
        basedOnKanbanOSBuiltinRevision: "kanbanos-builtin:1",
        providers: {
          api: {
            access: {
              type: "api-key",
              apiKey: "must-not-enter-account-source",
            },
          },
        },
      }),
    ).toThrow();
  });

  it("独立 Account Config 只接受 entitlement 与账号特定模型成员", () => {
    expect(() =>
      parseProcessAccountProviderConfigSnapshot({
        revision: "account-invalid-static-field",
        basedOnKanbanOSBuiltinRevision: "kanbanos-builtin:1",
        providers: {
          account: {
            access: { type: "zhipu-account", entitled: true },
            label: "不得由 Account Source 覆盖",
          },
        },
      }),
    ).toThrow();
  });

  it("未注入 Provider Config 路径时拒绝启动", async () => {
    await expect(startProcessProviderRegistryRuntime({})).rejects.toThrow(
      "缺少进程 Provider Registry",
    );
  });

  it("Personal 文件损坏时保留原文件并以内存空配置启动", async () => {
    const root = await temporaryDirectory();
    const kanbanosBuiltinFilePath = join(root, "kanbanos-builtin.json");
    const personalFilePath = join(root, "personal.json");
    await writeFile(
      kanbanosBuiltinFilePath,
      JSON.stringify(kanbanosBuiltinRelease({ providers: {}, templates: {}, models: [] })),
    );
    await writeFile(personalFilePath, "{not-json");
    const started = await startProcessProviderRegistryRuntime({
      [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: kanbanosBuiltinFilePath,
      [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: personalFilePath,
    });
    try {
      expect(started.configuredDefaultModelSelection).toBeUndefined();
      expect(await readFile(personalFilePath, "utf8")).toBe("{not-json");
      await expect(
        started.modelSelectionConfigRepository.saveConfiguredDefault(undefined),
      ).rejects.toThrow();
    } finally {
      started.dispose();
    }
    await expect(started.modelSelectionConfigRepository.read()).rejects.toThrow("已 dispose");
    await expect(started.runtime.start()).rejects.toThrow("已 dispose");
  });

  it("从进程环境启动一份 Registry，并由调用方持有生命周期", async () => {
    const root = await temporaryDirectory();
    const kanbanosBuiltinFilePath = join(root, "kanbanos-builtin.json");
    const personalFilePath = join(root, "personal.json");
    await writeFile(
      kanbanosBuiltinFilePath,
      JSON.stringify(
        kanbanosBuiltinRelease({
          providers: {
            account: {
              group: "zai-family",
              access: {
                type: "zhipu-account",
                accountType: "zai",
                mode: "individual-coding-plan",
              },
              api: {
                type: "anthropic-messages",
                baseUrl: "https://account.example.com",
              },
              builtinModelIds: ["model-a"],
            },
          },
          templates: {
            "kanbanos-template": {
              access: { type: "api-key" },
              api: {
                type: "anthropic-messages",
                baseUrl: "https://api.example.com",
              },
              builtinModelIds: ["model-a"],
            },
          },
          models: [
            {
              modelMatch: "model-a",
              config: {
                enabled: true,

                properties: {
                  requiresMfjsToolSchema: false,
                  contextWindow: 200000,
                  inputFormat: {
                    supportsText: true,
                    supportsImage: false,
                    supportsVideo: false,
                    supportsAudio: false,
                    supportsPdf: false,
                  },
                  outputFormat: { supportsText: true },
                  supportsToolCall: true,
                  supportsJsonSchemaOutput: true,
                  supportsNativeWebSearch: false,
                  supportsMidConversationSystem: false,
                },
                optionSpecs: {
                  reasoningLevel: { values: ["disabled"], map: "{}" },
                  maxOutputTokens: {
                    max: 32000,
                    map: '{"max_completion_tokens":maxOutputTokens}',
                  },
                },
              },
            },
          ],
        }),
      ),
      "utf8",
    );
    await writeFile(
      personalFilePath,
      JSON.stringify(
        personalRelease([
          {
            providerId: "personal-api",
            templateId: "kanbanos-template",
            config: {
              group: "standard-personal",
              access: { type: "api-key", apiKey: "secret" },
            },
          },
        ]),
      ),
      "utf8",
    );

    const started = await startProcessProviderRegistryRuntime({
      [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: kanbanosBuiltinFilePath,
      [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: personalFilePath,
    });

    expect(started?.snapshot.registry.providers).toHaveLength(1);
    expect(started?.runtime.registryService.getModel("personal-api", "model-a")).toBeDefined();
    started?.accountSource.replace(
      {
        revision: "account-access-1",
        basedOnKanbanOSBuiltinRevision: started!.snapshot.config.kanbanosBuiltinRevision,
        providers: new ProviderConfigMap([
          [
            "account",
            new ProviderConfig({
              access: new ZhipuAccountAccessConfig({ entitled: true }),
            }),
          ],
        ]),
      },
      "test",
    );
    await started?.runtime.registryService.refresh("wait-for-account-access");
    expect(started?.runtime.registryService.getProvider("account")?.config).toMatchObject({
      access: {
        type: "zhipu-account",
      },
      builtinModelIds: ["model-a"],
    });
    const beforeSwitch = await started.accountSource.read();
    const switched = parseProcessAccountProviderConfigSnapshot({
      revision: "account-access-2",
      basedOnKanbanOSBuiltinRevision: beforeSwitch.basedOnKanbanOSBuiltinRevision,
      providers: Object.fromEntries(
        [...beforeSwitch.providers.entries()].map(([id, config]) => [id, config.toJSON()]),
      ),
      states: { account: { availability: "available", entitled: true, current: false } },
    });
    started.accountSource.replace(switched, "account-no-longer-current");
    await started.runtime.registryService.refresh("wait-for-account-selection");
    expect(started.runtime.registryService.getProvider("account")).toBeUndefined();
    expect(started.runtime.registryService.getProvider("personal-api")).toBeDefined();
    started?.dispose();
  });

  it("Standalone 从账号凭据生成 Account Overlay，并在请求前返回当前 API Key", async () => {
    const root = await temporaryDirectory();
    const kanbanosBuiltinFilePath = join(root, "kanbanos-builtin.json");
    const personalFilePath = join(root, "personal.json");
    const credentialStore = createSharedKanbanOSCredentialStore({
      baseDir: join(root, "home"),
      env: { KANBANOS_CREDENTIAL_SECRET: "process-registry-test" },
    });
    const providerId = "configured-standalone-provider";
    const accountIdentity = "account-1";
    const accountProviderCredentialKey = standaloneAccountProviderCredentialKey({
      providerId,
      accountIdentity,
    });
    await writeFile(
      kanbanosBuiltinFilePath,
      JSON.stringify(
        kanbanosBuiltinRelease({
          providers: {
            [providerId]: {
              group: "zai-family",
              access: {
                type: "zhipu-account",
                accountType: "zai",
                mode: "individual-coding-plan",
              },
              api: {
                type: "anthropic-messages",
                baseUrl: "https://account.example.com",
              },
              builtinModelIds: ["model-a"],
            },
          },
          templates: {},
          models: [
            {
              modelMatch: "model-a",
              config: {
                enabled: true,

                properties: {
                  requiresMfjsToolSchema: false,
                  contextWindow: 200000,
                  inputFormat: {
                    supportsText: true,
                    supportsImage: false,
                    supportsVideo: false,
                    supportsAudio: false,
                    supportsPdf: false,
                  },
                  outputFormat: { supportsText: true },
                  supportsToolCall: true,
                  supportsJsonSchemaOutput: true,
                  supportsNativeWebSearch: false,
                  supportsMidConversationSystem: false,
                },
                optionSpecs: {
                  reasoningLevel: { values: ["disabled"], map: "{}" },
                  maxOutputTokens: {
                    max: 32000,
                    map: '{"max_completion_tokens":maxOutputTokens}',
                  },
                },
              },
            },
          ],
        }),
      ),
      "utf8",
    );
    await writeFile(personalFilePath, JSON.stringify(personalRelease([])), "utf8");
    await credentialStore.saveMany({
      [standaloneAccountIdentityCredentialKey(providerId)]: accountIdentity,
      [accountProviderCredentialKey]: "runtime-api-key",
      [standaloneAccountAuthSourceCredentialKey(providerId)]: "manual",
    });

    const started = await startProcessProviderRegistryRuntime(
      {
        [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: kanbanosBuiltinFilePath,
        [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: personalFilePath,
      },
      { standalone: { credentialStore } },
    );

    expect(started?.runtime.registryService.getProvider(providerId)?.config.access).toMatchObject({
      type: "zhipu-account",
      accountType: "zai",
      mode: "individual-coding-plan",
    });
    await expect(
      started?.providerRuntimeHeadersPort.refreshBeforeModelRequest({
        accountAccess: {
          type: "zhipu-account",
          accountType: "zai",
          entitled: true,
          mode: "individual-coding-plan",
        },
        modelId: "model-a",
        providerId,
        reason: "model-request",
        sessionId: "session-1" as never,
        traceContext: { traceId: "trace-1" } as never,
      }),
    ).resolves.toMatchObject({
      headersApplied: true,
      requestAuth: { apiKey: "runtime-api-key" },
    });

    await credentialStore.save(accountProviderCredentialKey, "rotated-runtime-api-key");
    await expect(
      started?.providerRuntimeHeadersPort.refreshBeforeModelRequest({
        accountAccess: {
          type: "zhipu-account",
          accountType: "zai",
          entitled: true,
          mode: "individual-coding-plan",
        },
        modelId: "model-a",
        providerId,
        reason: "model-request",
        sessionId: "session-1" as never,
        traceContext: { traceId: "trace-2" } as never,
      }),
    ).resolves.toMatchObject({
      requestAuth: { apiKey: "rotated-runtime-api-key" },
    });

    await credentialStore.deleteIfValues({
      [standaloneAccountIdentityCredentialKey(providerId)]: accountIdentity,
      [accountProviderCredentialKey]: "rotated-runtime-api-key",
    });
    await vi.waitFor(() => {
      expect(started?.runtime.registryService.getProvider(providerId)).toBeUndefined();
    });
    started?.dispose();
  });

  it("Standalone 首次账号凭据读取失败时仍以 fail-closed Account 启动 Personal API Provider", async () => {
    const root = await temporaryDirectory();
    const kanbanosBuiltinFilePath = join(root, "kanbanos-builtin.json");
    const personalFilePath = join(root, "personal.json");
    await writeFile(
      kanbanosBuiltinFilePath,
      JSON.stringify(
        kanbanosBuiltinRelease({
          providers: {},
          templates: {
            api: {
              access: { type: "api-key" },
              api: { type: "anthropic-messages", baseUrl: "https://api.example.com" },
              builtinModelIds: ["model-a"],
            },
          },
          models: [completeKanbanOSBuiltinModelRule()],
        }),
      ),
      "utf8",
    );
    await writeFile(
      personalFilePath,
      JSON.stringify(
        personalRelease([
          {
            providerId: "api",
            templateId: "api",
            config: {
              group: "standard-personal",
              access: { type: "api-key", apiKey: "secret" },
            },
          },
        ]),
      ),
      "utf8",
    );
    const accountError = new Error("credential store unavailable");
    const onAccountInitializationError = vi.fn();
    const credentialStore = {
      loadMany: vi.fn(async () => {
        throw accountError;
      }),
    } as unknown as SharedKanbanOSCredentialStore;

    const started = await startProcessProviderRegistryRuntime(
      {
        [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: kanbanosBuiltinFilePath,
        [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: personalFilePath,
      },
      { standalone: { credentialStore, onAccountInitializationError } },
    );

    expect(started.runtime.registryService.getProvider("api")).toBeDefined();
    expect(onAccountInitializationError).toHaveBeenCalledWith(accountError);
    started.dispose();
  });

  it("只有显式开启 Standalone 导入时才迁移旧 CLI 用户 Provider", async () => {
    const root = await temporaryDirectory();
    const kanbanosBuiltinFilePath = join(root, "kanbanos-builtin.json");
    const personalFilePath = join(root, "personal.json");
    const legacyFilePath = join(root, "legacy-cli.json");
    await writeFile(
      kanbanosBuiltinFilePath,
      JSON.stringify(
        kanbanosBuiltinRelease({
          providers: {},
          templates: {},
          // Personal Provider 仍由 Built-in 通用规则补齐静态模型事实；迁移器只搬运旧文件显式字段。
          models: [completeKanbanOSBuiltinModelRule()],
        }),
      ),
      "utf8",
    );
    await writeFile(
      legacyFilePath,
      JSON.stringify({
        model: "custom/model-a",
        provider: {
          custom: {
            kind: "anthropic",
            options: {
              apiKey: "secret",
              baseURL: "https://custom.example.com",
            },
            models: {
              "model-a": {
                limit: { context: 64_000, output: 8_000 },
              },
            },
          },
        },
      }),
      "utf8",
    );
    const env = {
      [KANBANOS_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: kanbanosBuiltinFilePath,
      [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: personalFilePath,
    };

    // Protocol 启动会创建自己的空目标文件；若与 Standalone 共用目标，就会提前消费
    // “仅目标不存在时导入”的机会，无法再证明 Standalone importer 的独立边界。
    const protocolRuntime = await startProcessProviderRegistryRuntime({
      ...env,
      [KANBANOS_PERSONAL_PROVIDER_CONFIG_FILE_ENV]: join(root, "protocol-personal.json"),
    });
    expect(protocolRuntime?.snapshot.registry.providers).toEqual([]);
    expect(protocolRuntime?.configuredDefaultModelSelection).toBeUndefined();
    protocolRuntime?.dispose();

    const standaloneRuntime = await startProcessProviderRegistryRuntime(env, {
      standalone: { legacyCliUserConfigFilePath: legacyFilePath },
    });
    expect(standaloneRuntime?.snapshot.registry.providers.map((entry) => entry.providerId)).toEqual(
      ["custom"],
    );
    expect(JSON.parse(await readFile(personalFilePath, "utf8"))).toMatchObject({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: "custom", config: { access: { type: "api-key", apiKey: "secret" } } },
          ],
        },
      },
    });
    expect(standaloneRuntime?.configuredDefaultModelSelection).toEqual({
      providerId: "custom",
      modelId: "model-a",
    });
    expect(
      JSON.parse(await readFile(personalFilePath, "utf8")).config.defaultModelSelection,
    ).toEqual({
      providerId: "custom",
      modelId: "model-a",
    });
    standaloneRuntime?.dispose();

    const protocolRestart = await startProcessProviderRegistryRuntime(env);
    expect(protocolRestart?.configuredDefaultModelSelection).toEqual({
      providerId: "custom",
      modelId: "model-a",
    });
    protocolRestart?.dispose();

    await writeFile(
      legacyFilePath,
      JSON.stringify({
        provider: {
          replacement: {
            kind: "anthropic",
            options: {
              apiKey: "replacement-secret",
              baseURL: "https://replacement.example.com",
            },
            models: {
              "model-b": { limit: { context: 32_000, output: 4_000 } },
            },
          },
        },
      }),
      "utf8",
    );
    const restarted = await startProcessProviderRegistryRuntime(env, {
      standalone: { legacyCliUserConfigFilePath: legacyFilePath },
    });
    expect(restarted?.snapshot.registry.providers.map((entry) => entry.providerId)).toEqual([
      "custom",
    ]);
    expect(restarted?.configuredDefaultModelSelection).toEqual({
      providerId: "custom",
      modelId: "model-a",
    });
    restarted?.dispose();
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "kanbanos-process-provider-registry-"));
  temporaryDirectories.push(directory);
  return directory;
}

function completeKanbanOSBuiltinModelRule() {
  return {
    modelMatch: ".*",
    config: {
      enabled: true,

      properties: {
        requiresMfjsToolSchema: false,
        contextWindow: 200_000,
        inputFormat: {
          supportsText: true,
          supportsImage: false,
          supportsVideo: false,
          supportsAudio: false,
          supportsPdf: false,
        },
        outputFormat: { supportsText: true },
        supportsToolCall: true,
        supportsJsonSchemaOutput: true,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: false,
      },
      optionSpecs: {
        reasoningLevel: { values: ["disabled"], map: "{}" },
        maxOutputTokens: {
          max: 32_000,
          map: '{"max_completion_tokens":maxOutputTokens}',
        },
      },
    },
  } as const;
}

function kanbanosBuiltinRelease(input: {
  readonly providers: object;
  readonly templates: object;
  readonly models: readonly unknown[];
}): object {
  return {
    schemaVersion: KANBANOS_BUILTIN_RELEASE_SCHEMA_VERSION,
    revision: 1,
    config: {
      providerConfigRules: {
        providerRules: Object.entries(input.providers).map(([providerId, config]) => ({
          providerId,
          config,
        })),
        templateRules: Object.entries(input.templates).map(([templateId, config]) => ({
          templateId,
          templateNameMap: { "en-US": templateId, "zh-CN": templateId },
          config,
        })),
      },
      modelConfigRules: {
        modelRules: input.models,
        modelApiRules: [],
        providerSiteRules: [],
        templateModelRules: [],
        builtinProviderModelRules: [],
      },
    },
  };
}

function personalRelease(providerRules: readonly unknown[]) {
  return {
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  };
}
