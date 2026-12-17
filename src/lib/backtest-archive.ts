import type { DatabaseSync } from "node:sqlite";

// A short, transactionally consistent hand-off, never an unbounded second history on the VPS.
// The counter separates consecutive identical timestamps, including a return to an old value.
export const ARCHIVE_CHANGE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS archive_source (
    id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL DEFAULT (hex(randomblob(16)))
  );
  INSERT OR IGNORE INTO archive_source(id) VALUES(1);
  CREATE TABLE IF NOT EXISTS archive_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER NOT NULL, source_table TEXT NOT NULL, payload TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS archive_trim AFTER INSERT ON archive_changes
  WHEN NEW.seq % 128 = 0 BEGIN
    DELETE FROM archive_changes WHERE seq IN (
      SELECT seq FROM (SELECT seq,at_ms FROM archive_changes ORDER BY seq LIMIT 512)
      WHERE at_ms < NEW.at_ms - 10800000
    );
  END;
`;

// Only application-owned tables. The RPC meter also needs the generated SQL in its isolated writer.
export function archiveTriggers(table: string, columns: string[]) {
  if (![table, ...columns].every(name => /^[a-zA-Z_]\w*$/.test(name)) || !columns.length) {
    throw new Error("Invalid archive schema");
  }
  const payload = columns.map(c => `'${c}',NEW."${c}"`).join(",");
  const different = columns.map(c => `OLD."${c}" IS NOT NEW."${c}"`).join(" OR ");
  // Ordinary append-only scans already have a rowid cursor. Keep just legacy corrections here.
  const operations = table === "important_push_market_scans" ? ["UPDATE"] : ["INSERT", "UPDATE"];
  return operations.map(op => `
    CREATE TRIGGER IF NOT EXISTS archive_${table}_${op} AFTER ${op} ON ${table}
    ${op === "UPDATE" ? "WHEN " + different : ""}
    BEGIN
      INSERT INTO archive_changes(at_ms,source_table,payload)
      VALUES(CAST(unixepoch('subsec') * 1000 AS INTEGER),'${table}',json_object(${payload}));
    END;
  `).join("\n");
}

export function captureArchiveChanges(db: DatabaseSync, tables: string[]) {
  // Reopening a store for reads must not acquire a write lock to re-register triggers.
  const installed = new Set(db.prepare(
    "SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'archive_*'",
  ).all().map(row => String(row.name)));
  if (installed.has("archive_trim") && tables.every(table =>
    installed.has(`archive_${table}_UPDATE`) &&
    (table === "important_push_market_scans" || installed.has(`archive_${table}_INSERT`)))) return;
  const sql = tables.map(table => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name));
    return archiveTriggers(table, columns);
  });
  db.exec(ARCHIVE_CHANGE_SCHEMA + sql.join("\n"));
}
