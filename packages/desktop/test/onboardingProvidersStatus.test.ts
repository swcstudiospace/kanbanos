import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onboardingRecordFileSchema } from "@kanbanos/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createOnboardingRecordService } from "../../services/src/onboarding/onboardingRecordService.js";
import { getAppConfigDir, setDataBaseDir } from "../../services/src/paths.js";

const homes: string[] = [];

function createService(userId: string | null = null) {
  return createOnboardingRecordService({
    loadUserId: async () => userId,
    hasExistingLocalTask: async () => false,
  });
}

async function useTempDataDir() {
  const home = await mkdtemp(join(tmpdir(), "kanbanos-onboarding-providers-"));
  homes.push(home);
  setDataBaseDir(home);
}

afterEach(async () => {
  setDataBaseDir(null);
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

describe("onboarding provider 步骤状态", () => {
  it("从未记录时返回 null，写入后可读回且不影响 shouldOnboard", async () => {
    await useTempDataDir();
    const service = createService();
    expect(await service.getProvidersStatus()).toBeNull();

    await service.setProvidersStatus("device-1", "skipped");
    expect(await service.getProvidersStatus()).toMatchObject({ status: "skipped" });
    // provider 状态是设备级字段：没有任何职业/偏好条目时仍需要引导。
    expect(await service.shouldOnboard("device-1")).toBe(true);
  });

  it("保留既有条目与 decisions，并在后续 appendRecord 之后继续存在", async () => {
    await useTempDataDir();
    const service = createService();
    await service.appendRecord("device-1", {
      occupation: "engineer",
      interfaceMode: "coding",
      memoryEnabled: true,
      proactiveSuggestionsEnabled: false,
      completedAt: "2026-12-19T00:00:00.000Z",
    });
    await service.setProvidersStatus("device-1", "partial");
    await service.setProvidersStatus("device-1", "completed");
    await service.appendRecord("device-1", {
      occupation: "designer",
      interfaceMode: "office",
      memoryEnabled: false,
      proactiveSuggestionsEnabled: false,
      completedAt: "2026-12-19T01:00:00.000Z",
    });

    const file = await service.getRecords();
    expect(file?.providers?.status).toBe("completed");
    expect(file?.entries).toHaveLength(1);
    expect(file?.entries[0]?.occupation).toBe("designer");
    expect(await service.shouldOnboard("device-1")).toBe(false);
  });

  it("旧版本写出的 v1/v2 文件无 providers 字段时仍能读取", () => {
    const v2 = { version: 2, deviceMid: "d", entries: [], decisions: [] };
    expect(onboardingRecordFileSchema.parse(v2).providers).toBeUndefined();
    const v1 = { version: 1, deviceMid: "d", entries: [] };
    expect(onboardingRecordFileSchema.parse(v1)).toMatchObject({ version: 2, decisions: [] });
  });

  it("拒绝未知的 provider 状态，且文件不保存 provider id", async () => {
    await useTempDataDir();
    const service = createService();
    await service.setProvidersStatus("device-1", "completed");
    const raw = await readFile(join(getAppConfigDir(), "onboarding-record.json"), "utf-8");
    expect(Object.keys(JSON.parse(raw).providers).sort()).toEqual(["status", "updatedAt"]);
    expect(
      onboardingRecordFileSchema.safeParse({
        version: 2,
        deviceMid: "d",
        entries: [],
        decisions: [],
        providers: { status: "configured", updatedAt: "x" },
      }).success,
    ).toBe(false);
  });
});
