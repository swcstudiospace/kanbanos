import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TID_TASK_SETTINGS_BUTTON } from "@kanbanos/shared/test-ids";
import { clearAppData, getE2EAppDataPaths, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { reloadElectronSessionSafely } from "#e2e/helpers/e2e-electron-reload";
import { skipOccupationOnboardingIfPresent } from "#e2e/helpers/occupation-onboarding";
import { sel } from "#e2e/helpers/selectors";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

const paths = getE2EAppDataPaths();
const RECORD_FILE = join(paths.appDataDir, "onboarding-record.json");
// 本地端点保存不做网络校验，但只接受常见推理端口与版本化路径（这里用 LM Studio 的默认端口）。
const LOCAL_BASE_URL = "http://127.0.0.1:1234/v1";
const LOCAL_MODEL_ID = "e2e-local-model";

// specs/provider-onboarding.md：首启没有可用供应商时进入供应商步骤；跳过记 skipped，保存记 completed。
describe("首启供应商引导", () => {
  before(async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E({ skipProvider: true });
    await pinE2ELocale("en-US");
  });

  after(async () => {
    await clearAppData();
  });

  it("ONB01：首启显示供应商步骤，跳过后进入工作区并记为 skipped", async function () {
    this.timeout(180_000);
    await restartAsFirstBoot();
    await openProviderStep();
    await expect($('[data-testid="provider-onboarding-curated"]')).toBeDisplayed();
    await waitForProvidersStatus("pending");

    const skip = $('[data-testid="provider-onboarding-skip"]');
    await skip.scrollIntoView({ block: "center" });
    await skip.click();
    await waitForProviderStepGone();
    await waitForProvidersStatus("skipped");
  });

  it("ONB02：搜索无匹配有提示，保存本地端点后记为 completed 且供应商落盘", async function () {
    this.timeout(180_000);
    await restartAsFirstBoot();
    await openProviderStep();
    const search = $('[data-testid="provider-onboarding-search"]');
    await search.setValue("zz-no-such-provider");
    // 空结果要等登录目录加载完（首次要拉起 CLI 进程），默认 5 秒在负载高的机器上不够。
    await expect($('[data-testid="provider-onboarding-no-results"]')).toBeDisplayed({
      wait: 60_000,
    });
    // WebDriver 清空不会触发受控输入的 onChange，直接改成能匹配本地模板的关键词。
    await search.setValue("local");

    const local = $('[data-testid="provider-onboarding-item-local"]');
    await local.waitForExist({ timeout: 30_000 });
    await local.scrollIntoView({ block: "center" });
    await local.click();
    await $('[data-testid="provider-onboarding-key-form"]').waitForDisplayed();
    await $('[data-testid="provider-onboarding-local-base-url"]').setValue(LOCAL_BASE_URL);
    await $('[data-testid="provider-onboarding-local-model-id"]').setValue(LOCAL_MODEL_ID);
    await $('[data-testid="provider-onboarding-key-form"] button[type="submit"]').click();

    await waitForProviderStepGone();
    await waitForProvidersStatus("completed");
    const config = await readFile(paths.configFile, "utf8");
    expect(config).toContain(LOCAL_BASE_URL);
    expect(config).toContain(LOCAL_MODEL_ID);
  });
});

/** 在进程退出后删掉供应商配置和 providers 步骤状态，使下一次启动等价于没配过供应商。 */
async function restartAsFirstBoot() {
  await reloadElectronSessionSafely(browser, {
    afterElectronProcessExit: async () => {
      await rm(paths.configFile, { force: true });
      // 保留职业引导决策，只清供应商步骤，避免职业引导盖住被测页面。
      const record = await readRecord();
      delete record.providers;
      await writeFile(RECORD_FILE, JSON.stringify(record), "utf8");
    },
  });
}

async function readRecord(): Promise<{ providers?: { status?: string } }> {
  try {
    return JSON.parse(await readFile(RECORD_FILE, "utf8")) as { providers?: { status?: string } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

async function openProviderStep() {
  const entry = $('[data-testid="login-other-providers-button"]');
  await entry.waitForClickable({ timeout: 90_000 });
  await entry.click();
  await $('[data-testid="provider-onboarding-list"]').waitForDisplayed({ timeout: 30_000 });
}

async function waitForProviderStepGone() {
  // 列表与密钥表单是同一步骤的两个视图，两者都消失才算离开供应商步骤。
  for (const testId of ["provider-onboarding-list", "provider-onboarding-key-form"]) {
    await $(sel(testId)).waitForExist({ reverse: true, timeout: 60_000 });
  }
  await skipOccupationOnboardingIfPresent();
  await $(sel(TID_TASK_SETTINGS_BUTTON)).waitForExist({ timeout: 60_000 });
}

async function waitForProvidersStatus(expected: string) {
  await browser.waitUntil(async () => (await readRecord()).providers?.status === expected, {
    timeout: 30_000,
    timeoutMsg: `providers 步骤状态没有变为 ${expected}`,
  });
}
