import {
  kanbanosProtocolMethods,
  kanbanosPluginsReferenceCatalogResultSchema,
  type KanbanOSPluginsReferenceCatalogParams,
} from "@kanbanos/shared";
import type { KanbanOSProtocolClient } from "#src/kanbanos-agent/kanbanosProtocolClient.js";

/** 旧协议严格校验响应；新展示字段走独立入口，只有 -32601 能证明旧 Agent 不支持。 */
export async function requestPluginReferenceCatalog(
  client: Pick<KanbanOSProtocolClient, "request">,
  params: KanbanOSPluginsReferenceCatalogParams,
) {
  try {
    return await client.request(
      kanbanosProtocolMethods.pluginsReferenceCatalogWithCategory,
      params,
      kanbanosPluginsReferenceCatalogResultSchema,
    );
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === -32601))
      throw error;
    return client.request(
      kanbanosProtocolMethods.pluginsReferenceCatalog,
      params,
      kanbanosPluginsReferenceCatalogResultSchema,
    );
  }
}
