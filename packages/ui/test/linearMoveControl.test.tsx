// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KanbanOSTaskMeta } from "@kanbanos/shared";
import { KanbanOSIntlProvider } from "@/i18n/IntlProvider.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { LinearMoveControl } from "@/board/LinearMoveControl.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function task(taskId: string): KanbanOSTaskMeta {
  return {
    taskId,
    traceId: `kanbanos-${taskId}`,
    title: taskId,
    workspacePath: "/repo",
    workspaceIdentity: " ws-1 ",
    createdAt: 1,
    updatedAt: 2,
    mode: "default",
    linkedIssues: [{ source: "linear", id: "SPE-1", identifier: "SPE-1" }],
  } as KanbanOSTaskMeta;
}

const mutations: string[] = [];
vi.stubGlobal(
  "fetch",
  vi.fn(async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as { query?: string; variables?: { stateId?: string } };
    const isMutation = body.query?.includes("issueUpdate");
    if (isMutation) mutations.push(body.variables?.stateId ?? "");
    return {
      ok: true,
      json: async () =>
        isMutation
          ? { data: { issueUpdate: { success: true } } }
          : {
              data: {
                issue: {
                  id: "issue-1",
                  team: {
                    states: {
                      nodes: [
                        { id: "s-done", name: "Done" },
                        { id: "s-shipped", name: "Shipped" },
                      ],
                    },
                  },
                },
              },
            },
    };
  }),
);

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: value }));
}

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  mutations.length = 0;
  document.body.innerHTML = "";
});

describe("LinearMoveControl wiring (F-8)", () => {
  it("save-then-move uses the just-saved trusted map; Enter in mapping input saves without moving; task switch drops prior trust", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const onSave = vi.fn(() => true);
    const onMoved = vi.fn();
    const render = (t: KanbanOSTaskMeta) =>
      act(() => {
        root?.render(
          <KanbanOSIntlProvider initialLocale="en-US">
            <ServiceProvider
              services={
                { credentialService: { load: async () => "tok" } } as never
              }
            >
              {/* No key on purpose: scope reset must hold even when React reuses the instance. */}
              <LinearMoveControl
                task={t}
                onMoved={onMoved}
                columnStateOverrides={{}}
                onSaveColumnStateOverrides={onSave}
              />
            </ServiceProvider>
          </KanbanOSIntlProvider>,
        );
      });
    await render(task("t1"));
    const doneInput = container.querySelector<HTMLInputElement>(
      '[data-testid="board-linear-mapping-done"]',
    );
    expect(doneInput).toBeTruthy();
    await act(async () => setInputValue(doneInput!, "Shipped"));
    // Enter in the mapping input confirms/saves the mapping but must not submit a move.
    await act(async () => {
      doneInput!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ done: "Shipped" });
    expect(mutations).toEqual([]);
    expect(container.querySelector('[data-testid="board-linear-move-target"]')?.textContent).toContain("Shipped");
    const moveButton = container.querySelector<HTMLButtonElement>('[data-testid="board-linear-move"] button[type="submit"]');
    await act(async () => moveButton?.click());
    expect(mutations).toEqual(["s-shipped"]);
    expect(onMoved).toHaveBeenCalled();

    // Task switch in the same workspace, reusing the component instance (no key):
    // draft and trusted map from t1 must not leak into t2's first frame or move.
    mutations.length = 0;
    await render(task("t2"));
    const doneInput2 = container.querySelector<HTMLInputElement>(
      '[data-testid="board-linear-mapping-done"]',
    );
    expect(doneInput2?.value).toBe("");
    expect(container.querySelector('[data-testid="board-linear-move-target"]')?.textContent).toContain("Done");
    await act(async () => moveButton?.click());
    expect(mutations).toEqual(["s-done"]);
  });

  it("F-1: persisted mapping is display-only on mount (never trusted for a move); unrelated save discards unedited seeded entries", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const onSave = vi.fn(() => true);
    const onMoved = vi.fn();
    await act(() => {
      root?.render(
        <KanbanOSIntlProvider initialLocale="en-US">
          <ServiceProvider
            services={{ credentialService: { load: async () => "tok" } } as never}
          >
            <LinearMoveControl
              task={task("t1")}
              onMoved={onMoved}
              columnStateOverrides={{ done: "Shipped", running: "Shipping" }}
              onSaveColumnStateOverrides={onSave}
            />
          </ServiceProvider>
        </KanbanOSIntlProvider>,
      );
    });
    // Draft shows the persisted names for viewing, but they are not trusted:
    // the move target and the actual move use the column default, not the seed.
    expect(container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')?.value).toBe("Shipped");
    expect(container.querySelector('[data-testid="board-linear-move-target"]')?.textContent).toContain("Done");
    const moveButton = container.querySelector<HTMLButtonElement>('[data-testid="board-linear-move"] button[type="submit"]');
    await act(async () => moveButton?.click());
    expect(mutations).toEqual(["s-done"]);

    // Editing+saving an unrelated column discards the unedited 'done' seed
    // instead of re-confirming it into localStorage/trust.
    mutations.length = 0;
    const runningInput = container.querySelector<HTMLInputElement>(
      '[data-testid="board-linear-mapping-running"]',
    );
    expect(runningInput).toBeTruthy();
    await act(async () => setInputValue(runningInput!, "Shipping"));
    const saveButton = container.querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]');
    await act(async () => saveButton?.click());
    expect(onSave).toHaveBeenCalledWith({ running: "Shipping" });
    expect(container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')?.value).toBe("");
    await act(async () => moveButton?.click());
    expect(mutations).toEqual(["s-done"]);
  });
});
