import { homedir } from "node:os";
import { join } from "node:path";

export function getDefaultSessionDbPath(): string {
  return join(homedir(), ".kanbanos", "cli", "db", "db.sqlite");
}
