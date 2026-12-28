import { clearAppData, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { restartIntoWorkspace } from "#e2e/helpers/model-provider-restart";
import { useElectronLaunchEnv } from "#e2e/helpers/v2-app-env";
import {
  createConnectorsFixture,
  type ConnectorsFixture,
} from "#e2e/helpers/v2-connectors-fixture";
import { openToolkitSettings, waitForToolkitRow } from "#e2e/helpers/v2-toolkit-settings";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

// specs/five-tools-boot-runtime.md：一个内置工具失败只降级它自己，其余四个就绪，窗口照常打开。
describe("内置工具启动降级", () => {
  let fixture: ConnectorsFixture | undefined;
  let restoreBinary: (() => void) | undefined;

  before(async function () {
    if (process.platform === "win32") this.skip();
    this.timeout(300_000);
    await prepareV4ConversationE2E({ skipProvider: true });
    await pinE2ELocale("en-US");
    fixture = await createConnectorsFixture({ broken: ["ultrathink"] });
    restoreBinary = await useElectronLaunchEnv(fixture.env);
    // 窗口能打开并进入工作区本身就是断言：失败的工具不阻塞启动。
    await restartIntoWorkspace();
  });

  after(async () => {
    restoreBinary?.();
    await clearAppData();
    await fixture?.dispose();
  });

  it("BOOT01：缺检出的 Ultrathink 降级，其余四个工具就绪", async function () {
    this.timeout(180_000);
    expect((await browser.getWindowHandles()).length).toBeGreaterThan(0);
    await openToolkitSettings();
    for (const tool of ["core", "swarm", "substrate", "realm"] as const) {
      await waitForToolkitRow(tool, "Running");
    }
    await waitForToolkitRow("ultrathink", "Not included in this build");
  });
});
