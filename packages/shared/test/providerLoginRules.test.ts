import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyProviderLoginRule,
  collectLoginRuleHooks,
  providerLoginRulesFileSchema,
} from "../src/providerLoginRules.js";

const rulesFile = providerLoginRulesFileSchema.parse(
  JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../../config/provider/omp-provider-login.generated.json", import.meta.url),
      ),
      "utf8",
    ),
  ),
);
const byId = new Map(rulesFile.providers.map((entry) => [entry.id, entry] as const));

describe("provider login rules (generated)", () => {
  it("covers every login-required provider in the coverage ledger exactly once", () => {
    const coverage = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL("../../../config/provider/omp-provider-coverage.generated.json", import.meta.url),
        ),
        "utf8",
      ),
    ) as { providers: { id: string; disposition: string }[] };
    const loginRequired = coverage.providers
      .filter((entry) => entry.disposition === "login-required")
      .map((entry) => entry.id);
    expect(rulesFile.providers.map((entry) => entry.id)).toEqual([...loginRequired].sort());
    expect(new Set(rulesFile.providers.map((entry) => entry.id)).size).toBe(
      rulesFile.providers.length,
    );
  });

  it("classifies declarative device/oauth rules, hook-dependent flows and keyless providers", () => {
    const classify = (id: string) => {
      const entry = byId.get(id);
      if (entry === undefined) throw new Error(`missing generated login rule for ${id}`);
      return classifyProviderLoginRule(entry);
    };
    expect(classify("gitlab-duo-agent")).toEqual({ flow: "declarative", hooks: [] });
    expect(classify("muse-code")).toEqual({ flow: "hook", hooks: ["muse-code-key"] });
    expect(classify("xai-oauth")).toEqual({ flow: "hook", hooks: ["xai-token-endpoint"] });
    expect(classify("gitlab-duo")).toEqual({ flow: "hook", hooks: ["gitlab-duo-clear-cache"] });
    expect(classify("github-copilot")).toEqual({ flow: "hook", hooks: ["github-copilot"] });
    expect(classify("amazon-bedrock")).toEqual({ flow: "hook", hooks: ["aws-bedrock"] });
    expect(classify("local")).toEqual({ flow: "keyless", hooks: [] });
    expect(classify("web")).toEqual({ flow: "keyless", hooks: [] });
    expect(classify("bedrock-mantle")).toEqual({ flow: "keyless", hooks: [] });
  });

  it("collectLoginRuleHooks ignores empty strings and non-object endpoint blocks", () => {
    expect(collectLoginRuleHooks(null)).toEqual([]);
    expect(collectLoginRuleHooks({ hook: "  ", token: "not-an-object" })).toEqual([]);
    expect(
      collectLoginRuleHooks({
        hook: "custom",
        afterExchange: "after",
        token: { url: { hook: "token-url" } },
        device: { hook: "device" },
      }),
    ).toEqual(["after", "custom", "device", "token-url"]);
  });
});
