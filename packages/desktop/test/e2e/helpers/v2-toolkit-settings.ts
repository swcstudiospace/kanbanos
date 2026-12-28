import {
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@kanbanos/shared/test-ids";
import { clickTestIdByDom } from "./desktop-app.js";
import type { ToolkitToolId } from "./v2-connectors-fixture.js";

export async function openToolkitSettings() {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "agentBehavior"));
  await toolkitSwitch("core").waitForExist({ timeout: 30_000 });
}

export function toolkitSwitch(tool: ToolkitToolId) {
  return $(`[data-testid="settings-toolkit-${tool}"]`);
}

/** 开关所在设置行的全部文字（工具名 + 状态说明）。开关外层控件容器本身没有文字。 */
export function readToolkitRowText(tool: ToolkitToolId): Promise<string> {
  return browser.execute((tid) => {
    let node = document.querySelector<HTMLElement>(`[data-testid="${tid}"]`)?.parentElement;
    while (node && !node.textContent?.trim()) node = node.parentElement;
    return node?.textContent ?? "";
  }, `settings-toolkit-${tool}`);
}

export async function waitForToolkitRow(tool: ToolkitToolId, expected: string) {
  let latest = "";
  try {
    await browser.waitUntil(
      async () => {
        latest = await readToolkitRowText(tool);
        return latest.includes(expected);
      },
      { timeout: 90_000 },
    );
  } catch (error) {
    throw new Error(`${tool} 行没有出现「${expected}」，实际：${latest}`, { cause: error });
  }
}
