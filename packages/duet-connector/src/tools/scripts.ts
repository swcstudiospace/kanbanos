import { stat } from "node:fs/promises";
import { join } from "node:path";
import { PathRefusedError, resolveFileInRepo, resolveRepo } from "../paths.js";
import { redact } from "../redact.js";
import { validateInput, type ObjectSchema } from "../validate.js";
import {
  errorResult,
  textResult,
  type Module,
  type ToolContext,
  type ToolDef,
  type ToolResult,
} from "./types.js";

/**
 * Swarm and Core tools. Each runs one existing script with a fixed argument vector, in the repository
 * named by the caller. Exit 0 and 1 are results (1 reports findings); exit 2 and anything else is an error.
 */

const SCRIPT_TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT_BYTES = 256 * 1024;
const ERROR_EXCERPT_CHARS = 2_000;

const REPO_PROPERTY = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  description: "Absolute path of the repository. It must lie under a configured repository root.",
} as const;

interface ScriptSpec {
  readonly name: string;
  readonly module: Exclude<Module, "substrate">;
  readonly description: string;
  readonly readOnly: boolean;
  /** Path of the script relative to the module root (SWARM_ROOT or GSD_PSTACK_ROOT). */
  readonly script: string;
  readonly expectJson: boolean;
  readonly extraProperties?: Readonly<Record<string, Record<string, unknown>>>;
  readonly extraRequired?: readonly string[];
  /** Name of an input that holds a file the script reads; it must resolve inside the repository. */
  readonly fileArg?: string;
  /** The argument vector. A `fileArg` arrives here already resolved to its real path. */
  readonly args: (input: Record<string, unknown>, repo: string) => string[];
}

const SWARM_SPECS: readonly ScriptSpec[] = [
  {
    name: "swarm_status",
    module: "swarm",
    description:
      "Read the status of the swarm plan in a repository: task states, gates and escalations. Reads only.",
    readOnly: true,
    script: "scripts/orch_status.py",
    expectJson: true,
    args: (_input, repo) => ["--repo", repo, "--json"],
  },
  {
    name: "swarm_live",
    module: "swarm",
    description: "Read the live run table of the swarm in a repository. Reads only.",
    readOnly: true,
    script: "scripts/swarm_live.py",
    expectJson: true,
    args: (_input, repo) => ["--repo", repo, "--json"],
  },
  {
    name: "swarm_receipt_export",
    module: "swarm",
    description:
      "Export the desk verification receipt for a repository. Swarm verdicts in it stay advisory. Reads only.",
    readOnly: true,
    script: "scripts/receipt_export.py",
    expectJson: true,
    args: (_input, repo) => ["--repo", repo, "--json"],
  },
  {
    name: "swarm_plan",
    module: "swarm",
    description:
      "Write: plan a brief into a task graph under the repository's .swarm directory. It does not run any agent. Gate verdicts are not recorded.",
    readOnly: false,
    script: "scripts/orch_plan.py",
    expectJson: true,
    extraProperties: {
      brief: {
        type: "string",
        minLength: 1,
        maxLength: 20_000,
        description: "The brief, as plain text.",
      },
      pattern: {
        type: "string",
        enum: ["feature", "hotfix", "dependency", "cloud-native", "cluster", "web3", "parallel"],
        description: "Plan pattern.",
      },
      risk_class: {
        type: "string",
        enum: ["low", "medium", "high"],
        description: "Risk class of the plan.",
      },
    },
    extraRequired: ["brief", "pattern", "risk_class"],
    args: (input, repo) => [
      "--repo",
      repo,
      "--brief-text",
      String(input.brief),
      "--pattern",
      String(input.pattern),
      "--risk-class",
      String(input.risk_class),
      "--json",
    ],
  },
];

const CORE_ROOT_ARGS = (_input: Record<string, unknown>, repo: string): string[] => [
  "--root",
  repo,
];

/**
 * The core scripts print one JSON object on stdout, on findings too (exit 1). `verification_map_check` is
 * left out of version 1: its `--root` is a skills tree, not a repository.
 */
const CORE_SPECS: readonly ScriptSpec[] = [
  {
    name: "gsd_planning_health",
    module: "core",
    description: "Diagnose the .planning directory of a repository. Reads only.",
    readOnly: true,
    script: "omp-plugin/scripts/planning_health.py",
    expectJson: true,
    args: CORE_ROOT_ARGS,
  },
  {
    name: "gsd_planning_stats",
    module: "core",
    description: "Count the files in a repository's .planning tree. Reads only.",
    readOnly: true,
    script: "omp-plugin/scripts/planning_stats.py",
    expectJson: true,
    args: CORE_ROOT_ARGS,
  },
  {
    name: "gsd_progress_report",
    module: "core",
    description: "Report GSD milestone progress from STATE and ROADMAP. Reads only.",
    readOnly: true,
    script: "omp-plugin/scripts/progress_report.py",
    expectJson: true,
    args: CORE_ROOT_ARGS,
  },
  {
    name: "gsd_milestone_close_check",
    module: "core",
    description: "Check whether a GSD milestone is ready to close. Reads only.",
    readOnly: true,
    script: "omp-plugin/scripts/milestone_close_check.py",
    expectJson: true,
    args: CORE_ROOT_ARGS,
  },
  {
    name: "gsd_blast_radius_scan",
    module: "core",
    description:
      "Find everything that references the changed paths listed in a file inside a repository. Reads only.",
    readOnly: true,
    script: "omp-plugin/scripts/blast_radius_scan.py",
    expectJson: true,
    extraProperties: {
      changed_file: {
        type: "string",
        minLength: 1,
        maxLength: 4096,
        description:
          "Absolute path of a file inside the repository that lists changed paths, one per line.",
      },
    },
    extraRequired: ["changed_file"],
    fileArg: "changed_file",
    args: (input, repo) => ["--root", repo, "--changed", String(input.changed_file)],
  },
];

