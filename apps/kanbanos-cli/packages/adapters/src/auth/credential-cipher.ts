import {
  createLegacyCredentialCipher,
  type CredentialCipher,
} from "@kanbanos/shared/credential-security";
export type KanbanOSCredentialCipher = CredentialCipher;
export interface KanbanOSCredentialCipherOptions {
  env?: Record<string, string | undefined>;
}
/** 仅兼容旧格式；正式凭据仓库默认使用系统安全存储。 */
export function createKanbanOSCredentialCipher(options: KanbanOSCredentialCipherOptions = {}) {
  return createLegacyCredentialCipher(options.env);
}
export function isEncryptedKanbanOSCredentialValue(value: string): boolean {
  return value.startsWith("enc:");
}
