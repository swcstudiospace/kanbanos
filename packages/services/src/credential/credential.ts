import { ServiceChannels } from "@kanbanos/shared";
import { SUBSTRATE_CREDENTIAL_KEY_PREFIX } from "@kanbanos/shared/kanbanos-protocol-toolkit";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * 凭据管理服务
 *
 * 提供 key-value 形式的凭据读写。
 * 实现端（host process）负责加密存储细节，
 * 消费端（renderer）只通过 RPC 调用，不指定存储位置；确认恢复后可展示备份回执。
 */
export interface ICredentialService {
  /** 只读检测整份容器；不把普通 IO 错误或单字段解密失败当作损坏。 */
  inspectStore(): Promise<{ status: "healthy" } | { status: "corrupt"; fingerprint: string }>;
  /** 用户明确确认后提交损坏指纹；在原锁内备份、核验并重建，旧指纹只返回 changed。 */
  recoverStore(
    fingerprint: string,
  ): Promise<{ status: "changed" } | { status: "recovered"; backupPath: string }>;
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export const ICredentialService = createServiceDescriptor<ICredentialService>(
  ServiceChannels.Credential,
);

export function scopeCredentialServiceForRpc(
  service: ICredentialService,
  localDesktopRecovery: boolean,
): ICredentialService {
  // Substrate 凭据归 Electron Main（specs/phoenix-supervision.md §7）：任何 RPC 连接（含本机桌面）
  // 都不能经通用凭据接口读出或改写，否则手机远控可直接 load 出 token 或换掉服务端指纹。
  const assertRpcKey = (key: string): void => {
    if (key.startsWith(SUBSTRATE_CREDENTIAL_KEY_PREFIX)) {
      throw Object.assign(new Error("Credential key is not available over RPC"), {
        kind: "feature_disabled" as const,
      });
    }
  };
  const keyed = {
    load: async (key: string) => (assertRpcKey(key), service.load(key)),
    save: async (key: string, value: string) => (assertRpcKey(key), service.save(key, value)),
    delete: async (key: string) => (assertRpcKey(key), service.delete(key)),
  };
  if (localDesktopRecovery) {
    return {
      ...keyed,
      inspectStore: service.inspectStore.bind(service),
      recoverStore: service.recoverStore.bind(service),
    };
  }
  const rejectRecovery = async (): Promise<never> => {
    throw Object.assign(
      new Error("Credential store recovery is only available from local Desktop"),
      {
        kind: "feature_disabled" as const,
      },
    );
  };
  // clientMode 和可自领的 host ticket 都不是恢复授权。所有 RPC 默认只读写，
  // 唯一本机 Desktop MessagePort 发布点显式放行，避免新网络入口漏设限制。
  return {
    ...keyed,
    inspectStore: rejectRecovery,
    recoverStore: rejectRecovery,
  };
}