function schemaFor(spec: ScriptSpec): ObjectSchema {
  return {
    type: "object",
    properties: { repo: REPO_PROPERTY, ...spec.extraProperties },
    required: ["repo", ...(spec.extraRequired ?? [])],
    additionalProperties: false,
  };
}

function moduleRoot(spec: ScriptSpec, ctx: ToolContext): string | undefined {
  return spec.module === "swarm" ? ctx.config.swarmRoot : ctx.config.gsdRoot;
}

function unavailable(spec: ScriptSpec, ctx: ToolContext): string | undefined {
  const variable = spec.module === "swarm" ? "SWARM_ROOT" : "GSD_PSTACK_ROOT";
  if (moduleRoot(spec, ctx) === undefined) return `${variable} is not set`;
  if (ctx.config.repoRoots.length === 0) return "DUET_REPO_ROOTS is not set";
  return undefined;
}

/** The child inherits the environment without the server's own bearer tokens. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.SUBSTRATE_TOKEN;
  delete env.DUET_MCP_TOKEN;
  return env;
}

/** The parsed value when `text` is one JSON object, otherwise undefined. */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function excerpt(text: string, secrets: readonly (string | undefined)[]): string {
  const clean = redact(text, secrets).trim();
  return clean.length > ERROR_EXCERPT_CHARS ? `${clean.slice(0, ERROR_EXCERPT_CHARS)}…` : clean;
}

function makeScriptTool(spec: ScriptSpec): ToolDef {
  return {
    name: spec.name,
    module: spec.module,
    description: spec.description,
    inputSchema: schemaFor(spec),
    readOnly: spec.readOnly,
    unavailableReason: (ctx) => unavailable(spec, ctx),
    run: async (input, ctx): Promise<ToolResult> => {
      const problem = validateInput(schemaFor(spec), input);
      if (problem !== undefined) return errorResult(problem);
      const root = moduleRoot(spec, ctx);
      if (root === undefined) return errorResult(unavailable(spec, ctx) ?? "module unavailable");
      let repo: string;
      try {
        repo = await resolveRepo(input.repo, ctx.config.repoRoots);
      } catch (error) {
        if (error instanceof PathRefusedError) return errorResult(error.message);
        throw error;
      }
      let resolved = input;
      if (spec.fileArg !== undefined) {
        try {
          const file = await resolveFileInRepo(input[spec.fileArg], repo);
          resolved = { ...input, [spec.fileArg]: file };
        } catch (error) {
          if (error instanceof PathRefusedError) return errorResult(error.message);
          throw error;
        }
      }
      const scriptPath = join(root, spec.script);
      try {
        await stat(scriptPath);
      } catch {
        return errorResult(`script not found in the configured checkout: ${spec.script}`);
      }
      const secrets = [ctx.config.substrateToken, ctx.config.bearerToken];
      const result = await ctx.run({
        command: ctx.config.python,
        args: [scriptPath, ...spec.args(resolved, repo)],
        cwd: repo,
        timeoutMs: SCRIPT_TIMEOUT_MS,
        maxBytes: OUTPUT_LIMIT_BYTES,
        env: childEnv(),
      });
      if (result.timedOut) {
        return errorResult(`${spec.name} timed out after ${SCRIPT_TIMEOUT_MS / 1000} s`);
      }
      if (result.truncated) {
        return errorResult(
          `${spec.name} output exceeded ${OUTPUT_LIMIT_BYTES} bytes; narrow the request`,
        );
      }
      if (result.exitCode === null || result.exitCode > 1) {
        const detail = excerpt(result.stderr || result.stdout, secrets);
        return errorResult(
          `${spec.name} failed with exit code ${String(result.exitCode)}${detail ? `: ${detail}` : ""}`,
        );
      }
      const stdout = redact(result.stdout, secrets).trim();
      // Exit 1 is a findings report, which always goes to stdout. Exit 1 with no stdout is a crash that
      // Python reports as exit 1 (an uncaught exception or a failed import), so it is an error, not findings.
      if (result.exitCode === 1 && stdout === "") {
        const detail = excerpt(result.stderr, secrets);
        return errorResult(`${spec.name} exited 1 without a report${detail ? `: ${detail}` : ""}`);
      }
      const note = result.exitCode === 1 ? "(exit code 1: the script reported findings)\n" : "";
      if (spec.expectJson) {
        // A structured tool promises an object. An array, a number or unparseable text breaks that promise,
        // so it is an error here, not a plain text result the caller would have to parse again.
        const parsed = parseJsonObject(stdout);
        if (parsed === undefined) return errorResult(`${spec.name} did not print a JSON object`);
        return {
          content: [{ type: "text", text: `${note}${stdout}` }],
          structuredContent: parsed,
        };
      }
      return textResult(`${note}${stdout}`);
    },
  };
}

export const SCRIPT_TOOLS: readonly ToolDef[] = [...SWARM_SPECS, ...CORE_SPECS].map(makeScriptTool);
