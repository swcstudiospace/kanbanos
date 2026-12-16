import { isMainThread, parentPort, workerData } from "node:worker_threads";

import {
  scanKanbanOSDataDirectory,
  type KanbanOSDataSizeScanRequest,
} from "./kanbanosDataSizeScanner.js";

type WorkerResponse =
  | { ok: true; result: Awaited<ReturnType<typeof scanKanbanOSDataDirectory>> }
  | { ok: false; error: string };

const workerParentPort = parentPort;
if (!isMainThread && workerParentPort) {
  void scanKanbanOSDataDirectory(workerData as KanbanOSDataSizeScanRequest)
    .then((result) => {
      workerParentPort.postMessage({ ok: true, result } satisfies WorkerResponse);
    })
    .catch((error) => {
      workerParentPort.postMessage({
        ok: false,
        error: error instanceof Error ? error.message : "unknown worker error",
      } satisfies WorkerResponse);
    });
}
