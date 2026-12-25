// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { KanbanOSTaskMeta } from "@kanbanos/shared";
import { KanbanOSIntlProvider } from "@/i18n/IntlProvider.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { LinearMoveControl } from "@/board/LinearMoveControl.js";
import { BoardPage } from "@/board/BoardPage.js";
import { writeLinearColumnStateOverrides } from "@/board/linearColumnStatePreference.js";

const boardTasks = vi.hoisted(() => ({ tasks: [] as KanbanOSTaskMeta[] }));
vi.mock("@/board/useBoardTasks.js", () => ({
  useBoardTasks: () => boardTasks.tasks,
}));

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
    const body = JSON.parse(init?.body ?? "{}") as {
      query?: string;
      variables?: { stateId?: string };
    };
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
  if (input.value === value) {
    // A same-value set fires no React onChange (value tracker sees no
    // change), so an explicit edit gesture must be simulated: touch a
    // transient value first, then restore the target. Without this,
    // re-entering the seeded name never marks the column edited and
    // edit+Save cannot establish trust (F-6/F-3).
    setter?.call(input, `${value} `);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, data: `${value} ` }));
  }
  setter?.call(input, value);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: value }));
}

let root: ReturnType<typeof createRoot> | undefined;
afterAll(() => vi.unstubAllGlobals());
afterEach(async () => {
  // Unstub between tests (no leak/order dependence), then re-stub the
  // fetch this file needs; afterAll above unstubs for good.
  const stubbedFetch = globalThis.fetch;
  vi.unstubAllGlobals();
  vi.stubGlobal("fetch", stubbedFetch);
  if (root) await act(async () => root?.unmount());
  root = undefined;
  mutations.length = 0;
  document.body.textContent = "";
  // F-32: no localStorage pollution leaks between tests.
  try {
    window.localStorage?.clear();
  } catch {
    /* storage-less env */
  }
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
            <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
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
      doneInput!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(onSave).toHaveBeenCalledWith({ done: "Shipped" });
    expect(mutations).toEqual([]);
    expect(
      container.querySelector('[data-testid="board-linear-move-target"]')?.textContent,
    ).toContain("Shipped");
    const moveButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="board-linear-move"] button[type="submit"]',
    );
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
    expect(
      container.querySelector('[data-testid="board-linear-move-target"]')?.textContent,
    ).toContain("Done");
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
          <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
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
    // Composing Enter: blocked (F-1).
    {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      Object.defineProperty(event, "isComposing", { value: true });
      await act(async () => {
        doneInput!.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(onSave).not.toHaveBeenCalled();
      expect(mutations).toEqual([]);
      expect(onMoved).not.toHaveBeenCalled();
    }
    // F-33: non-composing Enter with keyCode 229 now saves (no move).
    {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        keyCode: 229,
      });
      Object.defineProperty(event, "isComposing", { value: false });
      await act(async () => {
        doneInput!.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(onSave).toHaveBeenCalledWith({ done: "Shipped" });
      expect(mutations).toEqual([]);
      expect(onMoved).not.toHaveBeenCalled();
      onSave.mockClear();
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

  it("F-6: persisted mapping is shown but not trusted on mount; retained on unrelated save", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const onSave = vi.fn(() => true);
    const onMoved = vi.fn();
    await act(() => {
      root?.render(
        <KanbanOSIntlProvider initialLocale="en-US">
          <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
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
    // Persisted mapping shows in inputs but is NOT executed on mount: the
    // target is the column default until this column is edited+saved here.
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')?.value,
    ).toBe("Shipped");
    expect(
      container.querySelector('[data-testid="board-linear-move-target"]')?.textContent,
    ).toContain("Done");
    expect(container.textContent).toContain("not trusted for moves yet");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
        ?.click(),
    );
    expect(onSave).toHaveBeenCalledWith({ done: "Shipped", running: "Shipping" });
    expect(
      container.querySelector('[data-testid="board-linear-move-target"]')?.textContent,
    ).toContain("Done");
    expect(container.textContent).toContain("not trusted for moves yet");
    // Editing the done column itself and saving establishes trust.
    const doneInputF6 = container.querySelector<HTMLInputElement>(
      '[data-testid="board-linear-mapping-done"]',
    );
    await act(async () => setInputValue(doneInputF6!, "Shipped"));
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
        ?.click(),
    );
    expect(
      container.querySelector('[data-testid="board-linear-move-target"]')?.textContent,
    ).toContain("Shipped");
    const moveButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="board-linear-move"] button[type="submit"]',
    );
    await act(async () => moveButton?.click());
    expect(mutations).toEqual(["s-shipped"]);

    // Editing+saving an unrelated column retains other persisted columns (F-6).
    mutations.length = 0;
    const runningInput = container.querySelector<HTMLInputElement>(
      '[data-testid="board-linear-mapping-running"]',
    );
    expect(runningInput).toBeTruthy();
    await act(async () => setInputValue(runningInput!, "Shipping"));
    const saveButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="board-linear-mapping-save"]',
    );
    await act(async () => saveButton?.click());
    expect(onSave).toHaveBeenCalledWith({ done: "Shipped", running: "Shipping" });
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')?.value,
    ).toBe("Shipped");
    await act(async () => moveButton?.click());
    expect(mutations).toEqual(["s-shipped"]);
  });

  it("F-3: clean external prop change is adopted — no-edit Save retains the externally persisted mapping shown in the inputs", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const onSave = vi.fn(() => true);
    const onMoved = vi.fn();
    const render = (overrides: { done?: string }) =>
      act(() => {
        root?.render(
          <KanbanOSIntlProvider initialLocale="en-US">
            <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
              <LinearMoveControl
                task={task("t1")}
                onMoved={onMoved}
                columnStateOverrides={overrides}
                onSaveColumnStateOverrides={onSave}
              />
            </ServiceProvider>
          </KanbanOSIntlProvider>,
        );
      });
    await render({});
    await render({ done: "Shipped" });
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')?.value,
    ).toBe("Shipped");
    // External persisted value reseeds the draft but is NOT the executed
    // target until this column is edited+saved in this session.
    expect(
      container.querySelector('[data-testid="board-linear-move-target"]')?.textContent,
    ).toContain("Done");
    expect(container.textContent).toContain("not trusted for moves yet");
    const saveButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="board-linear-mapping-save"]',
    );
    await act(async () => saveButton?.click());
    expect(onSave).toHaveBeenCalledWith({ done: "Shipped" });
    expect(
      container.querySelector('[data-testid="board-linear-move-target"]')?.textContent,
    ).toContain("Done");
    expect(container.textContent).toContain("not trusted for moves yet");
    await act(async () =>
      setInputValue(
        container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')!,
        "Shipped",
      ),
    );
    await act(async () => saveButton?.click());
    expect(
      container.querySelector('[data-testid="board-linear-move-target"]')?.textContent,
    ).toContain("Shipped");
    expect(container.textContent).not.toContain("not trusted for moves yet");
  });

  it("F-25/F-22: state-conflict is shown before Move; invalid mapping name fails save without calling onSave", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const onSave = vi.fn(() => true);
    let overrides: { done?: string; running?: string } = { done: "Canceled" };
    const render = () =>
      act(() => {
        root?.render(
          <KanbanOSIntlProvider initialLocale="en-US">
            <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
              <LinearMoveControl
                task={task("t1")}
                onMoved={vi.fn()}
                columnStateOverrides={overrides}
                onSaveColumnStateOverrides={onSave}
              />
            </ServiceProvider>
          </KanbanOSIntlProvider>,
        );
      });
    await render();
    // F-27/F-23: persisted conflict is not execution-trusted until the column
    // is edited and re-saved here (a no-edit Save no longer adopts the seed).
    // The trailing space makes this a real value change (setting the already
    // displayed "Canceled" would be suppressed by React value tracking, so
    // no edit/trust would be established); it is trimmed back to "Canceled"
    // on save, which still conflicts with the failed column's default.
    await act(async () =>
      setInputValue(
        container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')!,
        "Canceled ",
      ),
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
        ?.click(),
    );
    expect(
      container.querySelector('[data-testid="board-linear-move-target"]')?.textContent,
    ).toContain("conflicts with another column");
    // The Save above legitimately called onSave; clear it so the invalid-save
    // assertion below only observes the second half.
    onSave.mockClear();
    overrides = { done: "Shipped" };
    await render();
    const doneInput = container.querySelector<HTMLInputElement>(
      '[data-testid="board-linear-mapping-done"]',
    );
    await act(async () => setInputValue(doneInput!, "x".repeat(101)));
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
        ?.click(),
    );
    expect(onSave).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Could not save the mapping");
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')?.value,
    ).toBe("x".repeat(101));
  });

  it("F-34: invalid seeded column is visible and blocks save with recovery hint", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const onSave = vi.fn(() => true);
    await act(async () => {
      root?.render(
        <KanbanOSIntlProvider initialLocale="en-US">
          <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
            <LinearMoveControl
              task={task("t1")}
              onMoved={vi.fn()}
              columnStateOverrides={{}}
              invalidColumnStateOverrides={{ done: "x".repeat(101) }}
              onSaveColumnStateOverrides={onSave}
            />
          </ServiceProvider>
        </KanbanOSIntlProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="board-linear-mapping-invalid-seed"]')?.textContent,
    ).toContain("invalid saved value");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
        ?.click(),
    );
    expect(onSave).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Could not save the mapping");
  });

  it("F-3: submitting Move with a dirty mapping surfaces unsavedMapping feedback instead of silently returning", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <KanbanOSIntlProvider initialLocale="en-US">
          <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
            <LinearMoveControl
              task={task("t1")}
              onMoved={vi.fn()}
              columnStateOverrides={{}}
              onSaveColumnStateOverrides={() => true}
            />
          </ServiceProvider>
        </KanbanOSIntlProvider>,
      );
    });
    await act(async () =>
      setInputValue(
        container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')!,
        "Shipped",
      ),
    );
    await act(async () => {
      container
        .querySelector("form[data-testid='board-linear-move']")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain("Save the mapping first");
    expect(mutations).toEqual([]);
  });

  it("F-10: no token configured shows notConfigured feedback and moves nothing", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const onMoved = vi.fn();
    await act(async () => {
      root?.render(
        <KanbanOSIntlProvider initialLocale="en-US">
          <ServiceProvider services={{ credentialService: { load: async () => null } } as never}>
            <LinearMoveControl
              task={task("t1")}
              onMoved={onMoved}
              columnStateOverrides={{}}
              onSaveColumnStateOverrides={() => true}
            />
          </ServiceProvider>
        </KanbanOSIntlProvider>,
      );
    });
    const moveButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="board-linear-move"] button[type="submit"]',
    );
    await act(async () => moveButton?.click());
    expect(mutations).toEqual([]);
    expect(onMoved).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Linear API key");
  });

  it("F-6: BoardPage drag/keyboard path ignores persisted overrides and uses the column default", async () => {
    window.localStorage.clear();
    expect(writeLinearColumnStateOverrides("/repo", "ws-1", { done: "Shipped" })).toBe(true);
    boardTasks.tasks = [{ ...task("t-board"), status: "running" } as KanbanOSTaskMeta];
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <KanbanOSIntlProvider initialLocale="en-US">
          <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
            <BoardPage
              workspacePath="/repo"
              workspaceIdentity="ws-1"
              activeTaskId={null}
              onOpenTask={() => {}}
            />
          </ServiceProvider>
        </KanbanOSIntlProvider>,
      );
    });
    const card = container.querySelector<HTMLButtonElement>('[data-testid="board-card"]');
    expect(card).toBeTruthy();
    await act(async () => {
      card!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowRight",
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    // Running -> Done via Alt+ArrowRight must use the column default (s-done),
    // not the persisted Shipped override: the drag path has no target-state
    // label/confirmation, so a shared-entry override must never be applied
    // silently with the user's token (F-6).
    expect(mutations).toEqual(["s-done"]);
    boardTasks.tasks = [];
  });

  it("F-21: onMoved synchronous throw is logged and surfaced; move already applied", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await act(async () => {
        root?.render(
          <KanbanOSIntlProvider initialLocale="en-US">
            <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
              <LinearMoveControl
                task={task("t1")}
                onMoved={() => {
                  throw new Error("retry failed");
                }}
                columnStateOverrides={{}}
                onSaveColumnStateOverrides={() => true}
              />
            </ServiceProvider>
          </KanbanOSIntlProvider>,
        );
      });
      const moveButton = container.querySelector<HTMLButtonElement>(
        '[data-testid="board-linear-move"] button[type="submit"]',
      );
      await act(async () => moveButton?.click());
      expect(mutations).toEqual(["s-done"]);
      expect(errSpy).toHaveBeenCalled();
      expect(container.textContent).toContain("could not refresh");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("F-22/F-23: external change clears own-save ref; scope+prop same commit reseeds draft", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const onSave = vi.fn(() => true);
    const render = (t: KanbanOSTaskMeta, overrides: { done?: string }) =>
      act(() => {
        root?.render(
          <KanbanOSIntlProvider initialLocale="en-US">
            <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
              <LinearMoveControl
                task={t}
                onMoved={vi.fn()}
                columnStateOverrides={overrides}
                onSaveColumnStateOverrides={onSave}
              />
            </ServiceProvider>
          </KanbanOSIntlProvider>,
        );
      });
    await render(task("t1"), {});
    const doneInput = container.querySelector<HTMLInputElement>(
      '[data-testid="board-linear-mapping-done"]',
    );
    await act(async () => setInputValue(doneInput!, "Shipped"));
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
        ?.click(),
    );
    await render(task("t1"), { done: "Shipped" }); // own-save echo
    await render(task("t1"), { done: "Duplicate" }); // genuine external change
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')?.value,
    ).toBe("Duplicate");
    // External change back to the previously own-saved value must be adopted,
    // not misclassified as an own-save echo via the stale ref (F-22).
    await render(task("t1"), { done: "Shipped" });
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')?.value,
    ).toBe("Shipped");
    // Scope change and prop change in the same commit reseed from the new prop (F-23).
    await render(task("t2"), { done: "Duplicate" });
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')?.value,
    ).toBe("Duplicate");
  });

  it("F-22: dirty edit disables Move; mid-flight external change drops trust and cancels before mutation", async () => {
    const originalFetch = globalThis.fetch;
    let resolveState: (() => void) | undefined;
    globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? "{}") as {
        query?: string;
        variables?: { stateId?: string };
      };
      const isMutation = body.query?.includes("issueUpdate");
      if (isMutation) mutations.push(body.variables?.stateId ?? "");
      if (!isMutation) {
        return new Promise<Response>((resolve) => {
          resolveState = () =>
            resolve({
              ok: true,
              json: async () => ({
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
              }),
            } as Response);
        });
      }
      return {
        ok: true,
        json: async () => ({ data: { issueUpdate: { success: true } } }),
      } as Response;
    }) as typeof fetch;
    try {
      const container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      const onMoved = vi.fn();
      const render = (overrides: { done?: string }) =>
        act(() => {
          root?.render(
            <KanbanOSIntlProvider initialLocale="en-US">
              <ServiceProvider
                services={{ credentialService: { load: async () => "tok" } } as never}
              >
                <LinearMoveControl
                  task={task("t1")}
                  onMoved={onMoved}
                  columnStateOverrides={overrides}
                  onSaveColumnStateOverrides={() => true}
                />
              </ServiceProvider>
            </KanbanOSIntlProvider>,
          );
        });
      await render({});
      const moveButton = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-testid="board-linear-move"] button[type="submit"]',
        );
      await act(async () =>
        setInputValue(
          container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')!,
          "Shipped",
        ),
      );
      expect(moveButton()?.disabled).toBe(true); // dirty draft pending: Move disabled
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
          ?.click(),
      );
      expect(moveButton()?.disabled).toBe(false);
      await render({ done: "Shipped" }); // own-save echo (mock onSave does not echo the prop)
      await act(async () => moveButton()?.click());
      // In-flight: mapping controls and column select are disabled too.
      expect(moveButton()?.disabled).toBe(true);
      expect(
        container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')
          ?.disabled,
      ).toBe(true);
      expect(
        container.querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
          ?.disabled,
      ).toBe(true);
      expect(
        container.querySelector<HTMLSelectElement>('[data-testid="board-linear-move-column"]')
          ?.disabled,
      ).toBe(true);
      // Genuine external change mid-flight: serialized prop changes
      // Shipped -> Duplicate, trust drops via
      // trustedOverridesAfterExternalChange, and committedMoveInputs
      // cancels the move before any mutation is issued.
      await render({ done: "Duplicate" });
      await act(async () => resolveState?.());
      expect(mutations).toEqual([]);
      expect(onMoved).not.toHaveBeenCalled();
      expect(moveButton()?.disabled).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("F-22: scope-change cancellation does not leak activeMoveScopeRef — saveMapping works after the cancelled move settles", async () => {
    const originalFetch = globalThis.fetch;
    let resolveState: (() => void) | undefined;
    globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? "{}") as {
        query?: string;
        variables?: { stateId?: string };
      };
      const isMutation = body.query?.includes("issueUpdate");
      if (isMutation) mutations.push(body.variables?.stateId ?? "");
      if (!isMutation) {
        return new Promise<Response>((resolve) => {
          resolveState = () =>
            resolve({
              ok: true,
              json: async () => ({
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
              }),
            } as Response);
        });
      }
      return {
        ok: true,
        json: async () => ({ data: { issueUpdate: { success: true } } }),
      } as Response;
    }) as typeof fetch;
    try {
      const container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      const onSave = vi.fn(() => true);
      const render = (t: KanbanOSTaskMeta) =>
        act(() => {
          root?.render(
            <KanbanOSIntlProvider initialLocale="en-US">
              <ServiceProvider
                services={{ credentialService: { load: async () => "tok" } } as never}
              >
                <LinearMoveControl
                  task={t}
                  onMoved={vi.fn()}
                  columnStateOverrides={{}}
                  onSaveColumnStateOverrides={onSave}
                />
              </ServiceProvider>
            </KanbanOSIntlProvider>,
          );
        });
      await render(task("t1"));
      const moveButton = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-testid="board-linear-move"] button[type="submit"]',
        );
      await act(async () => moveButton()?.click());
      expect(moveButton()?.disabled).toBe(true); // move in flight on t1
      await render(task("t2")); // scope change cancels the in-flight move
      await act(async () => resolveState?.()); // cancelled move settles
      expect(mutations).toEqual([]);
      await act(async () =>
        setInputValue(
          container.querySelector<HTMLInputElement>('[data-testid="board-linear-mapping-done"]')!,
          "Shipped",
        ),
      );
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
          ?.click(),
      );
      expect(onSave).toHaveBeenCalledWith({ done: "Shipped" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("F-22: old-scope move in flight keeps new-scope Move disabled and blocks a concurrent move", async () => {
    const originalFetch = globalThis.fetch;
    let resolveState: (() => void) | undefined;
    globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? "{}") as {
        query?: string;
        variables?: { stateId?: string };
      };
      const isMutation = body.query?.includes("issueUpdate");
      if (isMutation) mutations.push(body.variables?.stateId ?? "");
      if (!isMutation) {
        return new Promise<Response>((resolve) => {
          resolveState = () =>
            resolve({
              ok: true,
              json: async () => ({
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
              }),
            } as Response);
        });
      }
      return {
        ok: true,
        json: async () => ({ data: { issueUpdate: { success: true } } }),
      } as Response;
    }) as typeof fetch;
    try {
      const container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      const render = (t: KanbanOSTaskMeta) =>
        act(() => {
          root?.render(
            <KanbanOSIntlProvider initialLocale="en-US">
              <ServiceProvider
                services={{ credentialService: { load: async () => "tok" } } as never}
              >
                <LinearMoveControl
                  task={t}
                  onMoved={vi.fn()}
                  columnStateOverrides={{}}
                  onSaveColumnStateOverrides={() => true}
                />
              </ServiceProvider>
            </KanbanOSIntlProvider>,
          );
        });
      await render(task("t1"));
      const moveButton = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-testid="board-linear-move"] button[type="submit"]',
        );
      await act(async () => moveButton()?.click());
      expect(moveButton()?.disabled).toBe(true);
      await render(task("t2"));
      // busy survives the scope change while the t1 move is still settling.
      expect(moveButton()?.disabled).toBe(true);
      await act(async () => moveButton()?.click());
      await act(async () => resolveState?.());
      expect(mutations).toEqual([]);
      expect(moveButton()?.disabled).toBe(false);
      await act(async () => moveButton()?.click());
      await act(async () => resolveState?.());
      expect(mutations).toEqual(["s-done"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("F-1: dirty preview is not labeled saved; seed warning for an unedited column stays visible while dirty across an external change", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const onSave = vi.fn(() => true);
    const render = (overrides: { done?: string; running?: string }) =>
      act(() => {
        root?.render(
          <KanbanOSIntlProvider initialLocale="en-US">
            <ServiceProvider services={{ credentialService: { load: async () => "tok" } } as never}>
              <LinearMoveControl
                task={task("t1")}
                onMoved={vi.fn()}
                columnStateOverrides={overrides}
                onSaveColumnStateOverrides={onSave}
              />
            </ServiceProvider>
          </KanbanOSIntlProvider>,
        );
      });
    const target = () =>
      container.querySelector('[data-testid="board-linear-move-target"]')?.textContent ?? "";
    const warning = () =>
      container.querySelector('[data-testid="board-linear-move-seed-warning"]')?.textContent ?? "";
    const input = (id: string) =>
      container.querySelector<HTMLInputElement>(`[data-testid="board-linear-mapping-${id}"]`);
    await render({ done: "Shipped" });
    expect(warning()).toContain("Shipped");
    // Dirty edit of the selected column: preview shows the draft target
    // without claiming it is saved, and the seed warning is suppressed.
    await act(async () => setInputValue(input("done")!, "Shipped "));
    expect(target()).toContain("Shipped");
    expect(target()).not.toContain("saved mapping");
    expect(warning()).toBe("");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
        ?.click(),
    );
    expect(target()).toContain("saved mapping");
    expect(warning()).toBe("");
    // Dirty edit of an unrelated column: the seed warning for the
    // selected (unedited) column remains visible, and an external change
    // does not reseed the preserved draft — while dirty the warning must
    // name the value actually shown in the input (Shipped), not the new
    // external seed (External) it claims is displayed above.
    await act(async () => setInputValue(input("running")!, "ShipX"));
    await render({ done: "External", running: "ShipX" });
    expect(input("done")?.value).toBe("Shipped");
    expect(input("running")?.value).toBe("ShipX");
    expect(target()).toContain("Shipped");
    expect(warning()).not.toContain("External");
    expect(warning()).toContain("Shipped");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="board-linear-mapping-save"]')
        ?.click(),
    );
    expect(onSave).toHaveBeenCalledWith({ done: "External", running: "ShipX" });
    expect(warning()).toContain("External");
    expect(target()).toContain("Shipped");
  });
});
