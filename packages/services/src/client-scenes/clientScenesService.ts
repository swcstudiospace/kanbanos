import type { ApiClient } from "@kanbanos/shared";
import { readApiJson } from "../providers/api/apiJson.js";
import { KANBANOS_CLIENT_SCENES_URL } from "../providers/api/apiEndpoints.js";
import type { ClientScenesResponse, IClientScenesService } from "./clientScenes.js";

export function createClientScenesService(dependencies: {
  apiClient: ApiClient;
}): IClientScenesService {
  return {
    list: () =>
      readApiJson<ClientScenesResponse>(dependencies.apiClient, KANBANOS_CLIENT_SCENES_URL, {
        method: "GET",
      }),
  };
}
