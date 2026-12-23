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
  document.body.textContent = "";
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

  it("F-1: IME-composing Enter is prevented, saves nothing, and does not submit a move", async () => {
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
              columnStateOverrides={{}}
              onSaveColumnStateOverrides={onSave}
            />
          </ServiceProvider>
        </KanbanOSIntlProvider>,
      );
    });
    const doneInput = container.querySelector<HTMLInputElement>(
      '[data-testid="board-linear-mapping-done"]',
    );
    expect(doneInput).toBeTruthy();
    await act(async () => setInputValue(doneInput!, "Shipped"));
    for (const composing of [true, false]) {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...(composing ? {} : { keyCode: 229 }),
      });
      Object.defineProperty(event, "isComposing", { value: composing });
      await act(async () => {
        doneInput!.dispatchEvent(event);
      });
      // 组词 Enter 必须被拦截：不落盘映射、不冒泡成表单提交触发移动（F-1）。
      expect(event.defaultPrevented).toBe(true);
      expect(onSave).not.toHaveBeenCalled();
      expect(mutations).toEqual([]);
      expect(onMoved).not.toHaveBeenCalled();
    }
    // F-8: a non-Enter IME-process keydown (keyCode 229 while composing) must
    // pass through untouched so composition input is not blocked.
    const processEvent = new KeyboardEvent("keydown", {
      key: "Process",
      bubbles: true,
      cancelable: true,
      keyCode: 229,
    });
    Object.defineProperty(processEvent, "isComposing", { value: true });
    await act(async () => {
      doneInput!.dispatchEvent(processEvent);
    });
    expect(processEvent.defaultPrevented).toBe(false);
    expect(onSave).not.toHaveBeenCalled();
    expect(mutations).toEqual([]);
    expect(onMoved).not.toHaveBeenCalled();
  });

  it("F-7: persisted mapping is not trusted on mount and unedited seed is discarded on unrelated save", async () => {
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
    // F-7: persisted seed shows in the draft only; mount does not trust it, so
    // the displayed/executed target is the column default until an explicit
    // in-session edit+save. A polluted {done:'Duplicate'} would behave likewise.
    expect(container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')?.value).toBe("Shipped");
    expect(container.querySelector('[data-testid="board-linear-move-target"]')?.textContent).toContain("Done");
    const moveButton = container.querySelector<HTMLButtonElement>('[data-testid="board-linear-move"] button[type="submit"]');
    await act(async () => moveButton?.click());
    expect(mutations).toEqual(["s-done"]);

    // Editing+saving an unrelated column discards the unedited persisted seed
    // (reset surface, F-8): only the edited column is persisted/trusted.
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
