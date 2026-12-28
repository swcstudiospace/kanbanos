import { clearAppData, pinE2ELocale, readSettings } from "#e2e/helpers/desktop-app";
import { restartIntoWorkspace } from "#e2e/helpers/model-provider-restart";
import { useElectronLaunchEnv } from "#e2e/helpers/v2-app-env";
import {
  createConnectorsFixture,
  type ConnectorsFixture,
} from "#e2e/helpers/v2-connectors-fixture";
import {
  openToolkitSettings,
  toolkitSwitch,
  waitForToolkitRow,
} from "#e2e/helpers/v2-toolkit-settings";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

describe("内置工具开关往返", () => {
  let fixture: ConnectorsFixture | undefined;
  let restoreBinary: (() => void) | undefined;

  before(async function () {
    if (process.platform === "win32") this.skip();
    this.timeout(300_000);
    await prepareV4ConversationE2E({ skipProvider: true });
    await pinE2ELocale("en-US");
    fixture = await createConnectorsFixture();
    restoreBinary = await useElectronLaunchEnv(fixture.env);
    await restartIntoWorkspace();
  });

  after(async () => {
    restoreBinary?.();
    await clearAppData();
    await fixture?.dispose();
  });

  it("TOGGLE01：关闭后重启仍关闭，再打开后恢复就绪", async function () {
    this.timeout(300_000);
    await openToolkitSettings();
    await waitForToolkitRow("swarm", "Running");
    await clickSwitch();
    await expectSwitch(false);
    await waitForToolkitRow("swarm", "Turned off");
    await expectDisabledTools(["swarm"]);

    await restartIntoWorkspace();
    await openToolkitSettings();
    await waitForToolkitRow("swarm", "Turned off");
    await expectSwitch(false);
    // 只关一个工具，其它工具不受影响。
    await waitForToolkitRow("core", "Running");

    await clickSwitch();
    await expectSwitch(true);
    await waitForToolkitRow("swarm", "Running");
    await expectDisabledTools([]);
  });
});

async function clickSwitch() {
  const control = toolkitSwitch("swarm");
  await control.scrollIntoView({ block: "center" });
  await control.waitForEnabled({ timeout: 30_000 });
  await control.click();
}

async function expectSwitch(checked: boolean) {
  await browser.waitUntil(
    async () => (await toolkitSwitch("swarm").getAttribute("aria-checked")) === String(checked),
    { timeout: 30_000, timeoutMsg: `Swarm 开关没有变为 ${checked}` },
  );
}

async function expectDisabledTools(expected: string[]) {
  await browser.waitUntil(
    async () =>
      JSON.stringify((await readSettings()).toolkitDisabledTools) === JSON.stringify(expected),
    { timeout: 15_000, timeoutMsg: `setting.json 的 toolkitDisabledTools 不是 ${expected}` },
  );
}
