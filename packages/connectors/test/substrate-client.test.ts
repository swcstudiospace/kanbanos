import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { processStartTime } from "../src/peer-credentials.js";
import { SUBSTRATE_CLIENT_ENV, SUBSTRATE_CLIENT_READY } from "../src/substrate-client.js";
import { call, cleanups } from "./substrate-stubs.js";

const entry = fileURLToPath(new URL("../src/substrate-client-entry.ts", import.meta.url));

/** A stand-in for Main's proxy that records what the client forwards, plus a spawned client. */
async function client(secretLine: string, peerPid = process.pid) {
  const directory = await mkdtemp(join(tmpdir(), "kbn-cl-"));
  const seen: (string | undefined)[] = [];
  const proxy = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization}`);
    res.end("ok");
  });
  const proxySocket = join(directory, "mcp.sock");
  await new Promise<void>((resolve) => proxy.listen(proxySocket, resolve));
  const socketPath = join(directory, "c.sock");
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", entry], {
    env: {
      [SUBSTRATE_CLIENT_ENV.secretFd]: "3",
      [SUBSTRATE_CLIENT_ENV.proxySocket]: proxySocket,
      [SUBSTRATE_CLIENT_ENV.proxyId]: "id",
      [SUBSTRATE_CLIENT_ENV.peerPid]: String(peerPid),
      [SUBSTRATE_CLIENT_ENV.peerStart]: (await processStartTime(process.pid))!,
      [SUBSTRATE_CLIENT_ENV.socket]: socketPath,
    },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  cleanups.push(async () => {
    child.kill("SIGKILL");
    proxy.closeAllConnections();
    proxy.close();
    await rm(directory, { recursive: true, force: true });
  });
  (child.stdio[3] as Writable).on("error", () => {}).end(secretLine);
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const ready = new Promise<boolean>((resolve) => {
    child.stdout!.on("data", (data: Buffer) => {
      if (data.toString().includes(SUBSTRATE_CLIENT_READY)) resolve(true);
    });
    void exited.then(() => resolve(false));
  });
  return { child, socketPath, proxySocket, seen, ready, exited };
}

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "per-session Substrate client",
  () => {
    it("adds the secret read from fd 3 and exits when its parent closes stdin", async () => {
      const { child, socketPath, seen, ready, exited } = await client("the-secret\n");
      expect(await ready).toBe(true);

      expect(await call(socketPath, "id", "ignored")).toBe(200);
      expect(seen).toEqual(["/substrate-mcp/id Bearer the-secret"]);
      expect(await call(socketPath, "other", "ignored")).toBe(401);

      child.stdin!.end();
      expect(await exited).toBe(0);
    });

    it("forwards nothing for a process that is not the recorded CLI", async () => {
      const { socketPath, seen, ready } = await client("the-secret\n", process.pid + 1);
      expect(await ready).toBe(true);

      expect(await call(socketPath, "id", "the-secret")).toBe(401);
      expect(seen).toEqual([]);
    });

    it("never sends the secret to a listener that is not its parent", async () => {
      const { socketPath, proxySocket, seen, ready } = await client("the-secret\n");
      expect(await ready).toBe(true);
      // Another same-user process takes over Main's socket path.
      await rm(proxySocket);
      const impostor = spawn(process.execPath, [
        "-e",
        `require("node:http")
          .createServer((req, res) => { process.stdout.write("got " + req.headers.authorization); res.end(); })
          .listen(process.argv[1], () => process.stdout.write("up"))`,
        proxySocket,
      ]);
      cleanups.push(async () => impostor.kill("SIGKILL"));
      let output = "";
      impostor.stdout.on("data", (data: Buffer) => (output += data.toString()));
      await expect.poll(() => output).toBe("up");

      expect(await call(socketPath, "id", "ignored")).toBe(502);
      expect(output).toBe("up");
      expect(seen).toEqual([]);
    });

    it.each([
      ["no newline", "the-secret"],
      ["an over-long line", `${"a".repeat(65)}\n`],
    ])("exits without serving when the secret has %s", async (_name, line) => {
      const { ready, exited } = await client(line);

      expect(await ready).toBe(false);
      expect(await exited).toBe(1);
    });
  },
);
