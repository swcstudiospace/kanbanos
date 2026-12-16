import { useKanbanOSStoreWithDefault } from "@/store/StoreProvider.js";

export function useIsOfficeMode(): boolean {
  return useKanbanOSStoreWithDefault((state) => state.interfaceMode === "office", false);
}
