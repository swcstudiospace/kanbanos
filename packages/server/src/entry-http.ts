import {
  createServerHostServices,
  createTopicResourcePeers,
  getAppConfigDir,
} from "@kanbanos/services/node";
import {
  materializeBundledKanbanOSBuiltinProviderConfig,
  readBundledKanbanOSBuiltinProviderConfig,
} from "./bundledKanbanOSBuiltinProviderConfig.js";
import { createHttpServer, resolveHttpServerId } from "./http.js";

async function main(): Promise<void> {
  const kanbanosBuiltinProviderConfigFilePath =
    await materializeBundledKanbanOSBuiltinProviderConfig({
      environmentConfigRoot: getAppConfigDir(),
      content: readBundledKanbanOSBuiltinProviderConfig(),
    });
  const port = Number(process.env["PORT"]) || 3030;
  const host =
    process.env["KANBANOS_SERVER_HOST"]?.trim() || process.env["HOST"]?.trim() || undefined;
  const staticRoot = process.env["KANBANOS_WEB_STATIC_ROOT"]?.trim() || undefined;
  const authToken = process.env["KANBANOS_SERVER_AUTH_TOKEN"]?.trim() || undefined;
  const topicResourcePeers = createTopicResourcePeers();
  const serverId = resolveHttpServerId();
  const { services, workspaceIdentityMapper, migrationFailedPathCount } =
    await createServerHostServices({
      topicResourceRelayChannel: (request) => topicResourcePeers.getChannel(request),
      sourceServerId: serverId,
      kanbanosBuiltinProviderConfigFilePath,
      providerProvisioningTargetEnabled: Boolean(authToken),
    });

  createHttpServer(services, port, {
    serverId,
    workspaceIdentityMapper,
    migrationFailedPathCount,
    virtualProjects: true,
    topicResourcePeers,
    ...(host ? { host } : {}),
    ...(staticRoot ? { staticRoot, spaFallback: true } : {}),
    ...(authToken ? { authToken, authRequired: true } : {}),
  });
}

void main().catch((error: unknown) => {
  console.error("[kanbanos-server:http] startup failed", error);
  process.exitCode = 1;
});
