import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspectExplicitAtlasStatePath, prepareExplicitAtlasStatePath } from "./atlas-state-location.js";

const fileName = "verified-context-v1.sqlite";
const retainedLimit = 2048;

/** Separate from graph storage so older readers can keep using the same index. */
export function readVerifiedContext(workspaceDirectory: string): ReadonlySet<string> {
  const file = inspectExplicitAtlasStatePath(path.join(workspaceDirectory, fileName));
  if (!file) return new Set();
  const database = new DatabaseSync(path.toNamespacedPath(file), { readOnly: true, allowExtension: false });
  try {
    database.exec("PRAGMA busy_timeout = 2000; PRAGMA trusted_schema = OFF");
    const table = database.prepare("SELECT name FROM sqlite_schema WHERE name = 'verified_context' AND type = 'table'").get();
    if (!table) return new Set();
    return new Set(database.prepare("SELECT id FROM verified_context ORDER BY checked_at DESC, id LIMIT ?")
      .all(retainedLimit).map(row => String(row.id)));
  } finally {
    database.close();
  }
}

export function saveVerifiedContext(workspaceDirectory: string, ids: readonly string[]): void {
  const file = prepareExplicitAtlasStatePath(path.join(workspaceDirectory, fileName));
  const database = new DatabaseSync(path.toNamespacedPath(file), { allowExtension: false });
  try {
    database.exec("PRAGMA busy_timeout = 2000; PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL");
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec("CREATE TABLE IF NOT EXISTS verified_context (id TEXT PRIMARY KEY NOT NULL, checked_at INTEGER NOT NULL) STRICT");
      const upsert = database.prepare(`INSERT INTO verified_context (id, checked_at) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET checked_at = excluded.checked_at`);
      const now = Date.now();
      for (const id of ids) upsert.run(id, now);
      database.prepare(`DELETE FROM verified_context WHERE id IN
        (SELECT id FROM verified_context ORDER BY checked_at DESC, id LIMIT -1 OFFSET ?)`).run(retainedLimit);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.close();
  }
}
