import { describe, expect, it } from "vitest";

import { cosmoSlashCommands, createCosmoConnectorAdapter } from "../src/cosmo-adapter.js";
import { adapterFor, fakeDeps, manifest, SHA, type FakeFs } from "./helpers.js";

const ctx = { repoRoot: "/repo", signal: new AbortController().signal };

describe("cosmo adapter surface", () => {
  it("lists the 98 v1 exposed tools as code commands, approval-gated ones labelled", () => {
    const commands = cosmoSlashCommands();
    expect(commands).toHaveLength(98);
    expect(commands.find((c) => c.name === "dispatch")?.description).toContain("read-first");
    expect(commands.find((c) => c.name === "checkpoint")?.description).toContain("approval-gated");
    expect(commands.some((c) => c.name === "ast_edit")).toBe(false);
    expect(commands.some((c) => c.name === "omega_command")).toBe(false);
  });

  it("probes like the generic adapter (checkout + pin) while serving the roster surface", async () => {
    const fs: FakeFs = {
      files: new Map([
        ["/repo/connectors/cosmo/cosmo_host/lib/cosmo_host/tool_catalogue.ex", "defmodule X do end"],
      ]),
    };
    const deps = fakeDeps(fs, {
      "git rev-parse": { code: 0, stdout: SHA },
      "node --version": { code: 0, stdout: "v24.22.1\n" },
    });
    const adapter = createCosmoConnectorAdapter(
      manifest("cosmo", { checkoutMarker: "cosmo_host/lib/cosmo_host/tool_catalogue.ex" }),
      deps,
    );
    const status = await adapter.probe(ctx);
    expect(status.state).toBe("ready");
    const surface = await adapter.surface(ctx);
    expect(surface.slashCommands).toHaveLength(98);
    // The generic adapter for the same manifest serves no code commands (lock carries none).
    const generic = adapterFor("cosmo", deps, {
      checkoutMarker: "cosmo_host/lib/cosmo_host/tool_catalogue.ex",
    });
    expect((await generic.surface(ctx)).slashCommands).toHaveLength(0);
  });
});
