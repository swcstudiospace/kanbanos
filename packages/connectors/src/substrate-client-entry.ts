/** Process entry for the per-session Substrate client; bundled as its own desktop output. */
import { runSubstrateClient } from "./substrate-client.js";

runSubstrateClient(process.env).catch((error: unknown) => {
  // The message names a missing precondition only; the secret never reaches an error.
  process.stderr.write(`[substrate-client] ${error instanceof Error ? error.message : "failed"}\n`);
  process.exit(1);
});
