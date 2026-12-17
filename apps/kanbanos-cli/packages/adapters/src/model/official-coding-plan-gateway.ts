import type {
  ProviderEndpointRoutingDecision,
  ProviderEndpointRoutingPort,
} from "@kanbanos/contracts";

/**
 * KanbanOS does not rewrite provider endpoints: model requests go directly to
 * the provider origin the user configured (for example the plain Z.AI or
 * BigModel model endpoints). The previous official-coding-plan gateway rewrite
 * to the vendor-hosted gateway was removed; this port is a pass-through so the
 * optional api-key providers keep working.
 */
export function createStaticProviderEndpointRoutingPort(
  _endpointOrigin: string,
): ProviderEndpointRoutingPort {
  return {
    async resolve(requestUrl): Promise<ProviderEndpointRoutingDecision> {
      return { routed: false, url: requestUrl };
    },
  };
}
