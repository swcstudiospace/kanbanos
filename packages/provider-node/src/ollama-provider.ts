/**
 * DRAFT PORT — UNVERIFIED, UNREGISTERED. See ollama-client.ts header and
 * tmp-STATE-ADDENDUM-W3h.md host checklist.
 *
 * Provenance: kind `ollama-chat` from oh-my-pi (MIT, Copyright (c) 2025 Mario
 * Zechner; (c) 2025-2026 Can Bölük; (c) 2026 Stencil Labs, Inc.),
 * packages/ai/src/api-registry.ts:31. Retain this notice in any distribution
 * containing this file.
 *
 * HOST-TYPEALIGN (required before registration):
 * - Map this descriptor onto `Provider` (packages/provider/src/resolver.ts:
 *   168-172: providerId/providerName/templateId/config/models) by reading the
 *   exact `RegistryProviderConfig` / `RegistryModelConfig` shapes; do not guess
 *   fields. Model configs must carry `optionSpecs.reasoningLevel.values` per
 *   registry.ts validateModelSelectionOptions, or selection validation fails.
 * - Register via provider-registry-runtime.ts (packages/provider-node/src/);
 *   architecture:adopt the new module files first per repo AGENTS.md.
 * - Add mocked-transport tests (listModels/chat success, 401/429/500 mapping,
 *   timeout, malformed JSON, missing model) — no live Ollama required in CI.
 */

import { OllamaClient, type OllamaClientOptions } from "./ollama-client.js";

export const OLLAMA_TEMPLATE_ID = "ollama-chat" as const;

export interface OllamaProviderDescriptor {
  readonly providerId: string;
  readonly providerName: string;
  readonly templateId: typeof OLLAMA_TEMPLATE_ID;
  readonly baseUrl: string;
  /** Model ids known at construction; empty until discovery/host config. No fake defaults. */
  readonly models: readonly string[];
  readonly client: OllamaClient;
}

export interface CreateOllamaProviderInput {
  readonly providerId: string;
  readonly providerName?: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
  readonly models?: readonly string[];
}

export function createOllamaProviderDescriptor(
  input: CreateOllamaProviderInput,
): OllamaProviderDescriptor {
  if (input.providerId.trim().length === 0) {
    throw new Error("Ollama provider requires a non-empty providerId");
  }
  const clientOptions: OllamaClientOptions = {
    baseUrl: input.baseUrl,
    ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
    ...(input.fetchFn !== undefined ? { fetchFn: input.fetchFn } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  };
  return Object.freeze({
    providerId: input.providerId,
    providerName: input.providerName ?? "Ollama",
    templateId: OLLAMA_TEMPLATE_ID,
    baseUrl: input.baseUrl.trim().replace(/\/+$/, ""),
    models: Object.freeze([...(input.models ?? [])]),
    client: new OllamaClient(clientOptions),
  });
}

export async function discoverOllamaModels(
  descriptor: OllamaProviderDescriptor,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  return descriptor.client.listModels(signal);
}
