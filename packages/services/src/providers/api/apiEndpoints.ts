import { buildRuntimeKanbanOSApiUrl, resolveZaiBusinessBaseUrl } from "@kanbanos/shared";

export const KANBANOS_CLIENT_SCENES_URL = buildRuntimeKanbanOSApiUrl(
  process.env,
  "/api/v1/client/scenes",
);

export const ZAI_API_HOST = resolveZaiBusinessBaseUrl(process.env);
