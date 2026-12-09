/**
 * One pool per process. Spec: B-3.8 (pool sized to the instance), D-3.8.
 */
import { Pool, type PoolClient } from "pg";

let pool: Pool | undefined;

export function getPool(): Pool {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is not set");
    pool = new Pool({
      connectionString,
      max: Number(process.env.PG_POOL_MAX ?? 10),
      // A debit holds a row lock; a stuck client must not hold it forever.
      statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS ?? 10_000),
    });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

/**
 * Run `fn` inside one database transaction, rolling back on any throw.
 * Every money posting goes through here: handoff 5 requires the debit, the
 * credit and the transaction row to commit or fail together.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
