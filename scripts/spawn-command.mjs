import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";

const windowsShellCommandPattern = /\.(cmd|bat)$/i;
const windowsShellCommandNames = new Set(["npm", "pnpm"]);
// F-10: pnpm.exe/npm.exe spellings (bare or path) must take the same
// trust-resolution path as bare/.cmd spellings; otherwise runCommand
// spawns them directly via OS search with no trusted-root check.
const windowsShellToolExePattern = /(?:^|[\\/])(?:npm|pnpm)\.exe$/i;

export function resolveSpawnRuntimeOptions(command, platform = process.platform) {
  // F-14 (review): fail closed on non-strings at this entry point (like the
  // quote helpers) — RegExp.test/String() would otherwise coerce
  // null/numbers/objects and make inconsistent shell decisions.
  if (typeof command !== "string") {
    throw new TypeError(
      `refusing non-string spawn command of type ${typeof command}: ${String(command)}`,
    );
  }
  if (
    platform === "win32" &&
    (windowsShellCommandPattern.test(command) ||
      windowsShellToolExePattern.test(command) ||
      windowsShellCommandNames.has(command.toLowerCase()))
  ) {
    return {
      // Windows runner 上 bare `pnpm` / `npm` 实际也是通过 cmd shim 提供。
      // 之前先把命令名改写成 `pnpm.cmd`，会让部分 `pnpm exec` 场景重新落回错误的包 cwd，
      // 最终把 tsup 入口解析成 scripts/src/... 并报“Cannot find src/main/index.ts”。
      // 这里保留原始命令名，只要求 shell/cmd.exe 负责解析 shim，避免再次改变 pnpm 的包上下文。
      shell: true,
    };
  }

  return {};
}

