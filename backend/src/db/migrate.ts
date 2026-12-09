/**
 * Forward-only migration runner (B-1.12 / D-3.7). Applied files are recorded,
 * so a re-run is a no-op. There are no down-migrations: a rollback must be
 * forward-compatible with the previous application version (D-5.10).
 */
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { closePool, getPool } from "./pool.ts";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

export async function migrate(): Promise<string[]> {
  const pool = getPool();
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename   text PRIMARY KEY,
    checksum   text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);

  const { rows } = await pool.query<{ filename: string; checksum: string }>(
    `SELECT filename, checksum FROM schema_migrations`);
  const applied = new Map(rows.map((r) => [r.filename, r.checksum]));
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
  const ran: string[] = [];

  for (const filename of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, filename), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const seen = applied.get(filename);

    if (seen === checksum) continue;
    if (seen && seen !== checksum) {
      throw new Error(
        `migration ${filename} changed after it was applied. Migrations are ` +
        `immutable once run -- add a new file instead (B-1.12).`);
    }

    const client = await pool.connect();
    try {
      // Each file manages its own BEGIN/COMMIT where it needs one.
      await client.query(sql);
      await client.query(
        `INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)`,
        [filename, checksum]);
      ran.push(filename);
    } finally {
      client.release();
    }
  }
  return ran;
}

if (import.meta.filename === process.argv[1]) {
  try {
    const ran = await migrate();
    console.log(ran.length ? `applied: ${ran.join(", ")}` : "already up to date");
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
