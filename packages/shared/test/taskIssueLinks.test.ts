import { describe, expect, it } from "vitest";
import { normalizeLinkedIssues, parseLinkedIssueInput } from "../src/board/taskIssueLinks.js";
import { kanbanosTaskMetaSchema } from "../src/validation.js";

describe("parseLinkedIssueInput", () => {
  it("accepts a Linear identifier or issue URL and normalizes the identifier", () => {
    expect(parseLinkedIssueInput("linear", "spe-52307")).toEqual({
      source: "linear",
      id: "SPE-52307",
      identifier: "SPE-52307",
    });
    expect(
      parseLinkedIssueInput("linear", "https://linear.app/acme/issue/SPE-52307/fix-the-gate?x=1"),
    ).toEqual({
      source: "linear",
      id: "SPE-52307",
      identifier: "SPE-52307",
      url: "https://linear.app/acme/issue/SPE-52307/fix-the-gate",
    });
  });

  it("rejects non-Linear URLs and malformed identifiers", () => {
    expect(parseLinkedIssueInput("linear", "https://example.com/acme/issue/SPE-1")).toBeNull();
    expect(parseLinkedIssueInput("linear", "SPE")).toBeNull();
    expect(parseLinkedIssueInput("linear", "  ")).toBeNull();
  });

  it("accepts a Notion page URL, 32-hex id or UUID and returns a dashed lowercase id", () => {
    const dashed = "12345678-1234-1234-1234-1234567890ab";
    expect(
      parseLinkedIssueInput(
        "notion",
        "https://www.notion.so/acme/Page-Title-123456781234123412341234567890ab",
      ),
    ).toEqual({
      source: "notion",
      id: dashed,
      url: "https://www.notion.so/acme/Page-Title-123456781234123412341234567890ab",
    });
    expect(parseLinkedIssueInput("notion", "123456781234123412341234567890AB")).toEqual({
      source: "notion",
      id: dashed,
    });
    expect(parseLinkedIssueInput("notion", dashed.toUpperCase())).toEqual({
      source: "notion",
      id: dashed,
    });
  });

  it("rejects a non-Notion URL", () => {
    expect(
      parseLinkedIssueInput("notion", "https://example.com/123456781234123412341234567890ab"),
    ).toBeNull();
  });
});

describe("normalizeLinkedIssues", () => {
  it("dedupes on source+id keeping first order", () => {
    expect(
      normalizeLinkedIssues([
        { source: "linear", id: "SPE-1", identifier: "SPE-1" },
        { source: "notion", id: "a" },
        { source: "linear", id: "SPE-1", identifier: "SPE-1" },
      ]),
    ).toEqual([
      { source: "linear", id: "SPE-1", identifier: "SPE-1" },
      { source: "notion", id: "a" },
    ]);
  });
});

describe("kanbanosTaskMetaSchema linkedIssues", () => {
  const base = {
    taskId: "t1",
    traceId: "kanbanos-t1",
    title: "t",
    workspacePath: "/repo",
    createdAt: 1,
    updatedAt: 2,
    mode: "default",
  };

  it("keeps linkedIssues round-trip and rejects unknown sources", () => {
    const parsed = kanbanosTaskMetaSchema.parse({
      ...base,
      linkedIssues: [{ source: "linear", id: "SPE-1", identifier: "SPE-1" }],
    });
    expect(parsed.linkedIssues).toEqual([{ source: "linear", id: "SPE-1", identifier: "SPE-1" }]);
    expect(
      kanbanosTaskMetaSchema.safeParse({ ...base, linkedIssues: [{ source: "jira", id: "X-1" }] })
        .success,
    ).toBe(false);
  });
});