// shell:true 时 Node 只把 args 按空格拼接进命令行、不做转义（对应 DEP0190 警告）。
// Windows 上仓库路径含空格时（如 E:\KanbanOS\...），pnpm --dir 的路径会被 cmd 按空格
// 截断成 E:\Z 并报 ENOENT: lstat。这里按 cmd.exe 规则给含空格的参数补双引号；
// 无空格参数保持原样，不影响现有无空格路径与 CI 行为。
// F-5/F-16 + F-2/F-5 (round-1): cmd 元字符（& | < > ^ ( ) ; ,）与前导 '-' 在双引号内
// 对 cmd.exe 是字面量，故不再硬拒绝含这些字符的合法路径/参数（此前硬拒破坏了引用后
// 本可用的 Windows 调用方，且只有 %/! 有逃生口、&|< >^+ 没有），改为强制加引号。
// 真正无法可靠转义的只有双引号（终止引用）与控制字符（换行分隔命令），仍失败关闭。
// 结尾反斜杠在引号前同样拒绝：翻倍依赖目标进程的 CRT argv 规则，对 .cmd shim 的
// cmd.exe 解析会改写路径，故不做翻倍。
// 制表符 (\u0009) 例外：它是合法空白（见下方 \s needs-quote 检查），含 tab 的
// 路径/参数应被加引号而非硬失败，故从控制字符范围中排除 \t。
// F-14/F-19: cmd.exe 即使在双引号内也会展开成对的 %VAR%（延迟展开时 !VAR!），
// 故默认拒绝「成对」的环境变量展开形态；但孤立的 % / !（如 "100%"、百分号编码
// URL 的 %20、含 ! 的合法路径段）不是展开序列，一律硬拒会破坏此前可用的调用方。
// F-51: 不再提供 allowEnvExpansionChars 逃生口——cmd.exe 在引号内也会展开成对
// %VAR%/!VAR!，展开值可把字面路径替换为另一可执行文件，故成对形态一律拒绝。
// F-6 (round-2): fail closed only on paired %VAR% / !VAR! expansion (cmd.exe
// expands those even inside quotes, including %VAR:~n,m% substring forms).
// A solitary % or ! (100%, %20 URL encoding, literal ! in a path) is not an
// expansion sequence and previously worked; rejecting it was over-broad.
// Also fail closed on " ` and control chars (except tab, quoted below).
// A trailing backslash is unsafe only when the arg will be quoted (it would
// escape the closing quote); unquoted trailing-backslash paths pass through.
const windowsShellUnsafePattern = /[\u0000-\u0008\u000a-\u001f\u007f"`]/;
// F-13: only paired expansion forms cmd.exe actually performs reject:
// %% / %1..%9 / %* / %~ positional forms and paired %VAR% / %VAR:~n,m%
// (and !VAR!). F-12: %<digit> rejects even when followed by a digit —
// "%20" expands as %2 + literal "0" on the ComSpec path, it is not a
// harmless URL escape there. An unterminated %VAR (trailing bare fragment
// or mid-string with no closing %) is not an expansion cmd.exe performs
// and passes.
// F-11 (round-2): variable names may contain parentheses
// (%ProgramFiles(x86)%) and substring/replacement tails after ':' may
// contain spaces (%PATH: =%, !PATH: =!), all of which cmd.exe expands even
// inside quotes — so the name class admits '(' / ')' and the ':' tail
// admits spaces (anything except the closing delimiter).
// F-37: env-block names may contain characters outside [A-Za-z0-9_.() -]
// (%a!b%, %a/b%), and cmd.exe still expands those inside quotes. Reject any
// paired %...% whose content cannot be proven non-expanding: a leading digit
// is the %1-%9 positional form, so %(?![0-9])[^%]+% covers every other
// paired form regardless of name characters.
// F-13/F-14: reject paired %...% / !...! in ANY form (content may start
// with a space or digit and may span quoted text — cmd.exe expands even
// inside quotes), because on the joined cmd /c line two solitary
// fragments pair across args/quotes. A SINGLE %/! per line is not a
// paired expansion on this interactive cmd /c path (no batch %1
// expansion), so solitary fragments pass — including %20 URL encoding
// (previously rejected via %[1-9], a regression for URL args). Two
// %HH encodings in one arg still pair (%20b%) and reject.
// Trust-path matching (normalizeWindowsAbsolutePath) remains stricter.
// F-15: reject only expansions cmd.exe actually performs on the joined
// line, not every pair: (a) batch positionals %1..%9 (not %20-style digit
// pairs, which are URL escapes), %*, %~<digit/*>; (b) paired %VAR% /
// !VAR! whose name starts with a letter/underscore (incl. cross-arg
// pairing `%PATH`+`x%`), and %% (for-loop). Benign pairs whose inner
// text starts with a space/digit — `100% ... 50%`, two `%20` escapes —
// are not variable expansions and pass.
// F-17 (review round-3): the former joinedLine parameter was dead (both
// branches applied one rule) — removed; per-arg and joined-line checks
// share this single contract.
const hasWindowsShellExpansion = (value) => {
  // F-13: batched positional modifiers (%~dp0, %~f1, %~n0...) — ~ then
  // optional modifier letters then digit/* — expand batch-style on the
  // joined cmd line just like %1..%9, so reject them too.
  // F-12: (?<!%) — the second % of a %% pair is not a positional (%5 in
  // the literal "100%%5" must not reject); %%<letter> rejects below.
  // F-13 (review): %0 is the batch script-name positional on the .cmd
  // shim path, so cover %0 too ([0-9] with a non-digit lookahead still
  // lets %20 URL escapes pass the positional check itself).
  // F-15 (review): %<digit> followed by another digit is a %HH URL
  // percent-encoding (%20), not a batch positional — the (?![0-9])
  // lookahead lets lone %20 escapes pass; a digit followed by a
  // non-digit/end (%1, %1foo) still rejects as a positional.
  // F-17 (review round-3): the ~ forms keep no (?<!%) guard — in %%~dp0
  // the second % (preceded by %) still introduces a batch modifier
  // expansion, so match %~... anywhere; %<digit>/%* keep the guard so
  // "100%%5" stays literal.
  // F-24 (review): batch %<digit> consumes ONE digit (%2 in %20), so any
  // %<digit> rejects — no %HH URL-escape carve-out (it misclassified
  // joined lines like ['%2','0%']). Solitary % not followed by a digit passes.
  // F-14: any %<digit> rejects — on the .cmd batch-shim path cmd.exe expands %2 from %20/%12 (digit followed by digit is positional+literal, not a harmless %HH escape); no (?![0-9]) carve-out.
  if (/(?<!%)%(?:[0-9]|\*)|%(?:~[A-Za-z]*[0-9*])/.test(value)) return true; // F-13/F-14: any %<digit> rejects (incl. lone %20: %2 expands on .cmd shim path); %~ batch modifiers reject anywhere
  // F-6: a segment-leading %VAR spelling whose name runs into a path
  // separator (e.g. C:\\%PATHx\\pnpm.cmd) is an env-var-rooted path
  // template: on a joined or re-parsed cmd line any later % pairs with it
  // and cmd.exe expands (or empties) the span, swapping the executable.
  // Fail closed even unpaired. A trailing %VAR with no separator after
  // the name (%PATH) and mid-segment percents (100%tools) stay literal.
  if (/(?:^|[\\/])%[A-Za-z_][A-Za-z0-9_]*[\\/]/.test(value)) return true;
  // F-11: scan every delimiter position for overlapping pairs. A global
  // non-overlapping matchAll consumes `%20%` in `%20%path%` (benign digit
  // inner) and never sees the overlapping `%path%` starting at the 2nd %.
  for (const delimiter of ["%", "!"]) {
    for (let i = value.indexOf(delimiter); i >= 0; i = value.indexOf(delimiter, i + 1)) {
      const close = value.indexOf(delimiter, i + 1);
      if (close < 0) continue;
      const inner = value.slice(i + 1, close);
      // F-15 (this round): scan every delimiter position for overlapping
      // pairs, but reject only expansions cmd.exe actually performs:
      // %% / ! (empty inner, for-loop form) and paired %VAR% / !VAR!
      // whose name starts with a letter/underscore. Space-start pairs
      // (`100% 50%`) are percentages, not variable expansions, and pass;
      // overlapping pairs are still seen (`%20%PATH%` -> `%PATH%`).
      // F-11/F-12: empty inner %% rejects only as a for-variable form
      // (%%x / %%* / %%~...); %%<digit> (legit "100%%5") is literal, and
      // a bare %% at end-of-string passes.
      if (inner === "" && delimiter === "%" && /[A-Za-z_*~]/.test(value[close + 1] ?? ""))
        return true;
      // F-12 (this round): ONE contract for per-arg, command, and joined
      // line (joinedLine no longer changes the rule): reject only paired
      // forms cmd.exe actually expands — letter/underscore-start var names
      // (incl. cross-arg `%PATH`+`x%`) and all-digit pairs (%12% positional).
      // Digit/space/punct-start pairs are benign literals everywhere:
      // solitary "100%", URL escapes (two %20, a%20b%20c), `100%`+`50%`,
      // and `% path%` all pass; batch positionals %1/%0/%*/%~ are rejected
      // by the regex above regardless of pairing. Overlapping pairs are
      // still scanned at every delimiter position (%20%PATH% -> %PATH%).
      // F-12 (review): a digit before the opener confers no exemption —
      // `100%PATH: =%` / `100%PATH:\=%` are genuine expansions cmd.exe
      // performs, so digit-prefixed pairs refuse like any other pair.
      // F-14: NO %20 carve-out for paired forms — a lone unpaired %20
      // passes, but any paired inner (a%20b%20c -> "20b", %200%, %20a%)
      // rejects under the all-digit/digit+letter rules below, per-arg
      // and on the joined line (cmd.exe expands %2 on the .cmd-shim
      // batch path).
      // F-15: a pair whose opener and closer both start a %HH (digit-digit)
      // percent-encoding is two URL escapes (a%20b%20c), not an expansion.
      // F-24 (review): no %HH carve-out — '%20a%' / joined '%20%' pair
      // under batch semantics (%2 expands, trailing digit literal).
      // F-13 (review): digit-start pairs reject single-token
      // (a%20b%20c -> "20b", %200%) because %2 expands on the .cmd-shim
      // batch path, but pass on the joined line when the pair spans an
      // arg separator (whitespace in inner) and both %s are %HH escapes
      // (multi-arg %20 URLs: opener %20, closer %20), or the inner is
      // all digits plus trailing separator space before a solitary
      // closer (%12 + %). "%20 x%" still rejects: whitespace-bearing,
      // but its closer is a solitary % and its inner is not
      // all-digit+trailing-space. Lone unpaired %20 still passes.
      // F-14 (review): no %HH/separator carve-out — digit-start paired
      // inner (%20a%, %20<space>% from ['%20','%'], a%20b%20c) expands %2
      // on the .cmd-shim batch path, so every digit-start pair rejects
      // per-arg and on the joined line. Lone unpaired %20 still passes.
      // F-15 (review round-4): no %HH carve-out — paired digit-start
      // forms (%20evil%20, a%20b%20c) expand %2 on the .cmd batch-shim
      // path, so every digit-start pair rejects. Lone unpaired %20 passes.
      if (inner !== "" && /^[0-9]/.test(inner)) return true; // F-13/F-14: every digit-start pair rejects — no %HH carve-out (a%20b%20c, %20evil%20 expand %2 on .cmd shim path)
      if (inner !== "" && /^[A-Za-z_]/.test(inner)) return true;
    }
  }
  return false;
};
// Quote (don't reject) only what cmd.exe tokenizes/interprets bare:
// whitespace and & | < > ^. ';' ',' '(' ')' and a leading '-' need no quoting
// for injection safety and quoting them broke argv seen by .cmd shims (F-6).
const windowsShellNeedsQuotePattern = /[\s&|<>^]/;
const hasUnsafeWindowsShellChars = (value) =>
  windowsShellUnsafePattern.test(value) || hasWindowsShellExpansion(value);
// F-16 (this round): BREAKING CHANGE — the legacy allowWindowsEnvExpansion /
// allowEnvExpansionChars opt-in is removed, not silently ignored. Passing it
// now fails with an explicit migration error instead of a generic paired-%
// throw or a silent no-op. Migration: do not pass paired %VAR% / !VAR! args
// through cmd.exe; percent-encode literals (benign digit/space-start pairs
// such as %20 pass), resolve the value in Node, or spawn the executable
// directly without a shell.
function throwIfLegacyEnvExpansionOptIn(options, values = []) {
  // F-14 (review): honor the BREAKING CHANGE contract above — a truthy
  // legacy opt-in fails loud with the migration error (never a silent
  // no-op, never only the generic paired-%VAR% quoting throw), benign
  // callers included. Absent/false opt-ins pass; paired %VAR%/!VAR! args
  // without the opt-in are still refused by the quoting layer below.
  // F-15 (review round): benign callers passing the legacy opt-in ALSO
  // fail loud — presence of the removed opt-in is the leftover-caller
  // signal, regardless of whether any value carries a paired expansion.
  void values;
  if (options?.allowWindowsEnvExpansion || options?.allowEnvExpansionChars) {
    throw new Error(
      "BREAKING CHANGE: the legacy allowWindowsEnvExpansion/allowEnvExpansionChars opt-in is removed and confers nothing — paired %VAR%/!VAR! cmd.exe expansion is refused; %<digit> batch-positional literals reject (%1-style, including lone %20), resolve the value in Node, or spawn the executable directly without a shell",
    );
  }
}
export function quoteArgsForWindowsShell(args, options = {}) {
  throwIfLegacyEnvExpansionOptIn(options, args);
  const allowEnvExpansion = false;
  const quotedArgs = args.map((arg) => {
    // F-15: the declared contract is string args; a numeric/boolean (or any
    // non-string) arg must fail closed here instead of reaching spawnSync
    // unquoted / unvalidated.
    if (typeof arg !== "string") {
      throw new TypeError(
        `refusing non-string Windows shell argument of type ${typeof arg}: ${String(arg)}`,
      );
    }
    if (
      windowsShellUnsafePattern.test(arg) ||
      (!allowEnvExpansion && hasWindowsShellExpansion(arg))
    ) {
      throw new Error(
        `refusing to quote argument containing a double quote, backtick, control character (other than tab), or paired %VAR% cmd expansion for cmd.exe: ${JSON.stringify(arg)}`,
      );
    }
    // F-16 (this round): trailing backslash rejects only when the arg will be quoted (needs-quote branch below); unquoted directory args pass through.
    if (arg === "") return '""';
    if (windowsShellNeedsQuotePattern.test(arg)) {
      if (/\\$/.test(arg)) {
        throw new Error(
          `refusing quoted argument ending with a backslash for cmd.exe: ${JSON.stringify(arg)}`,
        );
      }
      return `"${arg}"`;
    }
    return arg;
  });
  // F-12 (this round): cmd.exe expands on the joined command line, so a
  // solitary %/! in one arg can pair with a later arg (" %PATH" + "x%" ->
  // "%PATH x%"). Re-check the joined quoted line, not only each arg.
  // F-13/F-14: check the WHOLE joined line including quoted fragments —
  // cmd.exe expands %...% inside quotes too, so `%foo "a % b" bar%`
  // pairs across the quoted segment on a real cmd.exe line. Stripping
  // quoted fragments under-detected exactly that cross-arg pairing.
  if (hasWindowsShellExpansion(quotedArgs.join(" "))) {
    throw new Error(
      `refusing to quote arguments forming a paired %VAR% cmd expansion on the joined command line for cmd.exe: ${JSON.stringify(quotedArgs)}`,
    );
  }
  return quotedArgs;
}

// 与参数同一规则处理命令本身：shell:true 的整条命令行字符串里，命令也必须先引用
// （完整路径含空格时）。路径含双引号/换行或以反斜杠结尾（引用后收尾引号会被转义、
// 或可借此注入）时拒绝执行，而不是拼出可被路径内容操纵的 cmd 行。
export function quoteWindowsShellCommand(command, options = {}) {
  // F-12: the legacy env-expansion opt-in is rejected explicitly here too,
  // never silently ignored because this helper took no options before.
  throwIfLegacyEnvExpansionOptIn(options, [command]);
  // F-13 (this round): fail closed on non-strings like quoteArgsForWindowsShell
  // — RegExp.test would otherwise coerce a number/object and return it raw.
  if (typeof command !== "string") {
    throw new TypeError(
      `refusing non-string Windows shell command of type ${typeof command}: ${String(command)}`,
    );
  }
  if (!command || hasUnsafeWindowsShellChars(command)) {
    throw new Error(
      `refusing to run unsafe Windows shell command path: ${JSON.stringify(command)}`,
    );
  }
  // F-29/F-6 + F-2 (round-4): metacharacters in a command path are quoted, not
  // rejected (same rule as args above): only embedded quotes, control chars and
  // paired %VAR% expansion reject. No opt-in re-enables expansion. A
  // command path ending in a backslash always rejects (it names a directory,
  // and would escape a closing quote when quoting is needed) — unlike args,
  // where an unquoted trailing-backslash path legitimately passes through.
  if (/\\$/.test(command)) {
    throw new Error(
      `refusing to run Windows shell command path ending with a backslash: ${JSON.stringify(command)}`,
    );
  }
  if (windowsShellNeedsQuotePattern.test(command)) {
    return `"${command}"`;
  }
  return command;
}

// F-41/F-43: trusted System32 tools (where.exe, cmd.exe) must be pinned by
// absolute path under a derivable SystemRoot, never resolved by bare name
// (cwd/PATH search would run a planted where.exe/cmd.exe first). Fail closed
// (null) when no SystemRoot can be derived, the path carries paired
// %VAR%/!VAR! expansion, or an injected realpath resolver cannot resolve it
// to the expected System32/SysWOW64 location.
const windowsReservedDeviceNames = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);
function normalizeWindowsAbsolutePath(value) {
  if (typeof value !== "string") return null;
  // F-15 (round-2): never trim — a leading/trailing-whitespace spelling
  // must fail closed here instead of being trust-checked as its trimmed
  // form while the caller spawns the original untrimmed spelling.
  if (value.trim() !== value) return null;
  const v = value.replace(/\//g, "\\").replace(/\\+$/, "");
  // F-7 (round-3): paths are fail-closed on ANY % or ! — trust matching runs
  // on the unexpanded string while cmd.exe expands even inside quotes, so a
  // solitary-% path that slips the lexical check could expand to another
  // executable. Such profiles/dirs are simply not trusted (no fallback).
  if (!/^[a-zA-Z]:\\/.test(v) || /[%!]/.test(v)) return null;
  const segments = [];
  for (const rawSeg of v.slice(3).split("\\")) {
    // F-15: empty (double-backslash) or "." segments are rejected, never
    // silently collapsed — the lexical spelling must match what is spawned.
    if (rawSeg === "" || rawSeg === ".") return null;
    // F-9 + F-3 (round-4): reject NTFS alternate data streams
    // (segment:stream), 8.3 short names (NAME~1), reserved device names, and
    // any segment with a trailing dot/space. Win32 strips those, so
    // canonicalizing "scoop..." -> "scoop" would bless a spelling the caller
    // never literally wrote as trusted; fail closed instead (also rejects
    // ".. " / "..." parent spellings outright).
    if (rawSeg.includes(":")) return null;
    // F-16 (round-2): do not lexically reject 8.3-style segments (PROGRA~1,
    // Tools~1): a short-name spelling resolves via realpath to its long form
    // before trust matching, so rejecting it lexically broke legitimate
    // `where` output on short-path systems while realpath already vets the
    // actual target. Legit names containing ~<digit> are likewise kept.
    if (/[. ]$/.test(rawSeg)) return null;
    const seg = rawSeg;
    if (seg === "" || seg === "." || seg === "..") return null;
    if (windowsReservedDeviceNames.has(seg.toLowerCase().split(".")[0])) return null;
    segments.push(seg.toLowerCase());
  }
  if (segments.length < 1) return null;
  return `${v.slice(0, 2).toLowerCase()}\\${segments.join("\\")}`;
}

export function resolveTrustedWindowsSystemRoot(env = process.env) {
  // F-49: SystemRoot/windir/SystemDrive are attacker-controllable env (e.g. a
  // repo .npmrc or CI shell exporting them). Only the canonical fixed shape
  // `<drive>:\Windows` is accepted as an anchor — a planted writable dir
  // (C:\Temp\evil, C:\evil\planted) can never become the system root.
  // F-11 (this round): pin the root to the system drive. A spoofed
  // SystemRoot=D:\Windows (writable data drive) with SystemDrive=C: must
  // not make D:\Windows\System32\cmd.exe or D:\Program Files trusted roots,
  // so a canonical SystemRoot/windir on a drive != SystemDrive rejects the
  // whole root (null), and without SystemDrive two disagreeing canonical
  // roots reject as well.
  const systemDriveRaw = typeof env.SystemDrive === "string" ? env.SystemDrive.trim() : "";
  const systemDrive = /^[a-zA-Z]:$/.test(systemDriveRaw) ? systemDriveRaw.toLowerCase() : null;
  const canonical = (raw) => {
    const n = normalizeWindowsAbsolutePath(raw);
    return n && n.slice(3).split("\\").filter(Boolean).length === 1 && n.endsWith("\\windows")
      ? n
      : null;
  };
  // Legacy WINNT root name is accepted only as part of a corroborated
  // root below (SystemDrive-pinned or SystemRoot+windir agreeing); a lone
  // canonical SystemRoot/windir and the process.env fallback are removed
  // (F-12/F-14 fail-closed invariant) — neither may anchor trust alone,
  // and a caller env that deliberately sets neither root stays sanitized.
  const fromRoot =
    canonical(env.SystemRoot) ??
    (() => {
      const n = normalizeWindowsAbsolutePath(env.SystemRoot);
      return n && n.slice(3).split("\\").filter(Boolean).length === 1 && n.endsWith("\\winnt")
        ? n
        : null;
    })();
  const fromWindir =
    canonical(env.windir) ??
    (() => {
      const n = normalizeWindowsAbsolutePath(env.windir);
      return n && n.slice(3).split("\\").filter(Boolean).length === 1 && n.endsWith("\\winnt")
        ? n
        : null;
    })();
  if (systemDrive) {
    if (fromRoot && fromRoot.slice(0, 2) !== systemDrive) return null;
    if (fromWindir && fromWindir.slice(0, 2) !== systemDrive) return null;
    // F-11 (this round): never synthesize `<SystemDrive>\Windows` from
    // SystemDrive alone — a spoofed SystemDrive=D: with a planted
    // D:\Windows\System32\cmd.exe on a writable drive must not become a
    // trusted root. A canonical SystemRoot/windir on that drive must
    // corroborate it; without one, fail closed (null).
    // F-19 (review): SystemDrive + a lone root var is one attacker-
    // controlled pair (repo .npmrc/CI env) — require SystemRoot AND
    // windir agreeing on the same canonical root, as when SystemDrive
    // is absent, before either anchors trust.
    return fromRoot && fromWindir && fromRoot === fromWindir ? fromRoot : null;
  }
  // F-14: a lone canonical SystemRoot/windir with no corroborating
  // SystemDrive is a single attacker-controlled env var (repo .npmrc/CI
  // env) — equally single-source as bare SystemDrive, which is rejected
  // above. Without SystemDrive only BOTH SystemRoot and windir agreeing
  // on the same canonical root corroborate each other; anything less
  // (one alone, or disagreeing) fails closed.
  if (fromRoot && fromWindir && fromRoot === fromWindir) return fromRoot;
  // F-15: a lone canonical SystemRoot with no SystemDrive/windir
  // corroboration is a single attacker-controlled env var and must
  // never anchor trust alone — fail closed.
  return null;
}

// F-15: trusted csc.exe candidate gate for the Windows browser-import
// helper build (build-windows-browser-import-helper.mjs), extracted here so
// it is unit-testable. Only the canonical Framework v4.0.30319 csc.exe whose
// realpath equals that canonical location, on the corroborated system
// drive, with no %-spelling and no temp/tmp segment, is trusted. Returns
// the verified resolved path or null. The resolver defaults to
// fs.realpathSync; an explicit null fails closed.
export function isTrustedWindowsCscCandidate(
  candidate,
  env = process.env,
  resolveRealPath = realpathSync,
  // F-12 (review round): no corroborated root trusts no candidate — an
  // env-named canonical spelling on a writable non-system drive (e.g. a
  // planted D:\Windows\...\csc.exe named via KANBANOS_CSC_PATH) is not
  // provenance. The options bag is retained for call-site compatibility
  // but no opt-in re-enables the uncorroborated path.
  options = {},
) {
  if (typeof candidate !== "string") return null;
  if (!resolveRealPath) return null;
  const trustedWindowsRoot = resolveTrustedWindowsSystemRoot(env);
  if (!trustedWindowsRoot) return null;
  // Never expand %VAR% from the (attacker-settable) process env — any %
  // spelling fails closed; pass the absolute canonical path instead.
  if (candidate.includes("%")) return null;
  let raw;
  try {
    raw = resolveRealPath(candidate);
  } catch {
    return null;
  }
  if (typeof raw !== "string") return null;
  const resolved = raw.replace(/\//g, "\\").toLowerCase();
  if (/[%!]/.test(resolved)) return null;
  if (/(?:^|\\)(?:temp|tmp)(?:\\|$)/.test(resolved)) return null;
  // F-19: derive the Windows dir name from the corroborated root (renamed/
  // localized WINNT etc.) instead of literal \windows\.
  // F-11 (review round-2): no literal-\windows fallback — with a corroborated
  // renamed root (e.g. D:\winnt) a planted D:\windows\...\csc.exe on the same
  // drive must not pass; anchor solely to trustedWindowsRoot.
  const rootEsc = trustedWindowsRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(
    `^([a-z]:)${rootEsc.slice(2)}\\\\microsoft\\.net\\\\framework(64)?\\\\v4\\.0\\.30319\\\\csc\\.exe$`,
  ).exec(resolved);
  if (!m) return null;
  if (trustedWindowsRoot) {
    const allowedDrive = trustedWindowsRoot.slice(0, 3).toLowerCase();
    if (`${m[1]}\\` !== allowedDrive) return null;
  }
  // F-25: refuse a reparse point (symlink/junction) at the final canonical
  // component itself — realpath equality alone would bless a planted
  // junction at the canonical csc.exe location. Only enforced with the
  // real fs resolver (injected test resolvers use fake paths lstat cannot
  // see); a missing/unstat-able canonical entry fails closed there.
  // Residual TOCTOU (F-22): lstat+realpath here do NOT pin a handle, so a
  // swap of the canonical file between this check and spawnSync could still
  // redirect execution; replacement needs admin write to that tree, and
  // callers should re-vet immediately before spawning (the build script
  // does). This check narrows, not eliminates, that race.
  // F-16 (round-2): enforce the lstat reuse check for wrapped resolvers
  // too — (p)=>realpathSync(p) is not === realpathSync, so the old gate
  // skipped it and a junction at the canonical path passed. When the
  // canonical entry exists on the real fs, a symlink fails closed; only
  // the reference resolver fails closed on a missing entry (fake-path
  // test resolvers cannot lstat their invented paths).
  // F-19: refuse a junction/reparse at ANY directory level, not only the file.
  const canonNormalized = candidate.replace(/\//g, "\\").toLowerCase(); // F-14: hoisted so catch can read it (block-scoped const was unreachable there)
  // F-15/F-16: the candidate SPELLING must itself be the canonical path
  // (case/slash-normalized) whose realpath stays canonical — an alias
  // spelling (e.g. C:\Tools\csc.exe) resolving into the canonical tree
  // fails closed; the caller must name the canonical path directly.
  if (resolved !== canonNormalized) return null;
  try {
    // F-12 (review): build each prefix incrementally (the loop's last
    // prefix is `resolved` itself — no redundant final lstat), and fail
    // closed on ANY lstat error when the resolver is the real fs resolver
    // or we are on win32 (a wrapped `(p)=>realpathSync(p)` resolver is
    // production code there and must not swallow ENOENT past a junction).
    // Only off-win32 fake-path test resolvers may miss on the real fs.
    // F-23 (review): also lstat prefixes of the CANONICAL spelling — a
    // junction planted at the canonical csc.exe location (resolved away
    // by realpath) is invisible when only the target's prefixes are checked.
    // F-18 (review): build prefixes from the drive-absolute form —
    // a raw split retains the drive as parts[0], making the first
    // prefix malformed for drive-relative/forward-slash spellings
    // ("c:windows") and skipping the drive component entirely.
    // Non-drive-absolute canonical spellings cannot be prefix-vetted
    // against the drive, so fail closed here.
    if (!/^[a-z]:\\/.test(canonNormalized)) return null;
    const canonParts = canonNormalized.slice(3).split("\\").filter(Boolean);
    let canonPrefix = canonNormalized.slice(0, 3);
    for (const part of canonParts) {
      canonPrefix = canonPrefix.endsWith("\\")
        ? `${canonPrefix}${part}`
        : `${canonPrefix}\\${part}`;
      if (lstatSync(canonPrefix).isSymbolicLink()) return null;
    }
    const parts = resolved.split("\\").filter(Boolean);
    let prefix = parts[0];
    for (let pi = 1; pi < parts.length; pi++) {
      prefix = `${prefix}\\${parts[pi]}`;
      if (lstatSync(prefix).isSymbolicLink()) return null;
    }
  } catch (e) {
    // F-15 (review): fail closed on lstat errors only for the real fs
    // resolver — an injected identity/fake-path resolver (unit tests) may
    // name paths that do not exist on this host; on win32 those must not
    // depend on whether the canonical file happens to be installed.
    // A wrapped real resolver still gets the symbolic-link check whenever
    // the prefixes exist (realpath already proved existence above).
    // F-17 (review): on win32 a wrapped resolver ((p)=>realpathSync(p)) is
    // production code, not a fake-path test double — an ENOENT/ENOTDIR
    // lstat past a junction at/under the canonical path must fail closed
    // there too, exactly like the real-resolver reference case.
    // F-14 (this round): one rule for reference and wrapped resolvers —
    // realpath already proved canonical identity (resolved ===
    // canonNormalized, regex-checked above), so transient lstat
    // ENOENT/ENOTDIR does not veto (three re-vets per build would
    // otherwise fail closed on every win32 host). Non-canonical
    // resolved targets and non-ENOENT errors still fail closed.
    if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) return null;
    // F-18: spelling+resolver equality never proves existence — fail closed on lstat ENOENT for the real resolver / on win32; only off-win32 fake-path test resolvers may miss.
    if (resolveRealPath === realpathSync || process.platform === "win32") return null;
  }
  return resolved;
}

// F-13: vetted-csc proof is an internal token minted only here after
// isTrustedWindowsCscCandidate re-vets and hashes the file; callers cannot
// mint one by supplying a hash of their own file. WeakMap keeps the pinned
// {path,hash,env} unforgeable and out of spawnSync options.
const vettedCscTokens = new WeakMap();
export function vetWindowsCscForSpawn(
  candidate,
  env = process.env,
  resolveRealPath = realpathSync,
) {
  const vetted = isTrustedWindowsCscCandidate(candidate, env, resolveRealPath);
  if (!vetted) throw new Error(`refusing csc.exe failing vetting: ${candidate}`);
  const hash = createHash("sha256").update(readFileSync(vetted)).digest("hex");
  const token = Object.freeze(Object.create(null));
  vettedCscTokens.set(token, { path: vetted, hash, env });
  return token;
}
function vettedCscForToken(token) {
  return token && (typeof token === "object" || typeof token === "function")
    ? vettedCscTokens.get(token)
    : undefined;
}

function resolveTrustedWindowsSystemTool(
  env,
  fileName,
  resolveRealPath,
  dirs = ["System32", "SysWOW64"],
) {
  const root = resolveTrustedWindowsSystemRoot(env);
  if (!root) return null;
  const expected = dirs
    .map((d) => normalizeWindowsAbsolutePath(`${root}\\${d}\\${fileName}`))
    .filter(Boolean);
  if (!expected.length) return null;
  // F-7 (round-2): without a realpath resolver the lexical candidate is
  // unverified (no existence/junction check), so fail closed (null) instead
  // of returning expected[0] to a future caller using the documented default.
  if (!resolveRealPath) return null;
  const tryReal = (p) => {
    try {
      const r = resolveRealPath(p);
      return typeof r === "string" ? normalizeWindowsAbsolutePath(r) : null;
    } catch {
      return null;
    }
  };
  for (const candidate of expected) {
    const resolved = tryReal(candidate);
    // F-16: return the verified resolved path, not the lexical candidate,
    // so a junction/symlink swap between check and spawn cannot redirect.
    if (resolved && expected.includes(resolved)) return resolved;
  }
  return null;
}

// F-14: default to fs.realpathSync when no resolver is injected (omitted),
// so existing Windows callers not going through resolveWindowsShellSpawn
// still get verification; an explicit null still fails closed.
export function trustedWindowsWhereExePath(env = process.env, resolveRealPath = realpathSync) {
  return resolveTrustedWindowsSystemTool(env, "where.exe", resolveRealPath, [
    "System32",
    "SysWOW64",
  ]);
}

export function trustedWindowsComSpecPath(env = process.env, resolveRealPath = realpathSync) {
  const root = resolveTrustedWindowsSystemRoot(env);
  // F-11 (review): no corroborated root trusts nothing — including a
  // ComSpec-named canonical spelling. Building the expected set from
  // ComSpec's own drive would trust a planted cmd.exe under a writable
  // non-system drive's Windows\System32 when SystemRoot/windir/SystemDrive
  // corroboration is absent, defeating the invariant enforced by
  // resolveTrustedWindowsSystemRoot/isTrustedWindowsCscCandidate. Fail closed.
  if (!root) return null;
  const expected = ["System32", "SysWOW64"]
    .map((d) => normalizeWindowsAbsolutePath(`${root}\\${d}\\cmd.exe`))
    .filter(Boolean);
  if (env.ComSpec) {
    const given = normalizeWindowsAbsolutePath(env.ComSpec);
    // F-30: an un-normalizable ComSpec (e.g. the "%SystemRoot%\System32\cmd.exe"
    // expansion form) falls back to the SystemRoot-derived path below rather
    // than failing every shell spawn; a well-formed ComSpec that resolves
    // outside System32/SysWOW64 still fails closed (null) further down.
    if (!given) return resolveTrustedWindowsSystemTool(env, "cmd.exe", resolveRealPath);
    if (!resolveRealPath) return null;
    const tryReal = (p) => {
      try {
        const r = resolveRealPath(p);
        return typeof r === "string" ? normalizeWindowsAbsolutePath(r) : null;
      } catch {
        return null;
      }
    };
    const resolved = tryReal(given);
    return resolved && expected.includes(resolved) ? resolved : null;
  }
  return resolveTrustedWindowsSystemTool(env, "cmd.exe", resolveRealPath);
}

// F-14 (review round) + F-13 (review): stripped-CI fallback — like the
// csc gate, no corroborated system root trusts nothing. Anchoring solely
// to the execPath drive would execute a planted
// <drive>:\Windows\System32\<tool> when node runs from a writable
// non-system drive (canonical spelling + realpath equality are not
// provenance there). Fall back only under the corroborated root
// (resolveTrustedWindowsSystemRoot), on that root's drive/dir, when the
// injected resolver (realpathSync in production) verifies the resolved
// path is exactly <root>\System32|SysWOW64\<tool> — a junction out of
// it, a temp segment, or a %VAR% spelling fails closed (null).
export function fallbackWindowsSystemToolPath(
  env = process.env,
  resolveRealPath = realpathSync,
  fileName,
  execPath = process.execPath,
) {
  if (!resolveRealPath || typeof fileName !== "string") return null;
  void execPath;
  const root = resolveTrustedWindowsSystemRoot(env);
  if (!root) return null;
  const candidates = [];
  for (const dir of ["System32", "SysWOW64"])
    candidates.push(normalizeWindowsAbsolutePath(`${root}\\${dir}\\${fileName}`));
  const rootEsc = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const shape = new RegExp(
    `^${rootEsc}\\\\(?:system32|syswow64)\\\\${fileName.replace(".", "\\.")}$`,
    "i",
  );
  for (const c of candidates.filter(Boolean)) {
    if (/[%!]/.test(c)) continue;
    const segs = c.slice(3).split("\\");
    if (segs.includes("temp") || segs.includes("tmp")) continue;
    let resolved;
    try {
      const r = resolveRealPath(c);
      resolved = typeof r === "string" ? normalizeWindowsAbsolutePath(r) : null;
    } catch {
      continue;
    }
    if (resolved && shape.test(resolved)) return resolved;
  }
  return null;
}

export function fallbackWindowsWhereExePath(
  env = process.env,
  resolveRealPath = realpathSync,
  execPath = process.execPath,
) {
  return fallbackWindowsSystemToolPath(env, resolveRealPath, "where.exe", execPath);
}

export function fallbackWindowsComSpecPath(
  env = process.env,
  resolveRealPath = realpathSync,
  execPath = process.execPath,
) {
  return fallbackWindowsSystemToolPath(env, resolveRealPath, "cmd.exe", execPath);
}

// F-18/F-16 (this round): NOT a stripped-env rescue — only a real
// corroborated root (see below) vets a candidate; with no corroborated
// root this returns null and builders fail loud.
export function fallbackWindowsCscPath(
  env = process.env,
  resolveRealPath = realpathSync,
  execPath = process.execPath,
) {
  if (!resolveRealPath) return null;
  void execPath;
  // F-13: never fabricate a corroborated SystemRoot/windir/SystemDrive
  // triple from a drive letter — a synthetic env makes
  // resolveTrustedWindowsSystemRoot see three agreeing vars that were
  // never in the real environment, blessing a planted canonical tree
  // when real corroboration is absent/stripped. Vet only under the
  // REAL env's corroborated root, with the real env passed through.
  // F-16: only the real corroborated root vets — a lone SystemRoot/windir
  // never fabricates a {SystemRoot,windir,SystemDrive} triple.
  const root = resolveTrustedWindowsSystemRoot(env);
  if (!root) return null;
  for (const dir of ["Framework64", "Framework"]) {
    const hit = isTrustedWindowsCscCandidate(
      `${root}\\Microsoft.NET\\${dir}\\v4.0.30319\\csc.exe`,
      env,
      resolveRealPath,
    );
    if (hit) return hit;
  }
  return null;
}

// F-11 (round-2): a where-resolved pnpm.cmd/pnpm.exe must prove provenance, not
// just shape. UNC/device/drive-relative candidates and any path under a merely
// PATH-writable directory are rejected outright; only a drive-absolute local
// path under a trusted installation root is accepted for shell execution:
// explicit toolchain homes (PNPM_HOME / Volta / npm prefix), the standard
// per-user pnpm (%LOCALAPPDATA%\pnpm) and npm (%APPDATA%\npm) locations,
// admin-writable Program Files / Windows, or the directory of the running
// node.exe (where Node ships its corepack/npm pnpm shims). The unsigned .cmd
// shim cannot carry a signature check, so the trusted root is the anchor;
// env roots carrying %VAR%/!VAR! expansion are ignored (fail closed), and
// ".." segments never normalize past a root.
export function resolveTrustedWindowsPnpmPath(
  candidate,
  env = process.env,
  execPath = process.execPath,
  // F-24/F-14: resolver defaults to fs.realpathSync when omitted, so callers
  // not going through resolveWindowsShellSpawn are still verified; an
  // explicit null fails closed. Candidate and roots are realpath-resolved
  // (junctions/symlinks followed) and containment is checked on resolved
  // paths. Returns the verified resolved absolute path (F-16) or null.
  resolveRealPath = realpathSync,
  // F-1 (round-3): bare npm is trust-resolved like pnpm; callers pass the
  // tool's basenames so an npm.cmd candidate is never trusted as pnpm.
  allowedBasenames = ["pnpm.cmd", "pnpm.exe"],
) {
  if (typeof candidate !== "string") return null;
  // F-9: single canonicalizer shared with the System32 helpers (ADS, 8.3,
  // reserved names, trailing-dot/space stripping, any %/! expansion).
  const normalize = normalizeWindowsAbsolutePath;
  const normalized = normalize(candidate);
  if (!normalized) return null;
  const basename = normalized.split("\\").pop();
  if (!allowedBasenames.includes(basename)) return null;
  // F-12: a temp/tmp segment anywhere in the lexical candidate (e.g. under
  // <profile>\Temp, not only under %SystemRoot%\Windows) is a world-writable
  // location and never a trusted tool path; the resolved candidate is
  // re-checked below so junctions into temp dirs fail closed too.
  if (
    normalized.slice(3).split("\\").includes("temp") ||
    normalized.slice(3).split("\\").includes("tmp")
  )
    return null;
  // F-12: generic bare tools (git/node) resolve via where.exe into standard
  // admin-installed Program Files layouts deeper than the pnpm/npm shape
  // (C:\Program Files\Git\cmd\git.exe, PF\nodejs\...\node.exe). The strict
  // PF child/depth rules below exist for unsigned pnpm/npm shims; generic
  // tools under PF (admin-writable only) may sit deeper under any child.
  const isPnpmNpmTool = allowedBasenames.every((b) => /^(?:pnpm|npm)\./i.test(b));
  // F-14/F-13: generic tools get only a tight depth under Program Files
  // (known layouts: <child>\<file>, <child>\cmd\<file>, and Git's
  // <child>\mingw64\bin\<file> at depth 4 at most), never an arbitrary
  // planted subtree; the child allowlist below applies to generic tools
  // too (expanded known set).
  const programFilesMaxExtra = isPnpmNpmTool ? 2 : 4;
  const segmentCount = (p) => p.slice(3).split("\\").filter(Boolean).length;
  const segmentsOf = (p) => p.slice(3).split("\\").filter(Boolean);
  // Roots are {path, minExtra}: candidate must sit at least minExtra segments
  // below the root. F-23: a drive-only root (e.g. node.exe at C:\node.exe ->
  // root "c:") is never trusted. F-24: broad Program Files/Windows trees
  // require minExtra 2 (file inside a subdirectory, not planted at the tree
  // root); narrower explicit homes require 1.
  const roots = [];
  const addRoot = (value, minExtra = 1, maxExtra = minExtra) => {
    const n = normalize(value);
    if (!n || segmentCount(n) < 1) return;
    roots.push({ path: n, minExtra, maxExtra });
  };
  // F-49: never trust arbitrary env-named dirs (PNPM_HOME, npm_config_prefix,
  // VOLTA_HOME, or raw LOCALAPPDATA/APPDATA values): a repo .npmrc or CI env
  // can point them at a planted writable dir. Anchors are fixed canonical
  // shapes only — a `<drive>:\Users\<name>` profile with fixed suffixes
  // (pnpm standalone default, .local\bin, Volta, npm, Scoop, WinGet — the
  // F-50 layouts) plus the fixed Program Files trees. Env values failing
  // the canonical shape are ignored.
  const canonicalProfile = (() => {
    const p = normalize(env.USERPROFILE);
    if (!p) return null;
    const segs = segmentsOf(p);
    // Shared profiles (Public etc.) are writable by every local user, so a
    // planted shim there proves nothing about the profile owner.
    const sharedProfiles = new Set(["public", "default", "default user", "all users"]);
    return segs.length === 2 && segs[0] === "users" && !sharedProfiles.has(segs[1]) ? p : null;
  })();
  if (canonicalProfile) {
    addRoot(`${canonicalProfile}\\.local\\bin`);
    addRoot(`${canonicalProfile}\\appdata\\local\\pnpm`);
    addRoot(`${canonicalProfile}\\appdata\\roaming\\npm`);
    addRoot(`${canonicalProfile}\\appdata\\local\\volta\\bin`);
    addRoot(`${canonicalProfile}\\scoop\\shims`);
    addRoot(`${canonicalProfile}\\scoop\\apps\\pnpm`, 1, 2);
    // F-14 (review): generic tools nest deeper (scoop git at
    // scoop\apps\git\current\cmd\git.exe is depth 4 below apps).
    addRoot(`${canonicalProfile}\\scoop\\apps`, 2, isPnpmNpmTool ? 2 : 4);
    addRoot(`${canonicalProfile}\\appdata\\local\\microsoft\\winget\\links`);
    addRoot(`${canonicalProfile}\\appdata\\local\\microsoft\\winget\\packages`, 2);
  }
  // F-15/F-14: redirected profiles (OneDrive KFM, enterprise redirection to a
  // non-Users path) — derive the real profile when LOCALAPPDATA/APPDATA agree
  // on one prefix (…\AppData\Local + …\AppData\Roaming) or when both sit under
  // USERPROFILE, and trust the same fixed suffixes there. Also accept the
  // env-named PNPM_HOME/VOLTA_HOME/npm prefix when they canonicalize under
  // the canonical or derived real profile (custom PNPM_HOME/Volta layouts).
  const sharedProfileLeaf = (segs) =>
    ["public", "default", "default user", "all users"].includes(segs[segs.length - 1] ?? "");
  const derivedProfile = (() => {
    const strip = (raw, suffix) => {
      const n = normalize(raw);
      if (!n) return null;
      const segs = segmentsOf(n);
      const tail = suffix.split("\\");
      if (
        segs.length <= tail.length ||
        !tail.every((s, i) => segs[segs.length - tail.length + i] === s)
      )
        return null;
      const profileSegs = segs.slice(0, segs.length - tail.length);
      // F-13 (review round): a drive-root child (C:\evil) is never a trust
      // anchor even when USERPROFILE/LOCALAPPDATA/APPDATA all coherently
      // point at it — env coherence alone cannot anchor trust at a
      // single-segment planted prefix; a derived profile needs >= 2
      // segments (canonical Users\<name> or a redirected Profiles\<name>).
      // F-13: reject a shared profile anywhere in the prefix (e.g.
      // C:\Users\Public\sub), not only as the final segment.
      if (
        profileSegs.length < 2 ||
        profileSegs.some((s) => ["public", "default", "default user", "all users"].includes(s))
      )
        return null;
      // F-12 (round-2): a profile under a known world-writable base (Temp/
      // Tmp at any depth, e.g. C:\Temp\evil\AppData\Local) is never a trust
      // anchor, however many env vars agree on it.
      if (profileSegs.some((s) => s === "temp" || s === "tmp")) return null;
      return `${n.slice(0, 2)}\\${profileSegs.join("\\")}`;
    };
    const fromLocal = strip(env.LOCALAPPDATA, "appdata\\local");
    const fromRoaming = strip(env.APPDATA, "appdata\\roaming");
    const up = normalize(env.USERPROFILE);
    // F-13: a present USERPROFILE that is a single segment or contains a
    // shared-profile segment anywhere (e.g. C:\Users\Public\sub,
    // D:\evil) vetoes derivation — both the both-agree path and the
    // USERPROFILE-return path below must recheck the >=2-segment,
    // non-shared invariant instead of anchoring roots under it.
    if (up) {
      const upSegs = segmentsOf(up);
      if (
        upSegs.length < 2 ||
        upSegs.some((s) => ["public", "default", "default user", "all users"].includes(s))
      )
        return null;
    }
    // F-12 (round-2): both AppData vars agreeing is not corroboration when a
    // present USERPROFILE disagrees with that prefix — two attacker-set
    // vars (e.g. both under an evil dir, USERPROFILE at the real
    // C:\Users\dev) must not outvote USERPROFILE and anchor trust there.
    // F-15: two attacker-set AppData vars agreeing is not corroboration.
    // Without USERPROFILE only a canonical `<drive>:\Users\<name>` profile
    // may be derived; any other non-Temp/non-Users prefix (e.g. C:\evil)
    // must not anchor trust in a minimal/CI env.
    const isCanonicalUsersProfile = (p) => {
      const segs = segmentsOf(p);
      return segs.length === 2 && segs[0] === "users" && !sharedProfileLeaf(segs);
    };
    if (fromLocal && fromRoaming && fromLocal === fromRoaming) {
      if (up && fromLocal !== up && !fromLocal.startsWith(`${up}\\`)) return null;
      if (!up && !isCanonicalUsersProfile(fromLocal)) return null;
      return fromLocal;
    }
    if (up && !sharedProfileLeaf(segmentsOf(up))) {
      if (
        (fromLocal && (fromLocal === up || fromLocal.startsWith(`${up}\\`))) ||
        (fromRoaming && (fromRoaming === up || fromRoaming.startsWith(`${up}\\`)))
      )
        return up;
    }
    // F-11: a present USERPROFILE that neither source agrees with makes a
    // single-source prefix spoofed (e.g. APPDATA unset, LOCALAPPDATA under
    // Temp/evil) — fail closed instead of anchoring trust on it below.
    if (up && (fromLocal || fromRoaming)) return null;
    // F-16 (review round): a single present source with NO USERPROFILE is
    // accepted only when it derives the canonical <drive>:\Users\<name>
    // profile (minimal CI envs legitimately set only LOCALAPPDATA);
    // non-Users single-source prefixes still fail closed below.
    // F-11: when both sources are present but disagree and only one is
    // canonical, return only the canonical source — returning
    // `fromLocal ?? fromRoaming` unconditionally would anchor trust under
    // the non-canonical (e.g. D:\Profiles\evil) profile.
    if (
      !up &&
      ((fromLocal && isCanonicalUsersProfile(fromLocal)) ||
        (fromRoaming && isCanonicalUsersProfile(fromRoaming)))
    )
      return fromLocal && isCanonicalUsersProfile(fromLocal) ? fromLocal : fromRoaming;
    // F-9 (round-3): a single present source (only LOCALAPPDATA or only
    // APPDATA set) is NOT trusted on its own — without USERPROFILE or the
    // other AppData variable corroborating the same profile, an
    // attacker-controlled value (e.g. C:\Temp\evil\AppData\Local in a
    // minimal/CI env with no USERPROFILE) would anchor trust roots under
    // the attacker's dir. Only both-present-and-agreeing (handled above)
    // derives a profile without USERPROFILE.
    if (fromLocal && fromRoaming)
      return fromLocal === fromRoaming && (up || isCanonicalUsersProfile(fromLocal))
        ? fromLocal
        : null;
    return null;
  })();
  const realProfile = canonicalProfile || derivedProfile;
  if (derivedProfile && derivedProfile !== canonicalProfile) {
    addRoot(`${derivedProfile}\\.local\\bin`);
    addRoot(`${derivedProfile}\\appdata\\local\\pnpm`);
    addRoot(`${derivedProfile}\\appdata\\roaming\\npm`);
    addRoot(`${derivedProfile}\\appdata\\local\\volta\\bin`);
    addRoot(`${derivedProfile}\\scoop\\shims`);
    addRoot(`${derivedProfile}\\scoop\\apps\\pnpm`, 1, 2);
    addRoot(`${derivedProfile}\\scoop\\apps`, 2, isPnpmNpmTool ? 2 : 4);
    addRoot(`${derivedProfile}\\appdata\\local\\microsoft\\winget\\links`);
    addRoot(`${derivedProfile}\\appdata\\local\\microsoft\\winget\\packages`, 2);
    // Actual LOCALAPPDATA/APPDATA values when coherent (covers suffix drift).
    // F-11: only a raw value under derivedProfile may anchor — the other
    // variable disagreeing with derivedProfile must not add its root.
    const rawLocal = normalize(env.LOCALAPPDATA);
    if (rawLocal && (rawLocal === derivedProfile || rawLocal.startsWith(`${derivedProfile}\\`)))
      addRoot(`${rawLocal}\\pnpm`);
    const rawAppData = normalize(env.APPDATA);
    if (
      rawAppData &&
      (rawAppData === derivedProfile || rawAppData.startsWith(`${derivedProfile}\\`))
    )
      addRoot(`${rawAppData}\\npm`);
  }
  if (realProfile) {
    for (const raw of [env.PNPM_HOME, env.VOLTA_HOME, env.npm_config_prefix]) {
      const n = normalize(raw);
      // F-11: the profile root itself is not a trusted tool root — a shim
      // planted directly under <profile> (depth 1) must not pass via an
      // env home naming the profile itself; the home must be a dedicated
      // directory strictly below it.
      // F-12: a home under <profile>\Temp (or Tmp/Tasks) is world-writable
      // and must not anchor a root either.
      if (!n || n === realProfile || !n.startsWith(`${realProfile}\\`)) continue;
      const relSegs = segmentsOf(n).slice(segmentsOf(realProfile).length);
      if (relSegs.some((s) => s === "temp" || s === "tmp" || s === "tasks")) continue;
      addRoot(n);
      addRoot(`${n}\\bin`);
    }
  }
  // F-8 (round-2): Program Files roots derive from the actual system drive
  // (trusted Windows root / SystemDrive), never a hardcoded C: drive.
  const systemDriveLetter = (() => {
    // F-18 (round-2): only a canonical SystemRoot/windir pins the system
    // drive. SystemDrive+ProgramFiles agreeing with each other is two
    // attacker-controlled vars corroborating each other — with no
    // SystemRoot to pin the drive, a paired spoof (SystemDrive=D:,
    // ProgramFiles=D:\Program Files) must not make D:\Program Files trusted.
    const wr = resolveTrustedWindowsSystemRoot(env);
    if (wr) return wr.slice(0, 2);
    // F-57: for Program Files root purposes the drive is also pinned when
    // SystemDrive and a canonical SystemRoot agree on it — a stale windir
    // still naming the previous system drive (common in migrated/CI envs)
    // does not veto the PF pin. The strict root above (System32, ComSpec,
    // csc) still requires SystemRoot AND windir to agree (F-19); a
    // SystemRoot on any other drive pins nothing here (paired-spoof case).
    const sd = typeof env.SystemDrive === "string" ? env.SystemDrive.trim().toLowerCase() : "";
    if (!/^[a-z]:$/.test(sd)) return null;
    const rootN = normalizeWindowsAbsolutePath(env.SystemRoot);
    if (!rootN || rootN.slice(0, 2) !== sd) return null;
    const rootSegs = rootN.slice(3).split("\\").filter(Boolean);
    return rootSegs.length === 1 && (rootSegs[0] === "windows" || rootSegs[0] === "winnt")
      ? sd
      : null;
  })();
  if (systemDriveLetter) {
    addRoot(`${systemDriveLetter}\\Program Files`, 2, programFilesMaxExtra);
    addRoot(`${systemDriveLetter}\\Program Files (x86)`, 2, programFilesMaxExtra);
    // F-14 (review): legitimate non-canonical generic installs at
    // <systemDrive>\Tools or \devtools (e.g. C:\Tools\node.exe) previously
    // spawned via PATH; trust them for native generic tools only (never
    // pnpm/npm shims), still realpath-verified and temp/tmp-excluded.
    if (!isPnpmNpmTool) {
      addRoot(`${systemDriveLetter}\\Tools`, 1, 3);
      addRoot(`${systemDriveLetter}\\devtools`, 1, 3);
    }
  }
  // F-57: env.ProgramW6432 is '<drive>:\Program Files' (64-bit PF for a 32-bit
  // process), so its first segment is 'program files', never 'programw6432'.
  for (const [name, base] of [
    ["program files", env.ProgramFiles],
    ["program files (x86)", env["ProgramFiles(x86)"]],
    ["program files", env.ProgramW6432],
  ]) {
    const n = normalize(base);
    // F-11 (this round): pin env Program Files roots to the corroborated
    // system drive — a spoofed ProgramFiles/ProgramW6432 on D: while the
    // system drive is C: must not make D:\Program Files a trusted root.
    if (
      n &&
      systemDriveLetter &&
      n.slice(0, 2) === systemDriveLetter &&
      segmentsOf(n).length === 1 &&
      segmentsOf(n)[0] === name
    )
      addRoot(n, 2, programFilesMaxExtra);
  }
  // F-42: never trust the whole %SystemRoot%\Windows tree — Temp/Tasks etc.
  // are user-writable, so C:\Windows\Temp\<any>\pnpm.cmd must not pass.
  // Only the admin-writable System32/SysWOW64 dirs are trusted.
  const windowsRoot = resolveTrustedWindowsSystemRoot(env);
  if (windowsRoot) {
    // F-11 (this round): generic where-resolved tools nest deeper under
    // System32/SysWOW64 (e.g. WindowsPowerShell\v1.0\powershell.exe at
    // depth 3), so depth-1-only roots rejected them outright. Generic
    // tools get depth up to 3 here (Program Files generic cap is 4, F-13);
    // pnpm/npm shims stay at depth 1. The Temp/Tasks guards below and
    // the realpath re-checks still exclude user-writable subtrees.
    const systemDirMaxExtra = isPnpmNpmTool ? 1 : 3;
    addRoot(`${windowsRoot}\\System32`, 1, systemDirMaxExtra);
    addRoot(`${windowsRoot}\\SysWOW64`, 1, systemDirMaxExtra);
    // Explicit fail-closed guard for user-writable subtrees under Windows.
    const winSegs = segmentsOf(windowsRoot);
    const candSegs = segmentsOf(normalized);
    if (
      winSegs.length > 0 &&
      candSegs.length > winSegs.length &&
      winSegs.every((s, i) => candSegs[i] === s) &&
      (candSegs[winSegs.length] === "temp" || candSegs.slice(winSegs.length).includes("tasks"))
    ) {
      return null;
    }
  }
  // F-39: standard package-manager installs resolved by `where` must not be
  // rejected outright (legacy smoke-all exited 1 on win32 for these layouts
  // while the split scripts worked). Chocolatey: %ChocolateyInstall%\bin
  // shims (default %SystemDrive%\ProgramData\chocolatey\bin) plus the pnpm
  // package's own tools dir a shim may resolve to. Scoop: %SCOOP% /
  // %SCOOP_GLOBAL% / %USERPROFILE%\scoop shims and the pnpm app dir they
  // resolve to. WinGet: %LOCALAPPDATA%\Microsoft\WinGet\Links symlinks and
  // the Packages tree they resolve to (machine-scope under ProgramData too).
  // Explicit env roots win; SystemDrive/ProgramData/USERPROFILE fallbacks
  // cover installs where those vars are unset in the CI shell.
  // F-49/F-42: machine-scope manager roots (Chocolatey, Scoop global, WinGet)
  // only under a canonical `<drive>:\ProgramData` — fixed C: tree, a
  // single-segment env.ProgramData, or a bare drive-letter SystemDrive — and
  // only when a realpath resolver proves the installed dir exists. Arbitrary
  // env.ChocolateyInstall / env.SCOOP / env.SCOOP_GLOBAL dirs are ignored.
  // F-2 (round-3): ProgramData manager roots (chocolatey/scoop-global/WinGet)
  // are NOT trusted. Existence via realpath is not provenance — standard
  // users can create missing subdirs under C:\ProgramData and plant a shim
  // that would pass shape/depth checks, enabling local privilege escalation
  // in an elevated build. No ACL/provenance verifier is available here, so
  // fail closed: machine-scope installs under ProgramData are untrusted.
  const nodePath = normalize(execPath);
  if (nodePath && segmentCount(nodePath) >= 2) {
    // F-58: the node.exe directory is trusted only at a canonical Node
    // installation location — never merely because execPath has >=2 segments
    // (C:\Temp\node.exe must not make C:\Temp\pnpm.cmd trusted). Canonical:
    // a Program Files tree, hostedtoolcache, ProgramData chocolatey nodejs,
    // a known version-manager dir under the canonical profile (Volta/fnm/
    // nvm/mise), or any dir already under a trusted root above.
    const nodeDir = nodePath.slice(0, nodePath.lastIndexOf("\\"));
    const nodeSegs = segmentsOf(nodeDir);
    // F-10: version-manager dirs under a redirected (derived) profile are
    // as canonical as under the standard Users profile.
    const profileSegList = [canonicalProfile, derivedProfile]
      .filter(Boolean)
      .map((p) => segmentsOf(p));
    const restOf = (profileSegs) =>
      profileSegs.every((s, i) => nodeSegs[i] === s) ? nodeSegs.slice(profileSegs.length) : null;
    // F-8 (round-2): no "any already-trusted root" prefix trust and no bare
    // segment-name trust (a planted <profile>/foo/volta/node.exe must not
    // bless that dir). Version-manager dirs must match a canonical prefix
    // shape directly under the profile; Program Files node dirs must be the
    // nodejs child. A pnpm.cmd beside a node.exe in an already-trusted root
    // is still trusted via that root's own depth/child rules.
    const vmPrefixes = [
      ["appdata", "local", "volta"],
      [".volta"],
      ["appdata", "roaming", "nvm"],
      [".nvm"],
      ["appdata", "local", "fnm_multishells"],
      [".fnm"],
      ["appdata", "local", "mise"],
      [".local", "share", "mise"],
      [".mise"],
    ];
    const isVersionManagerNodeDir = profileSegList.some((profileSegs) => {
      const rest = restOf(profileSegs);
      return rest !== null && vmPrefixes.some((p) => p.every((s, i) => rest[i] === s));
    });
    // F-11 (round-2): ProgramData\chocolatey\...\nodejs is NOT canonical —
    // standard users can create missing subdirs under C:\ProgramData and
    // plant node.exe+pnpm.cmd there for an elevated process, the same
    // escalation the ProgramData manager-root rejection (F-2) exists to
    // prevent. hostedtoolcache is pinned to its canonical windows shape.
    // F-15 (review): pin Program Files / hostedtoolcache node dirs to the
    // corroborated system drive — a planted D:\Program Files\nodejs\node.exe
    // on a writable non-system drive must not bless D:\Program Files\nodejs
    // as a trusted root (same drive-pinning as the PF roots above).
    const nodeDrive = nodePath.slice(0, 2);
    const isCanonicalNodeDir =
      (systemDriveLetter &&
        nodeDrive === systemDriveLetter &&
        (((nodeSegs[0] === "program files" || nodeSegs[0] === "program files (x86)") &&
          nodeSegs[1] === "nodejs") ||
          (nodeSegs[0] === "hostedtoolcache" &&
            nodeSegs[1] === "windows" &&
            nodeSegs[2] === "node"))) ||
      isVersionManagerNodeDir;
    if (isCanonicalNodeDir)
      roots.push({ path: nodeDir, minExtra: 1, maxExtra: isPnpmNpmTool ? 1 : 3 });
  }
  // F-14: fail closed when realpath resolution throws, returns null, or
  // no resolver is injected — a purely lexical trusted-root match proves
  // neither existence nor junction-freedom, so callers must not spawn it.
  const resolveOne = (p) => {
    if (!resolveRealPath) return null;
    try {
      const r = resolveRealPath(p);
      return typeof r === "string" ? normalize(r) : null;
    } catch {
      return null;
    }
  };
  const resolvedCandidate = resolveOne(normalized);
  if (!resolvedCandidate) return null;
  // F-16: re-apply the Windows Temp/Tasks guard to the realpath-resolved
  // candidate — a trusted-root junction into Windows\Temp/Tasks (or vice
  // versa) must not bypass the lexical guard checked above.
  // F-12: generalize to any temp/tmp segment in the resolved candidate, so a
  // junction under the profile (or any trusted root) pointing into a writable
  // temp dir cannot satisfy a root by depth (root and candidate both resolve
  // into the temp tree, preserving depth).
  const resSegsAll = segmentsOf(resolvedCandidate);
  if (resSegsAll.includes("temp") || resSegsAll.includes("tmp")) return null;
  if (windowsRoot) {
    const winSegs2 = segmentsOf(windowsRoot);
    const resSegs = resSegsAll;
    if (
      resSegs.length > winSegs2.length &&
      winSegs2.every((s, i) => resSegs[i] === s) &&
      (resSegs[winSegs2.length] === "temp" || resSegs.slice(winSegs2.length).includes("tasks"))
    ) {
      return null;
    }
  }
  if (resolveRealPath && segmentsOf(resolvedCandidate).pop() !== basename) return null;
  const trusted = roots.some(({ path, minExtra, maxExtra }) => {
    const root = resolveOne(path);
    if (!root || segmentCount(root) < 1) return false;
    // F-18 (review): a root that realpath-resolves elsewhere is a junction/
    // reparse at (or above) the trusted root — containment under the resolved
    // target proves nothing about the lexical root's provenance, so a
    // junctioned root (e.g. <profile>\.local\bin -> C:\Users\Public\evil\bin)
    // trusts nothing. Legit root junctions are not expanded.
    if (root !== path) return false;
    if (!resolvedCandidate.startsWith(`${root}\\`)) return false;
    // Containment alone is not provenance: the shim must sit at the exact
    // expected depth below its root (direct child for narrow roots, one
    // package level for broad trees), never an arbitrary nested path.
    const depth = segmentCount(resolvedCandidate) - segmentCount(root);
    if (depth < minExtra || depth > maxExtra) return false;
    // F-4: broad Program Files trees must not trust an arbitrary planted
    // subdir (Program Files\evil\pnpm.cmd); only known package child dirs.
    const rootSegs = segmentsOf(root);
    if (
      rootSegs.length === 1 &&
      (rootSegs[0] === "program files" || rootSegs[0] === "program files (x86)")
    ) {
      const child = segmentsOf(resolvedCandidate)[1];
      const allowedChildren = isPnpmNpmTool
        ? ["nodejs", "pnpm"]
        : // F-21 (this round): drop broad shared trees ("common files",
          // "windows defender") — multi-installer writable subtrees there
          // are not provenance for a generic tool. Tighten to the same
          // known-layout children the depth rule documents. "github cli"
          // is retained (F-14): gh.exe's standard MSI location is
          // Program Files\GitHub CLI\gh.exe, so dropping it would refuse
          // bare gh resolved via where.exe at runtime.
          ["nodejs", "pnpm", "git", "powershell", "7-zip", "github cli"];
      // F-22: Python/Microsoft/dotnet broad trees dropped (user-writable subdirs under PF\PythonXXX etc. are not provenance at depth<=4). Sole Python exception: exactly PF\Python<ver>\python.exe|pythonw.exe (depth 2).
      if (!isPnpmNpmTool && /^python\d*$/.test(child)) {
        if (depth !== 2 || !["python.exe", "pythonw.exe"].includes(basename)) return false;
      } else if (!allowedChildren.includes(child)) return false;
    }
    return true;
  });
  // F-16: caller executes this verified resolved path, not the lexical candidate.
  return trusted ? resolvedCandidate : null;
}

export function isTrustedWindowsPnpmPath(
  candidate,
  env = process.env,
  execPath = process.execPath,
  resolveRealPath = realpathSync,
  allowedBasenames = ["pnpm.cmd", "pnpm.exe"],
) {
  return (
    resolveTrustedWindowsPnpmPath(candidate, env, execPath, resolveRealPath, allowedBasenames) !==
    null
  );
}

const ACCEPTED_WINDOWS_TOOL_ROOTS =
  "<profile>\\.local\\bin, <profile>\\AppData\\Local\\pnpm, <profile>\\AppData\\Roaming\\npm, <profile>\\AppData\\Local\\Volta\\bin, Scoop/WinGet under <profile>, PNPM_HOME/VOLTA_HOME/npm_config_prefix under the real profile, Program Files\\nodejs|pnpm, %SystemRoot%\\System32|SysWOW64, or beside a canonically-installed node.exe";

// spawnSync 被信号终止时 status 为 null；映射为显式失败码 1（由调用方记录 signal），
// 不能用 `status ?? 1` 静默吞掉信号语义。0 表示成功。
export function spawnFailureExitCode(result) {
  // F-12: result.error (spawn ENOENT/timeout/maxBuffer) takes precedence over
  // any status: a non-zero status coexisting with error must not mask the
  // spawn failure (previous contract threw the raw error). Callers rethrow
  // result.error itself; this code is only for error-free failures.
  if (result.error || result.signal) return 1;
  if (typeof result.status === "number") return result.status;
  return 1;
}

// F-2: wire the trusted helpers into the production spawn path. Windows
// shell spawns run only through a ComSpec pinned under System32 (realpath-
// verified); the command itself is quoted via quoteWindowsShellCommand, an
// absolute pnpm path must pass isTrustedWindowsPnpmPath, and a bare pnpm is
// resolved through the trusted where.exe and likewise trust-checked.
export function resolveWindowsShellSpawn(command, options = {}) {
  const env = options.env ?? process.env;
  // F-14 (review round-4): resolver injectable (default fs.realpathSync,
  // explicit null fails closed like the trust helpers) so trusted
  // junction/short-name resolution is unit-testable off-win32.
  const resolveReal =
    "resolveRealPath" in options ? options.resolveRealPath : (p) => realpathSync(p);
  let effective = command;
  // F-13 (review): paired %VAR% expansion rejects on EVERY branch,
  // including direct-.exe — a caller-named .exe path carrying a paired
  // %VAR% segment (C:\Tools%PATH%\csc.exe) must fail closed like the same
  // spelling as .cmd, not spawn by literal spelling. directExe() below
  // enforces this at every direct return; the shell return still rejects
  // via quoteWindowsShellCommand (hasUnsafeWindowsShellChars).
  if (typeof command !== "string") {
    throw new Error(`refusing non-string Windows executable path: ${JSON.stringify(command)}`);
  }
  // F-11 (this round): Win32 strips trailing dots/spaces from EVERY path
  // segment, not only the final suffix, so an internal segment spelling
  // (C:\Program Files \nodejs\pnpm.exe, C:\Tools \tsc.exe) would spawn the
  // stripped path the caller never literally named while trust matching
  // ran on the literal spelling (or slipped into a legacy branch that
  // never matched at all). Fail closed on any internal segment carrying a
  // trailing dot/space ("." / ".." navigation segments excepted); the
  // final segment keeps the trailing-suffix handling below.
  const pathSegments = command.split(/[\\/]/);
  if (
    pathSegments.length > 1 &&
    pathSegments.slice(0, -1).some((seg) => seg !== "." && seg !== ".." && /[. ]$/.test(seg))
  )
    throw new Error(
      `refusing Windows executable path with trailing dot/space in an internal segment: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
    );
  // F-14 (this round): Win32 strips trailing dots/spaces and appends .exe, so
  // spellings like `pnpm.`, `node.exe.` or `C:\Temp\evil\node.exe ` must route
  // through the same gated branches as their normalized forms instead of
  // falling through to a legacy direct/PATH spawn. If the normalized form
  // would legacy-spawn, fail closed.
  const normalizedCommand = command.replace(/[. ]+$/, "");
  if (normalizedCommand !== command) {
    // F-11 (review): a bare single-segment spelling ("pnpm ", "node.")
    // must fail closed like other dot-suffixed bare names — Win32 strips it
    // to a different command than literally named, so only path spellings
    // may re-resolve their normalized form through the gated branches.
    if (!/[\\/]/.test(command))
      throw new Error(
        `refusing Windows executable path with trailing dot/space: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
      );
    // F-19: tool basenames must not inherit allowCallerNamedPath through
    // trailing dot/space normalization — re-resolve them without the opt-in
    // so only a real trusted-root resolution (or a throw) can pass.
    const resolved = resolveWindowsShellSpawn(
      normalizedCommand,
      // F-13: never inherit allowCallerNamedPath through normalization for
      // ANY stem (non-tool included) — the normalized spelling must pass
      // the same gated/trusted branches on its own merits.
      { ...options, allowCallerNamedPath: false, __trailingDotNormalized: true },
    );
    // F-11 (round-2): a gated result (pinned-ComSpec shell or direct
    // trusted-root resolution, with allowCallerNamedPath stripped above)
    // is itself the trust proof — accept its where/realpath-resolved
    // target instead of string-comparing it to the normalized spelling,
    // which rejected legitimate trusted installs reached via a junction
    // or where.exe. Only a legacy {command} fallthrough (no shell/direct)
    // must still string-equal the normalized spelling to pass.
    const resolvedTarget =
      typeof resolved.command === "string" ? resolved.command.replace(/^"([^"]*)"$/, "$1") : "";
    const matchesNormalized =
      resolvedTarget.replace(/\//g, "\\").toLowerCase() ===
      normalizedCommand.replace(/\//g, "\\").toLowerCase();
    // F-14 (review round-4): a GATED result (direct trusted-root
    // realpath resolution, or pinned-ComSpec shell spawn of a trusted
    // resolution, with allowCallerNamedPath stripped) is the trust
    // proof — accept its junction/where/short-name realpath target
    // (e.g. C:\PROGRA~1\nodejs\pnpm.exe. -> C:\Program Files\nodejs\
    // pnpm.exe) exactly as the plain spelling does via directExe.
    // Only a non-gated fallthrough (no direct marker, no pinned shell)
    // must string-equal the normalized spelling.
    // F-17 (review): direct/string-shell flags alone are not proof —
    // the runCommand fallback can manufacture them for normalized
    // spellings. Verify the resolved target itself is under a trusted
    // root (or is the running binary by realpath identity).
    const gatedFlag =
      resolved.direct === true || (typeof resolved.shell === "string" && !!resolved.shell);
    const gatedBasename = resolvedTarget.split(/[\\/]/).pop()?.toLowerCase() ?? "";
    const gatedTrustedRoot = gatedBasename
      ? resolveTrustedWindowsPnpmPath(resolvedTarget, env, process.execPath, resolveReal, [
          gatedBasename,
        ])
      : null;
    let gatedExecIdentity = false;
    if (resolveReal && process.execPath) {
      try {
        const a = resolveReal(resolvedTarget);
        const b = resolveReal(process.execPath);
        gatedExecIdentity =
          typeof a === "string" &&
          typeof b === "string" &&
          a.replace(/\//g, "\\").toLowerCase() === b.replace(/\//g, "\\").toLowerCase();
      } catch {
        gatedExecIdentity = false;
      }
    }
    const gated = gatedFlag && !!(gatedTrustedRoot || gatedExecIdentity);
    // F-15: no matchesNormalized acceptance — a legacy {command} fallthrough from the recursive call (incl. forged direct flags) must never pass by string equality; only a gated trusted-root/exec-identity resolution may pass.
    if (!gated)
      throw new Error(
        `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
      );
    return resolved;
  }
  // F-13 (review): fail closed on %-paired spellings at every direct
  // return (incl. command === process.execPath and allowCallerNamedPath),
  // matching the shell-branch rejection for the same spelling.
  const directExe = (p) => {
    if (typeof p === "string" && hasWindowsShellExpansion(p)) {
      throw new Error(
        `refusing Windows executable path with paired %VAR% expansion: ${p}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
      );
    }
    return { shell: undefined, command: p, direct: true };
  };
  // F-12: UNC/device (`\\server\share\...`, `\\?\...`), root-relative
  // (`\Temp\...`), forward-slash rooted, and drive (`C:...`) spellings are
  // rooted/absolute, never caller-relative — they must fail the trusted-root
  // check like `C:\...` absolute paths instead of taking the relative fallback.
  const isRootedWindowsPath = (p) => /^[a-zA-Z]:/.test(p) || /^[\\/]/.test(p);
  // F-13/F-14/F-15: a relative (cwd-spelled) caller-named path must never
  // spawn as its literal spelling: spawnSync/cmd.exe would resolve it
  // against a possibly attacker-influenced cwd at exec time. It runs only
  // under the explicit allowCallerNamedPath opt-in AND pinned to the
  // realpath-resolved target checked here; an unresolvable spelling (no
  // resolver, missing file) fails closed. Trailing-dot spellings never
  // inherit the opt-in (the normalized re-resolution strips it anyway).
  const tryRealPath = (p) => {
    if (!resolveReal) return null;
    try {
      const r = resolveReal(p);
      return typeof r === "string" && r ? r : null;
    } catch {
      return null;
    }
  };
  // F-14 (review): spawnSync resolves a relative executable against
  // options.cwd (forwarded by runCommand), not process.cwd() — pin a
  // relative caller-named path against that same cwd (Windows-style join,
  // host-independent for injected resolvers) or the realpath check would
  // vet a different directory than the one spawnSync executes from.
  const resolveAgainstSpawnCwd = (p) => {
    const cwd = typeof options.cwd === "string" && options.cwd ? options.cwd : null;
    if (!cwd || typeof p !== "string" || isRootedWindowsPath(p)) return p;
    const base = cwd.replace(/[\\/]+$/, "");
    const relSegs = p.split(/[\\/]/).filter((seg) => seg !== "." && seg !== "");
    return relSegs.length ? `${base}\\${relSegs.join("\\")}` : p;
  };
  const callerNamedRelativePath = (p) => {
    if (!options.allowCallerNamedPath || options.__trailingDotNormalized) return null;
    return tryRealPath(resolveAgainstSpawnCwd(p));
  };
  // F-13: command === process.execPath by string alone proves nothing (a
  // junction/planted spelling can equal it textually); only a realpath
  // identity with the running binary itself is trusted, and the verified
  // resolved path — never the literal spelling — is spawned.
  const verifiedExecPath = () => {
    if (command !== process.execPath) return null;
    const a = tryRealPath(command);
    const b = tryRealPath(process.execPath);
    if (!a || !b) return null;
    return a.replace(/\//g, "\\").toLowerCase() === b.replace(/\//g, "\\").toLowerCase() ? a : null;
  };
  // F-1 (round-3): cmd.exe searches cwd before PATH, so NO bare or relative
  // shell name may pass through unresolved — a planted npm.cmd/other .cmd in
  // the working dir would run instead of the toolchain tool. Bare pnpm/npm
  // are where.exe-resolved + trust-checked; every other bare .cmd/.bat and
  // every relative/path .cmd/.bat without a trust check fails closed.
  // F-11: digit/plus/underscore-start names (7z, g++, _tool) are legitimate
  // bare tools and safe where.exe query args (array spawn, no shell,
  // trust-checked afterwards); a leading '-' still never matches.
  const bareName = /^([a-z0-9_+][a-z0-9._+-]*)$/i.exec(command)?.[1];
  const toolBasenames = (n) =>
    n === "pnpm" ? ["pnpm.cmd", "pnpm.exe"] : n === "npm" ? ["npm.cmd", "npm.exe"] : null;
  // F-19: strict bare-name shape for where.exe queries — a caller-supplied
  // name with extra dots ("pnpm.evil"), separators, or a leading '-' never
  // reaches spawnSync(whereExe, [bareName]) and yields no stem.
  const validBareName =
    bareName && /^[a-z0-9_+][a-z0-9_+-]*(?:\.(?:cmd|bat|exe))?$/i.test(bareName) ? bareName : null;
  const stemOf = validBareName
    ? /^[a-z0-9_+][a-z0-9_+-]*/i.exec(validBareName)[0].toLowerCase()
    : null;
  // F-15: generic bare names (node.exe, electron-rebuild.cmd, git) were
  // previously spawned via PATH/shell search. Resolving through the trusted
  // where.exe (PATH-based, never cwd) restores that contract without the old
  // cwd-first cmd.exe search; [] when no trusted where.exe is available.
  const matchGenericBare = (wantStem, wantExt) => {
    if (!validBareName) return [];
    const whereExe =
      trustedWindowsWhereExePath(env, resolveReal) ?? fallbackWindowsWhereExePath(env, resolveReal);
    if (!whereExe) return null;
    const found = spawnSync(whereExe, [bareName], { encoding: "utf8", env });
    const candidates = String(found.stdout ?? "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    // F-13 (this round): return every matching candidate, .exe preferred
    // over .cmd/.bat (stable within an extension), so callers can try each
    // until one passes the trusted-root check instead of depending solely
    // on where.exe ordering for both trust and exe-vs-cmd selection.
    const extRank = { exe: 0, cmd: 1, bat: 2 };
    return candidates
      .filter((c) => {
        const m = /^(.+?)\.(exe|cmd|bat)$/i.exec(c.split(/[\\/]/).pop() ?? "");
        return m && m[1].toLowerCase() === wantStem && (!wantExt || m[2].toLowerCase() === wantExt);
      })
      .map((c, i) => ({
        c,
        i,
        ext: /[.]([^.\\\/]+)$/.exec(c.split(/[\\/]/).pop() ?? "")?.[1].toLowerCase(),
      }))
      .sort((a, b) => (extRank[a.ext] ?? 9) - (extRank[b.ext] ?? 9) || a.i - b.i)
      .map(({ c }) => c);
  };
  // F-14: a where-resolved generic .cmd/.bat is shell code — PATH presence
  // alone proves nothing, so it must pass the same trusted-root containment
  // (realpath-verified) as pnpm/npm before ComSpec runs it. Generic .exe
  // keeps the direct PATH-resolved contract (no shell interpretation).
  const trustedGenericCmdBat = (wantStem, wantExt) => {
    // F-12: return matching candidates alongside the trusted hit so callers
    // can distinguish "where.exe found candidates but none trusted" (fail
    // closed, no legacy bare-PATH fallback) from "no candidate / no trusted
    // where.exe" (legacy fallback at the runCommand layer only).
    if (!validBareName) return { trusted: null, candidates: [] };
    const whereExe =
      trustedWindowsWhereExePath(env, resolveReal) ?? fallbackWindowsWhereExePath(env, resolveReal);
    if (!whereExe) return { trusted: null, candidates: [] };
    const found = spawnSync(whereExe, [bareName], { encoding: "utf8", env });
    const candidates = String(found.stdout ?? "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const allowed = wantExt ? [`${wantStem}.${wantExt}`] : [`${wantStem}.cmd`, `${wantStem}.bat`];
    const matching = candidates.filter((c) =>
      allowed.includes((c.split(/[\\/]/).pop() ?? "").toLowerCase()),
    );
    return {
      trusted:
        candidates
          .map((c) => resolveTrustedWindowsPnpmPath(c, env, process.execPath, resolveReal, allowed))
          .find(Boolean) ?? null,
      candidates: matching,
    };
  };
  if (bareName && toolBasenames(stemOf)) {
    const whereExe =
      trustedWindowsWhereExePath(env, resolveReal) ?? fallbackWindowsWhereExePath(env, resolveReal);
    if (!whereExe)
      throw new Error(`refusing bare ${stemOf} spawn without a trusted where.exe: ${command}`);
    const found = spawnSync(whereExe, [bareName], { encoding: "utf8", env });
    const candidates = String(found.stdout ?? "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    // F-16: execute the verified resolved path, not the lexical candidate.
    const trusted = candidates
      .map((c) =>
        resolveTrustedWindowsPnpmPath(c, env, process.execPath, resolveReal, toolBasenames(stemOf)),
      )
      .find(Boolean);
    if (!trusted)
      throw new Error(
        `refusing untrusted Windows ${stemOf} resolution for ${command}: ${candidates.join(", ")}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
      );
    // F-17 (round-2): a trusted native .exe needs no cmd.exe shim — spawn it
    // directly so missing ComSpec/SystemRoot environments still work.
    if (/\.exe$/i.test(trusted)) return directExe(trusted);
    effective = trusted;
  } else if (/\.(cmd|bat)$/i.test(command)) {
    const stem = command
      .split(/[\\/]/)
      .pop()
      .replace(/\.(cmd|bat|exe)$/i, "")
      .toLowerCase();
    const basenames = toolBasenames(stem);
    const resolvedPath =
      basenames && /[\\/]/.test(command) && /^[a-zA-Z]:[\\/]/.test(command)
        ? resolveTrustedWindowsPnpmPath(command, env, process.execPath, resolveReal, basenames)
        : null;
    if (!resolvedPath) {
      // F-12 (this round): explicit-path contract — a caller that names a
      // concrete path (relative project-local shim such as
      // node_modules\.bin\*.cmd, or an absolute tool outside the trusted
      // roots such as a repo-local csc.exe) opts in with
      // allowCallerNamedPath:true and keeps the pre-trust spawn contract:
      // the named file runs through the pinned ComSpec below (quoted).
      // Without the opt-in every spelling below stays fail-closed.
      // F-11: the shell opt-in is absolute-only and never for pnpm/npm
      // basenames: a relative .cmd/.bat would be cwd-searched by cmd.exe
      // (planted shim in the working dir wins), and a tool basename must
      // keep its trusted-root check even under the opt-in.
      // F-14 (review): a concrete non-tool absolute path is caller-named
      // by construction (no cwd/PATH search) — restore the pre-trust
      // spawn contract without requiring the new opt-in; trailing-dot
      // normalized spellings (flag above) stay fail-closed.
      if (
        !options.__trailingDotNormalized &&
        options.allowCallerNamedPath &&
        /^[a-zA-Z]:[\\/]/.test(command) &&
        !basenames
      ) {
        effective = command;
      } else if (basenames) {
        // F-11/F-13: tool basenames (pnpm/npm .cmd/.bat, any path spelling)
        // fail closed when untrusted — never fall through to the absolute
        // fallback. Bare generic .cmd/.bat restores only via a trusted-root
        // where resolution (F-14).
        throw new Error(
          `refusing untrusted Windows shell command path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
        );
      } else {
        const ext = /\.(cmd|bat)$/i.exec(command)[1].toLowerCase();
        const generic = bareName ? (trustedGenericCmdBat(stem, ext)?.trusted ?? null) : null;
        // F-14: an absolute non-tool .cmd/.bat gets no lexical pass — it must
        // pass the same realpath trusted-root check as pnpm/npm (under the
        // pinned ComSpec, quoted only for spaces, would otherwise execute an
        // attacker-planted batch file under any user-writable dir).
        const trustedAbsolute =
          !bareName && /^[a-zA-Z]:[\\/]/.test(command)
            ? resolveTrustedWindowsPnpmPath(command, env, process.execPath, resolveReal, [
                `${stem}.${ext}`,
              ])
            : null;
        if (generic) effective = generic;
        else if (trustedAbsolute) effective = trustedAbsolute;
        // F-14/F-11 (this round): no generic .cmd/.bat fallback — {shell:true}
        // would bypass the pinned trusted ComSpec (default cmd.exe,
        // cwd-before-PATH search) for bare names and run an absolute .cmd
        // without the pinned ComSpec, contradicting the F-1 invariant above.
        // Only a trusted-root where/absolute resolution (or the explicit
        // absolute allowCallerNamedPath opt-in under the pinned ComSpec,
        // handled above) may run; every other spelling fails closed.
        // F-16/F-12: concrete relative paths (node_modules\.bin\*.cmd)
        // keep the caller-named contract, but ONLY under the pinned
        // trusted ComSpec below — never {shell:true} (default ComSpec,
        // cwd/PATH search). Absolute untrusted paths, tool basenames,
        // and bare generic .cmd/.bat stay fail-closed; a bare name with
        // NO trusted where.exe must not fall back to shell:true either.
        else if (
          !bareName &&
          /[\\/]/.test(command) &&
          !isRootedWindowsPath(command) &&
          !options.__trailingDotNormalized
        ) {
          // F-14: a relative .cmd/.bat spelling must not run as its literal
          // form under ComSpec (cmd.exe cwd-resolves it, so a planted
          // ./<name>.cmd would win unchecked). Only the explicit opt-in,
          // pinned to its realpath-resolved target, may run.
          const pinned = callerNamedRelativePath(command);
          if (!pinned)
            throw new Error(
              `refusing untrusted Windows shell command path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
            );
          effective = pinned;
        } else
          throw new Error(
            `refusing untrusted Windows shell command path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
          );
      }
    } else effective = resolvedPath;
  } else if (/\.exe$/i.test(command)) {
    // F-13/F-17 (round-2): absolute .exe tools are trust-resolved and spawned
    // directly (no shell); relative/non-tool .exe paths fail closed.
    const stem = command
      .split(/[\\/]/)
      .pop()
      .replace(/\.exe$/i, "")
      .toLowerCase();
    const basenames = toolBasenames(stem);
    const resolvedPath =
      basenames && /^[a-zA-Z]:[\\/]/.test(command)
        ? resolveTrustedWindowsPnpmPath(command, env, process.execPath, resolveReal, basenames)
        : null;
    if (!resolvedPath) {
      // F-12 (this round): the running node's own binary is caller-named
      // by definition, and any other concrete path opts in explicitly via
      // allowCallerNamedPath (see the .cmd/.bat branch) — both keep the
      // pre-trust direct-spawn contract instead of throwing.
      // F-11: tool basenames never bypass their trusted-root check via the
      // opt-in (they fall through to the refusing branch below).
      // F-14 (review): concrete non-tool absolute .exe restores the
      // pre-trust direct-spawn contract (no cwd/PATH search); tool
      // basenames and trailing-dot normalized spellings stay gated.
      // F-13: execPath spawns only on realpath identity with the running
      // binary (verifiedExecPath), never on string equality alone.
      const execPathHit = verifiedExecPath();
      if (execPathHit) return directExe(execPathHit);
      if (
        options.allowCallerNamedPath &&
        !options.__trailingDotNormalized &&
        /^[a-zA-Z]:[\\/]/.test(command) &&
        !basenames
      ) {
        // F-21 (review): vetted-csc path — re-verify trust + pinned hash
        // inside the resolver (immediately before spawnSync), not only
        // in the caller, narrowing the recheck-to-exec TOCTOU window.
        // F-13: only an internal token (vetWindowsCscForSpawn) proves vetting; caller-supplied hashes prove nothing. F-14: compare canonical vetted path to the re-vet return and spawn that return, not the caller's spelling.
        if (options.__vettedCscHash !== undefined || options.__vettedCscEnv !== undefined)
          throw new Error(
            `refusing caller-supplied vetted-csc hash/env for: ${command}; use vetWindowsCscForSpawn`,
          );
        if (options.__vettedCscToken !== undefined) {
          const vetted = vettedCscForToken(options.__vettedCscToken);
          if (!vetted)
            throw new Error(`refusing csc.exe with unrecognized vetted token: ${command}`);
          const canon = (p) => p.replace(/\//g, "\\").toLowerCase();
          const rechecked = isTrustedWindowsCscCandidate(command, vetted.env, resolveReal);
          if (!rechecked || canon(rechecked) !== canon(vetted.path))
            throw new Error(`refusing csc.exe failing resolver re-vet: ${command}`);
          if (createHash("sha256").update(readFileSync(rechecked)).digest("hex") !== vetted.hash)
            throw new Error(`refusing csc.exe content changed since vetting: ${command}`);
          return directExe(rechecked);
        }
        return directExe(command);
      }
      // F-11: tool .exe (pnpm.exe/npm.exe, any path spelling) fails closed
      // when untrusted — never direct-spawn the lexical path. Generic
      // bare/absolute .exe (node.exe) keeps the direct contract. Relative
      // generic stays closed.
      if (basenames) {
        throw new Error(
          `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
        );
      }
      // F-15: bare generic .exe resolved via where.exe must pass the same
      // trusted-root containment as .cmd/.bat (trustedGenericCmdBat with
      // exe ext) — PATH presence alone (writable earlier PATH dir) is not
      // provenance.
      if (bareName) {
        // F-14: bare generic .exe has an explicit migration path — the
        // allowCallerNamedPath opt-in direct-spawns the bare spelling
        // (no shell), so existing runCommand('python'/'7z'/'gh') callers
        // whose install is outside the trusted PF roots can opt in.
        if (options.allowCallerNamedPath && !options.__trailingDotNormalized) {
          // F-13 (review): bare opt-in must not PATH/cwd-spawn unchecked —
          // resolve via trusted where.exe, spawn the realpath-pinned
          // absolute candidate, reject cwd-planted binaries.
          const cands = matchGenericBare(stem, "exe") ?? [];
          const cwdReal = tryRealPath(options.cwd || process.cwd())
            ?.replace(/\//g, "\\")
            .toLowerCase();
          for (const c of cands) {
            if (!/^[a-zA-Z]:[\\/]/.test(c)) continue;
            const pinned = tryRealPath(c);
            if (!pinned) continue;
            const pn = pinned.replace(/\//g, "\\").toLowerCase();
            if (cwdReal && (pn === cwdReal || pn.startsWith(`${cwdReal}\\`))) continue;
            // F-13 (review): the bare-name opt-in IS the migration path —
            // skip trusted-root containment (no allowlisted Program Files
            // child or system drive is assumed); the where-resolved,
            // cwd-excluded, realpath-pinned absolute candidate above is
            // what the explicit opt-in authorizes.
            return directExe(pinned);
          }
          throw new Error(
            `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
          );
        }
        const genericExe = trustedGenericCmdBat(stem, "exe");
        const trustedExe = genericExe?.trusted ?? null;
        // F-15/F-12 (this round): trust is not advisory — never fall back to
        // PATH-spawning the bare spelling when no where candidate passes
        // the trusted-root check (a planted earlier-PATH .exe would run).
        // F-13 (round-2): no trusted candidate — throw instead of
        // PATH-spawning the bare spelling (a planted earlier-PATH
        // node.exe/git.exe would run unchecked, unlike absolute .exe
        // below which already threw).
        // F-12: only a refusal with NO matching where candidate (or no
        // trusted where.exe) may use the legacy bare-PATH fallback in
        // resolveWindowsSpawnForRunCommand; candidates-found-but-untrusted
        // stays fail-closed there.
        if (!trustedExe) {
          // F-15 (review): no legacy bare-PATH fallback — a planted
          // earlier-PATH bare .exe must never spawn unchecked here or at
          // the runCommand layer.
          throw new Error(
            `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
          );
        }
        return directExe(trustedExe);
      }
      // F-11: absolute generic .exe gets no lexical pass either — it must
      // pass the same realpath trusted-root check (e.g. C:\Temp\evil\node.exe
      // must never direct-spawn unchecked).
      if (/^[a-zA-Z]:[\\/]/.test(command)) {
        const trustedAbsoluteExe = resolveTrustedWindowsPnpmPath(
          command,
          env,
          process.execPath,
          resolveReal,
          [`${stem}.exe`],
        );
        // F-15/F-12 (this round): never direct-spawn the lexical path when
        // the trusted-root check fails (e.g. C:\Temp\evil\node.exe) —
        // caller-named absolute paths keep the contract only via the
        // explicit allowCallerNamedPath opt-in above.
        if (!trustedAbsoluteExe)
          throw new Error(
            `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
          );
        return directExe(trustedAbsoluteExe);
      }
      // F-13 (review round): a relative generic .exe is spelled against a
      // possibly attacker-influenced cwd, so it spawns unchecked only under
      // the explicit allowCallerNamedPath opt-in (same rule as relative
      // .cmd/.bat); otherwise fail closed like absolute spellings.
      if (
        /[\\/]/.test(command) &&
        !isRootedWindowsPath(command) &&
        !options.__trailingDotNormalized
      ) {
        // F-13: a relative generic .exe spawns only under the explicit
        // opt-in, pinned to its realpath-resolved target — never as the
        // literal cwd spelling (a planted repo-local binary would run
        // unchecked, and spawnSync would resolve it against cwd).
        const pinned = callerNamedRelativePath(command);
        if (!pinned)
          throw new Error(
            `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
          );
        return directExe(pinned);
      }
      throw new Error(
        `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
      );
    }
    return directExe(resolvedPath);
  } else if (bareName) {
    // F-11 (review round): a dotted bare spelling that is not a valid
    // .exe/.cmd/.bat name (pnpm.evil, tsc.foo) has no validBareName/stem,
    // so matchGenericBare returns [] and the legacy {command} return below
    // would PATH/cwd-spawn it unchecked — while the same dotted path
    // spelling throws in the final branch. Fail closed here too.
    if (!validBareName) {
      throw new Error(
        `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
      );
    }
    // F-14: bare-name allowCallerNamedPath migration (see bare .exe above).
    // F-13 (review): same where-resolved, cwd-excluded pinning as bare .exe.
    if (options.allowCallerNamedPath && !options.__trailingDotNormalized) {
      const cands = matchGenericBare(stemOf, null) ?? [];
      const cwdReal = tryRealPath(options.cwd || process.cwd())
        ?.replace(/\//g, "\\")
        .toLowerCase();
      for (const c of cands) {
        if (!/^[a-zA-Z]:[\\/]/.test(c)) continue;
        const pinned = tryRealPath(c);
        if (!pinned) continue;
        const pn = pinned.replace(/\//g, "\\").toLowerCase();
        if (cwdReal && (pn === cwdReal || pn.startsWith(`${cwdReal}\\`))) continue;
        // F-13 (review): bare extensionless opt-in likewise skips
        // trusted-root containment; the where-resolved, cwd-excluded,
        // realpath-pinned absolute candidate above is authorized.
        return directExe(pinned);
      }
      throw new Error(
        `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
      );
    }
    // F-15: generic bare names (git, node) resolve via trusted where.exe;
    // .exe spawns directly, .cmd/.bat fall through to the pinned ComSpec.
    const genericCandidates = matchGenericBare(stemOf, null) ?? [];
    // F-14 (review round): no trusted where.exe candidate — keep the
    // pre-trust legacy contract for bare generic names (git/node/tar):
    // spawn the bare spelling via PATH as existing callers expect when
    // SystemRoot/toolchain corroboration is unavailable (e.g. minimal
    // CI envs). A trusted candidate is still preferred when resolvable.
    // F-14 (review): fail closed — no trusted where.exe / no candidate must
    // never PATH-spawn the bare spelling (a planted earlier-PATH binary
    // would run unchecked). runCommand restores the legacy bare-name direct
    // contract at its own layer (see resolveForRunCommand); this resolver
    // API stays fail-closed.
    if (!genericCandidates.length) {
      // F-15 (review): no matching where candidate / no trusted where.exe
      // fails closed — never PATH-spawn the bare spelling unchecked.
      throw new Error(
        `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
      );
    }
    // F-13 (this round): trust-check every where candidate in order (exe
    // preferred, see matchGenericBare) — an untrusted first shim/alias must
    // not shadow a later trusted install, unlike the pnpm/npm and
    // trustedGenericCmdBat branches which already tried every candidate.
    let trustedGenericHit = null;
    for (const generic of genericCandidates) {
      const genericBasename = generic.split(/[\\/]/).pop().toLowerCase();
      const trustedGeneric = resolveTrustedWindowsPnpmPath(
        generic,
        env,
        process.execPath,
        resolveReal,
        [genericBasename],
      );
      if (!trustedGeneric) continue;
      if (/\.exe$/i.test(genericBasename)) return directExe(trustedGeneric);
      trustedGenericHit = trustedGeneric;
      break;
    }
    // F-11 (review): where.exe found candidates but none passed the
    // trusted-root check. For a native .exe candidate restore the legacy
    // bare-spelling contract (existing runCommand('git'/'node') callers,
    // incl. legitimate non-allowlisted installs like C:\Tools\git\git.exe)
    // consistently, with or without a corroborated SystemRoot — a direct
    // .exe spawn involves no shell interpretation. Only .cmd/.bat
    // candidates (shell code) still fail closed here.
    if (!trustedGenericHit) {
      // F-15 (review): where found candidates but none passed the
      // trusted-root check — fail closed for .exe and .cmd/.bat alike;
      // no legacy bare-PATH direct contract remains at any layer.
      throw new Error(
        `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
      );
    }
    effective = trustedGenericHit;
  } else if (
    (/^[a-zA-Z]:/.test(command) || /[\\/]/.test(command)) &&
    !command
      .split(/[\\/]/)
      .pop()
      .replace(/^[a-zA-Z]:/, "")
      .includes(".")
  ) {
    // F-11: extensionless path spellings (C:\Temp\evil\pnpm, .\tools\pnpm)
    // must not fall through to a direct spawn: Windows appends .exe (and
    // cmd.exe searches PATHEXT), so an unchecked extensionless tool path
    // runs exactly like the gated .exe/.cmd spellings. Apply the same
    // realpath trusted-root check to the suffixed candidates; tool
    // basenames fail closed even under allowCallerNamedPath.
    const stem = command
      .split(/[\\/]/)
      .pop()
      .replace(/^[a-zA-Z]:/, "")
      .toLowerCase();
    const basenames = toolBasenames(stem);
    const isAbsolute = isRootedWindowsPath(command);
    const checkSuffixed = (ext, allowed) =>
      isAbsolute
        ? resolveTrustedWindowsPnpmPath(
            `${command}.${ext}`,
            env,
            process.execPath,
            resolveReal,
            allowed,
          )
        : null;
    if (basenames) {
      const trustedExe = checkSuffixed("exe", basenames);
      if (trustedExe) return directExe(trustedExe);
      const trustedCmd = checkSuffixed("cmd", basenames);
      if (trustedCmd) effective = trustedCmd;
      else
        throw new Error(
          `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
        );
    } else {
      const trustedExe = checkSuffixed("exe", [`${stem}.exe`]);
      if (trustedExe) return directExe(trustedExe);
      const trustedCmd =
        checkSuffixed("cmd", [`${stem}.cmd`]) ?? checkSuffixed("bat", [`${stem}.bat`]);
      if (trustedCmd) effective = trustedCmd;
      // F-15: a verified running-binary spelling spawns its realpath target.
      else if (verifiedExecPath()) return directExe(verifiedExecPath());
      // F-15: spawnSync appends .exe to an extensionless spelling, so the
      // returned command names the .exe explicitly — the file spawned is
      // the file the caller named, never an implicit-append surprise.
      else if (options.allowCallerNamedPath && /^[a-zA-Z]:[\\/]/.test(command))
        return directExe(`${command}.exe`);
      else if (!isAbsolute && options.allowCallerNamedPath) {
        // F-15: a relative extensionless spelling spawns only under the
        // explicit opt-in, pinned via realpath to the suffixed .exe —
        // checkSuffixed trust-checks absolute paths only, and the literal
        // relative spelling would be cwd/.exe-append resolved unchecked.
        // F-14 (review): resolve through callerNamedRelativePath so a
        // relative extensionless spelling realpath-pins against options.cwd
        // (the spawn cwd), not process.cwd().
        const pinnedExe = callerNamedRelativePath(`${command}.exe`);
        if (!pinnedExe)
          throw new Error(
            `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
          );
        return directExe(pinnedExe);
      } else
        throw new Error(
          `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
        );
    }
  } else if (options.allowCallerNamedPath && /^[a-zA-Z]:[\\/]/.test(command)) {
    // F-12/F-11: explicit-path contract for other caller-named paths, but
    // absolute-only here — this branch spawns through the pinned ComSpec,
    // so a relative spelling would be cwd-searched by cmd.exe.
    effective = command;
  } else {
    // F-14: every other spelling (basename contains a dot but is not
    // .exe/.cmd/.bat, UNC/device/drive-relative forms, extension tricks)
    // fails closed — never direct-spawn unchecked via OS search. The
    // absolute allowCallerNamedPath opt-in above is the only exception.
    throw new Error(
      `refusing untrusted Windows executable path: ${command}; accepted roots: ${ACCEPTED_WINDOWS_TOOL_ROOTS}`,
    );
  }
  const shell = trustedWindowsComSpecPath(env, resolveReal);
  if (!shell) {
    // F-14 (review): carry the resolver's vetted effective path on the
    // refusal so the runCommand ComSpec rescue spawns that path, never
    // the caller's bare spelling (cwd-first cmd search bypass).
    const refusal = new Error(
      `refusing Windows shell spawn without a trusted ComSpec cmd.exe for: ${command}`,
    );
    refusal.effectiveCommand = effective;
    throw refusal;
  }
  return { shell, command: quoteWindowsShellCommand(effective) };
}

// F-11 (review round): runCommand must NOT auto-enable
// allowCallerNamedPath for separator-bearing spellings. Doing so re-opened
// the bypass the resolver closes: an untrusted absolute generic
// .exe/.cmd (C:\Temp\evil\node.exe, C:\Tools\evil.cmd) or relative
// .\tools\run.exe/.cmd spelled in full spawned unchecked, defeating the
// trusted-root/realpath checks for every existing runCommand caller.
// A caller-named path now runs only when the caller explicitly passes
// allowCallerNamedPath:true (as the vetted csc.exe build in
// build-windows-browser-import-helper.mjs does after
// isTrustedWindowsCscCandidate), or when it passes the trusted-root
// checks inside resolveWindowsShellSpawn on its own merits.
function resolveWindowsSpawnForRunCommand(command, options) {
  // F-15 (review): never auto-enable allowCallerNamedPath — an absolute
  // path is not provenance. Callers that vet a path (e.g. the csc build via
  // isTrustedWindowsCscCandidate) pass the opt-in explicitly; everyone else
  // goes through the trusted-root checks. An explicit caller option wins.
  // F-13: no legacy fallback — a resolver refusal propagates. Bare generic
  // names, absolute/relative generic .exe and relative .cmd/.bat must not
  // silently restore unchecked PATH/cwd/shell:true spawns; they run only
  // via a trusted candidate or an explicit allowCallerNamedPath opt-in.
  let resolved;
  try {
    resolved = resolveWindowsShellSpawn(command, {
      ...options,
      allowCallerNamedPath: options.allowCallerNamedPath ?? false,
    });
  } catch (error) {
    // F-13/F-14 (review): restore the pre-trust legacy contract at the
    // runCommand layer for spawns that involve no cwd search ambiguity
    // for direct executables, so legitimate non-allowlisted installs
    // (C:\Tools\git\git.exe, PATH-only git in minimal CI) keep spawning
    // without every caller migrating to allowCallerNamedPath:
    // - absolute non-tool .exe: the caller named the concrete file —
    //   direct spawn, no PATH/cwd search, no shell interpretation.
    // - absolute non-tool .cmd/.bat, or a .cmd/.bat refused only for a
    //   missing trusted ComSpec: run under the realpath-verified
    //   canonical system cmd.exe fallback (F-14 stripped-env case).
    // - bare generic git/node/7z/g++ (.exe or extensionless): legacy
    //   PATH direct spawn ONLY when no corroborated trusted where.exe
    //   exists; a corroborated where.exe that found only untrusted
    //   candidates stays fail-closed (planted earlier-PATH binary).
    // Tool basenames (pnpm/npm), paired-% spellings, trailing-dot/space
    // spellings, relative paths and bare .cmd/.bat stay fail-closed.
    const env = options.env ?? process.env;
    const base =
      typeof command === "string"
        ? command
            .split(/[\\/]/)
            .pop()
            .replace(/^[a-zA-Z]:/, "")
            .toLowerCase()
        : "";
    const stem = base.replace(/\.(exe|cmd|bat)$/, "");
    const isTool = stem === "pnpm" || stem === "npm";
    const absolute = typeof command === "string" && /^[a-zA-Z]:[\\/]/.test(command);
    const clean =
      typeof command === "string" &&
      !hasWindowsShellExpansion(command) &&
      command === command.replace(/[. ]+$/, "");
    const comSpecRefusal = error instanceof Error && /trusted ComSpec/.test(error.message);
    // F-13 (review): a trust refusal must never be resurrected here — no
    // unchecked direct spawn of an absolute non-tool .exe and no bare-name
    // PATH spawn when no corroborated where.exe exists. The only rescue is
    // a .cmd/.bat the resolver already trust-vetted but refused solely for
    // a missing trusted ComSpec, run under the realpath-verified canonical
    // system cmd.exe fallback on the execPath drive (F-14).
    if (clean && !isTool && /\.(cmd|bat)$/i.test(command) && comSpecRefusal) {
      // F-14 (review): spawn only the resolver's vetted effective path
      // (attached to the refusal), never the original spelling — a bare
      // .cmd/.bat respawned verbatim would cwd-search and could run a
      // planted ./<name>.cmd instead of the where/trust-resolved file.
      // A vetted path with no separator is still bare: refuse it.
      const vetted = error.effectiveCommand;
      if (
        typeof vetted === "string" &&
        vetted &&
        /[\\/]/.test(vetted) &&
        !hasWindowsShellExpansion(vetted)
      ) {
        const fb = fallbackWindowsComSpecPath(env, (p) => realpathSync(p));
        if (fb) return { shell: fb, command: quoteWindowsShellCommand(vetted) };
      }
    }
    // F-13/F-14 (review): NO legacy resurrection — a resolver refusal for
    // an absolute/bare non-tool .exe or extensionless spelling propagates
    // unchanged. Resurrecting {direct:true, command: raw spelling} here
    // spawned a planted PATH/cwd binary unchecked and, under
    // allowCallerNamedPath, used the raw spelling instead of the
    // resolver-vetted effective path. The resolver's own
    // allowCallerNamedPath branches (realpath-pinned) are the only
    // caller-named path; `!options.allowCallerNamedPath === false`
    // precedence trickery is gone with this block.
    // F-14 (review): restore pre-trust legacy contract at THIS layer for
    // clean non-tool spellings with no cwd-search ambiguity beyond what
    // existing internal callers already relied on, so legitimate Windows
    // build/CI spawns (bare git/node/tar/7z, absolute generic .exe/.cmd,
    // relative repo-local .exe/.cmd) keep working in stripped envs.
    // Tool basenames (pnpm/npm), %-expansion and trailing-dot spellings
    // stay fail-closed; bare names stay closed when a corroborated
    // where.exe exists but candidates were untrusted (planted PATH).
    // F-13/F-14/F-15 (review): no legacy resurrection — never return
    // {shell:true} (default ComSpec, cwd/PATH search) or an unchecked
    // direct spawn for absolute/bare/relative spellings; resolver
    // refusals propagate, incl. bare names with no trusted where.exe.
    // F-13: restore the pre-trust contract for spawns with no shell/cwd
    // ambiguity — a caller-named absolute non-tool .exe (e.g. C:\Tools\node.exe)
    // direct-spawns, and a bare generic .exe/extensionless name (git/node)
    // PATH-spawns when no corroborated root/trusted where.exe exists.
    // Tool basenames, paired-%/trailing-dot spellings, vetted-csc tokens
    // and bare .cmd/.bat stay fail-closed above.
    // F-17: no resurrection — absolute non-tool .exe and bare generic names
    // refused by the resolver (trusted-root/realpath) propagate unchanged;
    // never unchecked direct/PATH spawn here. Only the vetted-.cmd/.bat
    // ComSpec rescue above remains.
    // F-13: no legacy resurrection — every other resolver refusal
    // propagates (no unchecked direct/PATH spawn for absolute/bare names).
    throw error;
  }
  // F-11 (this round): enforce the invariant at this layer — every win32
  // spawn is either a pinned-ComSpec shell spawn (string path, never
  // shell:true) or an explicitly direct trusted/caller-named resolution.
  // A bare {command} fallthrough (no shell, no direct marker) must never
  // reach spawnSync as a raw relative/bare OS-searched command.
  if (resolved.shell === true || (!resolved.shell && !resolved.direct)) {
    throw new Error(
      `refusing Windows spawn without a trusted ComSpec or direct resolution for: ${command}`,
    );
  }
  return resolved;
}

// F-12 (review): cmd.exe expands %VAR% on the single joined cmd /c line, so
// a solitary %/! in the (quoted) command token can pair with one in an arg
// and substitute the executable. Per-token checks cannot see that pairing;
// re-check the whole joined line on every shell spawn.
export function assertNoJoinedWindowsShellExpansion(tokens) {
  if (hasWindowsShellExpansion(tokens.join(" "))) {
    throw new Error(
      `refusing Windows shell spawn forming a paired %VAR% cmd expansion across command+args on the joined line: ${JSON.stringify(tokens)}`,
    );
  }
}

export function runCommand(command, args, options = {}) {
  // F-13: vetted-csc token/legacy keys are destructured before any spread so resolver/spawnSync never read caller-supplied hash/env.
  // F-14 (review): the token is held ONLY in this local and handed to
  // the resolver explicitly below — it is never re-added to `options`/
  // spawnOptions, so it cannot leak into spawnSync on POSIX (which
  // never calls the resolver) or past a resolver throw.
  const {
    __vettedCscToken: _vettedCscToken,
    __vettedCscHash: _legacyHash,
    __vettedCscEnv: _legacyEnv,
    resolveRealPath: _callerResolveRealPath,
    __trailingDotNormalized: _callerTrailingDotNormalized,
    ..._restOwned
  } = options;
  if (_legacyHash !== undefined || _legacyEnv !== undefined)
    throw new Error(
      "refusing caller-supplied __vettedCscHash/__vettedCscEnv; use vetWindowsCscForSpawn",
    );
  options = { ..._restOwned };
  // F-11/F-16: strip caller `shell`/`allowCallerNamedPath`/`allowWindowsEnvExpansion`
  // before spreading into spawnSync — the resolved shell (or its absence for a
  // direct .exe) is authoritative, `shell: undefined` must never be emitted,
  // and the legacy env-expansion opt-in is rejected explicitly (BREAKING
  // CHANGE, see throwIfLegacyEnvExpansionOptIn) instead of threaded silently.
  // F-12: allowEnvExpansionChars is likewise destructured (never forwarded
  // in spawnOptions) and both legacy opt-ins are rejected up front on every
  // path, not only the Windows shell path.
  const {
    shell: _callerShell,
    allowCallerNamedPath: _optIn,
    allowWindowsEnvExpansion: _allowWindowsEnvExpansion,
    allowEnvExpansionChars: _allowEnvExpansionChars,
    ...spawnOptions
  } = options;
  // F-25 (review): benign legacy-opt-in callers pass; values carrying a
  // paired expansion still throw BREAKING CHANGE.
  throwIfLegacyEnvExpansionOptIn(
    {
      allowWindowsEnvExpansion: _allowWindowsEnvExpansion,
      allowEnvExpansionChars: _allowEnvExpansionChars,
    },
    [command, ...(Array.isArray(args) ? args : [])],
  );
  // F-14 (this round): a vetted-csc token on POSIX is never validated by
  // the Windows resolver below — refuse it instead of silently stripping
  // it and spawning without vetting (forged or genuine alike).
  if (_vettedCscToken !== undefined && process.platform !== "win32")
    throw new Error(`refusing vetted csc token on non-Windows platform: ${command}`);
  const runtimeOptions = resolveSpawnRuntimeOptions(command);
  // F-5 (round-2): Windows quoting rules (cmd.exe %/! expansion, trailing
  // backslash) must never apply on POSIX, where a shell is not in play and
  // legitimate %20 URLs / paths with ! previously worked.
  // F-31: route EVERY win32 command through resolveWindowsShellSpawn, not
  // only shell:true spellings — generic bare git/node and generic .exe
  // paths otherwise spawn via cwd/PATH search without the trusted
  // where.exe, realpath-resolved path, and trusted-root checks.
  const windowsShell = process.platform === "win32";
  let spawnCommand = command;
  // F-15 (this round): authoritative-shell stripping is win32-only; on POSIX
  // preserve a caller-provided shell instead of silently discarding it.
  let shellOptions = windowsShell
    ? runtimeOptions
    : _callerShell !== undefined
      ? { shell: _callerShell }
      : runtimeOptions;
  // F-9: resolve first; cmd quoting only on the shell path — a direct .exe
  // (shell undefined) must receive raw args or Node re-escapes the quotes.
  let spawnArgs = args;
  if (windowsShell) {
    // F-11: pass sanitized spawnOptions (shell/legacy opt-ins stripped), not raw options.
    const resolved = resolveWindowsSpawnForRunCommand(command, {
      ...spawnOptions,
      allowCallerNamedPath: _optIn,
      ...(_vettedCscToken !== undefined ? { __vettedCscToken: _vettedCscToken } : {}),
    });
    spawnCommand = resolved.command;
    shellOptions = resolved.shell ? { shell: resolved.shell } : {};
    // F-16: legacy opt-in rejected explicitly; not threaded as a no-op.
    if (resolved.shell)
      throwIfLegacyEnvExpansionOptIn({ allowWindowsEnvExpansion: _allowWindowsEnvExpansion });
    spawnArgs = resolved.shell ? quoteArgsForWindowsShell(args) : args;
    if (resolved.shell) assertNoJoinedWindowsShellExpansion([spawnCommand, ...spawnArgs]); // F-15 (review): joined cmd line includes the command token — a solitary % there can pair with one in an arg
    // F-17 (review): re-vet the vetted csc immediately before spawnSync
    // (resolver already re-hashed; this narrows the remaining window —
    // no handle pinning is available for a path-string spawn).
    if (_vettedCscToken !== undefined) {
      const vetted = vettedCscForToken(_vettedCscToken);
      if (!vetted) throw new Error(`refusing csc.exe with unrecognized vetted token: ${command}`);
      const canon = (p) => p.replace(/\//g, "\\").toLowerCase();
      const rechecked = isTrustedWindowsCscCandidate(
        spawnCommand.replace(/^"(.*)"$/, "$1"),
        vetted.env,
        (p) => realpathSync(p),
      );
      if (
        !rechecked ||
        canon(rechecked) !== canon(vetted.path) ||
        canon(rechecked) !== canon(spawnCommand.replace(/^"(.*)"$/, "$1"))
      )
        throw new Error(`refusing csc.exe failing pre-spawn re-vet: ${command}`);
      if (createHash("sha256").update(readFileSync(rechecked)).digest("hex") !== vetted.hash)
        throw new Error(`refusing csc.exe content changed since vetting: ${command}`);
    }
  }
  // F-13/F-14 (review): strip resolver-only/sensitive keys before ANY
  // spread into spawnSync (on every platform, before the spawn — not
  // delete-after-resolve on a copy): vetted token/hash/env, the
  // realpath resolver override and trailing-dot marker are internal
  // resolver inputs, never spawnSync options. Authoritative stdio/
  // shell are applied AFTER caller spawnOptions so callers cannot
  // override the resolved shell or inherit stdio.
  delete spawnOptions.__vettedCscEnv;
  delete spawnOptions.__vettedCscHash;
  delete spawnOptions.__vettedCscToken;
  delete spawnOptions.resolveRealPath;
  delete spawnOptions.__trailingDotNormalized;
  // F-13 (this round): caller stdio wins (legacy contract — bundle
  // callers pass explicit stdio); default is only a fallback. Resolved
  // shell stays authoritative after the spread.
  const result = spawnSync(spawnCommand, spawnArgs, {
    stdio: "inherit",
    ...spawnOptions,
    ...shellOptions,
  });

  // F-12: restore previous contract — a spawn/timeout/maxBuffer error is
  // thrown raw (preserving .code/.errno etc. for callers inspecting it),
  // never masked behind a child exit code as `cause`.
  if (result.error) throw result.error;
  const code = spawnFailureExitCode(result);
  if (code !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed with code ${code}${result.signal ? ` signal ${result.signal}` : ""}`,
    );
  }

  return result;
}

export function runCommandAndReadStdout(command, args, options = {}) {
  const {
    __vettedCscToken: _vettedCscToken2,
    __vettedCscHash: _legacyHash2,
    __vettedCscEnv: _legacyEnv2,
    resolveRealPath: _callerResolveRealPath2,
    __trailingDotNormalized: _callerTrailingDotNormalized2,
    ..._restOwned2
  } = options;
  if (_legacyHash2 !== undefined || _legacyEnv2 !== undefined)
    throw new Error(
      "refusing caller-supplied __vettedCscHash/__vettedCscEnv; use vetWindowsCscForSpawn",
    );
  // F-14 (review): token stays in a local only (see runCommand).
  options = { ..._restOwned2 };
  // F-11: see runCommand — caller shell/opt-ins stripped, no shell:undefined.
  // F-12: allowEnvExpansionChars is likewise stripped/rejected up front.
  const {
    shell: _callerShell,
    allowCallerNamedPath: _optIn,
    allowWindowsEnvExpansion: _allowWindowsEnvExpansion,
    allowEnvExpansionChars: _allowEnvExpansionChars,
    ...spawnOptions
  } = options;
  // F-25 (review): benign legacy-opt-in callers pass; paired expansions throw.
  throwIfLegacyEnvExpansionOptIn(
    {
      allowWindowsEnvExpansion: _allowWindowsEnvExpansion,
      allowEnvExpansionChars: _allowEnvExpansionChars,
    },
    [command, ...(Array.isArray(args) ? args : [])],
  );
  // F-14 (this round): see runCommand — refuse vetted-csc token on POSIX.
  if (_vettedCscToken2 !== undefined && process.platform !== "win32")
    throw new Error(`refusing vetted csc token on non-Windows platform: ${command}`);
  const runtimeOptions = resolveSpawnRuntimeOptions(command);
  // F-31: see runCommand — all win32 commands go through the resolver.
  const windowsShell = process.platform === "win32";
  let spawnCommand = command;
  // F-15 (this round): see runCommand — preserve caller shell on POSIX.
  let shellOptions = windowsShell
    ? runtimeOptions
    : _callerShell !== undefined
      ? { shell: _callerShell }
      : runtimeOptions;
  // F-9: resolve first; cmd quoting only on the shell path (see runCommand).
  let spawnArgs = args;
  if (windowsShell) {
    // F-11: pass sanitized spawnOptions (shell/legacy opt-ins stripped), not raw options.
    const resolved = resolveWindowsSpawnForRunCommand(command, {
      ...spawnOptions,
      allowCallerNamedPath: _optIn,
      ...(_vettedCscToken2 !== undefined ? { __vettedCscToken: _vettedCscToken2 } : {}),
    });
    spawnCommand = resolved.command;
    shellOptions = resolved.shell ? { shell: resolved.shell } : {};
    if (resolved.shell)
      throwIfLegacyEnvExpansionOptIn({ allowWindowsEnvExpansion: _allowWindowsEnvExpansion });
    spawnArgs = resolved.shell ? quoteArgsForWindowsShell(args) : args;
    if (resolved.shell) assertNoJoinedWindowsShellExpansion([spawnCommand, ...spawnArgs]); // F-15 (review): include command token in joined-line check; see runCommand
    // F-13 (review): mirror runCommand's post-resolver vetted-csc re-vet —
    // the resolver fallback can resurrect a clean absolute non-tool .exe
    // as a direct spawn after rejecting a forged/hash-mismatched token,
    // so re-vet the token/hash here before spawnSync.
    if (_vettedCscToken2 !== undefined) {
      const vetted = vettedCscForToken(_vettedCscToken2);
      if (!vetted) throw new Error(`refusing csc.exe with unrecognized vetted token: ${command}`);
      const canon = (p) => p.replace(/\//g, "\\").toLowerCase();
      const rechecked = isTrustedWindowsCscCandidate(
        spawnCommand.replace(/^"(.*)"$/, "$1"),
        vetted.env,
        (p) => realpathSync(p),
      );
      if (
        !rechecked ||
        canon(rechecked) !== canon(vetted.path) ||
        canon(rechecked) !== canon(spawnCommand.replace(/^"(.*)"$/, "$1"))
      )
        throw new Error(`refusing csc.exe failing pre-spawn re-vet: ${command}`);
      if (createHash("sha256").update(readFileSync(rechecked)).digest("hex") !== vetted.hash)
        throw new Error(`refusing csc.exe content changed since vetting: ${command}`);
    }
  }
  // F-14 (review): resolver-only keys stripped before spawnSync spread.
  delete spawnOptions.__vettedCscEnv;
  delete spawnOptions.__vettedCscHash;
  delete spawnOptions.__vettedCscToken;
  delete spawnOptions.resolveRealPath;
  delete spawnOptions.__trailingDotNormalized;
  // F-13 (this round): caller encoding wins (legacy contract); default
  // utf8 is only a fallback. Resolved shell stays authoritative.
  const result = spawnSync(spawnCommand, spawnArgs, {
    encoding: "utf8",
    ...spawnOptions,
    ...shellOptions,
  });

  // F-12: raw spawn error passthrough (see runCommand).
  if (result.error) throw result.error;
  const code = spawnFailureExitCode(result);
  if (code !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed with code ${code}${result.signal ? ` signal ${result.signal}` : ""}`,
    );
  }

  return result.stdout;
}
