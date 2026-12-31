import { describe, expect, it } from "vitest";

import {
  COSMO_APPROVAL_GATED_TOOLS,
  COSMO_DEFERRED_TOOLS,
  COSMO_DEGRADED_TOOLS,
  COSMO_NEVER_EXPOSED_TOOLS,
  COSMO_READ_FIRST_TOOLS,
  COSMO_SECOND_TRANCHE_TOOLS,
  COSMO_SERVED_TOOL_COUNT,
  COSMO_TOOL_DISPOSITIONS,
  classifyCosmoTool,
  cosmoExposedTools,
} from "../src/cosmo-roster.js";

describe("cosmo roster dispositions", () => {
  it("classifies the full 134-tool served roster exactly once", () => {
    const lists = [
      COSMO_READ_FIRST_TOOLS,
      COSMO_APPROVAL_GATED_TOOLS,
      COSMO_SECOND_TRANCHE_TOOLS,
      COSMO_DEGRADED_TOOLS,
      COSMO_DEFERRED_TOOLS,
    ];
    expect(COSMO_READ_FIRST_TOOLS).toHaveLength(58);
    expect(COSMO_APPROVAL_GATED_TOOLS).toHaveLength(40);
    expect(COSMO_SECOND_TRANCHE_TOOLS).toHaveLength(2);
    expect(COSMO_DEGRADED_TOOLS).toHaveLength(1);
    expect(COSMO_DEFERRED_TOOLS).toHaveLength(33);
    const all = lists.flat();
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(COSMO_SERVED_TOOL_COUNT);
    expect(COSMO_TOOL_DISPOSITIONS.size).toBe(COSMO_SERVED_TOOL_COUNT);
  });

  it("never exposes the ruled-out tools and keeps them off the roster", () => {
    for (const name of COSMO_NEVER_EXPOSED_TOOLS) {
      expect(classifyCosmoTool(name)).toBe("never-exposed");
      expect(COSMO_TOOL_DISPOSITIONS.has(name)).toBe(false);
      expect(cosmoExposedTools()).not.toContain(name);
    }
  });

  it("pins the census §5.3 anchor dispositions", () => {
    expect(classifyCosmoTool("dispatch")).toBe("read-first");
    expect(classifyCosmoTool("qua_gates_run")).toBe("read-first");
    expect(classifyCosmoTool("agentos_fs_read")).toBe("read-first");
    expect(classifyCosmoTool("checkpoint")).toBe("approval-gated");
    expect(classifyCosmoTool("mcp_call")).toBe("approval-gated");
    expect(classifyCosmoTool("actor_state_put")).toBe("approval-gated");
    expect(classifyCosmoTool("ast_edit")).toBe("second-tranche");
    expect(classifyCosmoTool("substrate_solana_anchor_construct")).toBe("second-tranche");
    expect(classifyCosmoTool("web_search")).toBe("degraded");
    expect(classifyCosmoTool("sys_events_query")).toBe("deferred");
    expect(classifyCosmoTool("tool_search")).toBe("unknown");
    expect(classifyCosmoTool("not_a_tool")).toBe("unknown");
  });

  it("exposes exactly the read-first plus approval-gated tools in v1", () => {
    expect(cosmoExposedTools()).toHaveLength(58 + 40);
    expect(cosmoExposedTools()).toContain("dispatch");
    expect(cosmoExposedTools()).not.toContain("ast_edit");
    expect(cosmoExposedTools()).not.toContain("web_search");
  });
});
