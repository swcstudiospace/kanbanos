import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KanbanOSStdioTapDevState } from "@kanbanos/shared";
import { getAppConfigDir } from "#src/paths.js";
import { isEffectiveDevelopmentNodeEnv } from "#src/runtime-tools/nodeEnv.js";

interface KanbanOSStdioTapStateFile {
  enabled?: boolean;
}

export function isKanbanOSStdioTapDevVisible(): boolean {
  return isEffectiveDevelopmentNodeEnv();
}

export function getKanbanOSStdioTapDevDir(): string {
  return join(getAppConfigDir(), "dev");
}

export function getKanbanOSStdioTapDevLogDir(): string {
  return join(getKanbanOSStdioTapDevDir(), "stdio-traffic");
}

export function getKanbanOSStdioTapDevStatePath(): string {
  return join(getKanbanOSStdioTapDevDir(), "kanbanos-stdio-tap.json");
}

function readStateFile(path: string): KanbanOSStdioTapStateFile {
  if (!existsSync(path)) {
    return {};
  }

  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as KanbanOSStdioTapStateFile) : {};
  } catch {
    return {};
  }
}

export function readKanbanOSStdioTapDevState(): KanbanOSStdioTapDevState {
  const visible = isKanbanOSStdioTapDevVisible();
  const statePath = getKanbanOSStdioTapDevStatePath();
  const fileState = readStateFile(statePath);
  return {
    enabled: visible && fileState.enabled === true,
    visible,
    logDir: getKanbanOSStdioTapDevLogDir(),
    statePath,
  };
}

export function setKanbanOSStdioTapDevEnabled(enabled: boolean): KanbanOSStdioTapDevState {
  const visible = isKanbanOSStdioTapDevVisible();
  const statePath = getKanbanOSStdioTapDevStatePath();
  mkdirSync(getKanbanOSStdioTapDevDir(), { recursive: true });
  writeFileSync(
    statePath,
    `${JSON.stringify(
      {
        // 开发态 stdio 抓包是高频原始协议帧，只能通过显式开关写旁路文件，避免误进生产日志。
        enabled: visible && enabled,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  return readKanbanOSStdioTapDevState();
}
