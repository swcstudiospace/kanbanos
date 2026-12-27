#!/usr/bin/env node
import { ConfigError, loadConfig } from "./config.js";
import { runProcess } from "./exec.js";
import { createHttpApp } from "./http.js";
import { createSubstrateUpstream } from "./substrate.js";
import { createCatalog } from "./tools/catalog.js";
import { SERVER_VERSION } from "./server.js";
import { startStdio } from "./stdio.js";

function fail(message: string, code: number): never {
  process.stderr.write(`duet-connector: ${message}\n`);
  process.exit(code);
}

async function main(argv: readonly string[]): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) fail(error.message, 2);
    throw error;
  }

  const substrate =
    config.substrateToken === undefined
      ? undefined
      : createSubstrateUpstream({
          url: config.substrateUrl,
          token: config.substrateToken,
          clientVersion: SERVER_VERSION,
        });
  const catalog = createCatalog({ config, run: runProcess, substrate });

  if (argv.includes("--stdio")) {
    await startStdio(catalog);
    return;
  }

  if (config.bearerToken === undefined) {
    fail("DUET_MCP_TOKEN must be set for HTTP mode", 2);
  }
  const app = createHttpApp({ token: config.bearerToken, catalog });
  app.listen(config.port, config.host, () => {
    process.stderr.write(`duet-connector: listening on ${config.host}:${config.port}\n`);
  });
  const stop = (): void => {
    app.close(() => process.exit(0));
    if (substrate !== undefined) void substrate.close();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `duet-connector: ${error instanceof Error ? error.message : "fatal error"}\n`,
  );
  process.exit(1);
});
