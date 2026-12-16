import { describe, expect, it } from "vitest";
import { resolveDefaultEmbeddedSearchBackend } from "../src/app/embedded-search-backend.js";

describe("resolveDefaultEmbeddedSearchBackend", () => {
  it("uses bundled bfs, ugrep, and ripgrep paths by default", () => {
    expect(
      resolveDefaultEmbeddedSearchBackend({
        env: {
          KANBANOS_BFS_BINARY: "/opt/kanbanos/tools/bfs/bfs",
          KANBANOS_RG_BINARY: "/opt/kanbanos/tools/ripgrep/rg",
          KANBANOS_UGREP_BINARY: "/opt/kanbanos/tools/ugrep/ugrep",
        },
      }),
    ).toEqual({
      kind: "native-binaries",
      findCommand: "/opt/kanbanos/tools/bfs/bfs",
      grepCommand: "/opt/kanbanos/tools/ugrep/ugrep",
      rgCommand: "/opt/kanbanos/tools/ripgrep/rg",
    });
  });

  it("falls back to bfs, ugrep, and rg command names when bundled paths are unavailable", () => {
    expect(resolveDefaultEmbeddedSearchBackend({ env: {} })).toEqual({
      kind: "native-binaries",
      findCommand: "bfs",
      grepCommand: "ugrep",
      rgCommand: "rg",
    });
  });

  it("preserves the explicit internal CLI compatibility override", () => {
    expect(
      resolveDefaultEmbeddedSearchBackend({
        env: { KANBANOS_EMBEDDED_SEARCH_COMMAND: "/tmp/kanbanos-test" },
      }),
    ).toEqual({
      kind: "internal-cli",
      command: "/tmp/kanbanos-test",
      args: ["__internal-search"],
    });
  });
});
