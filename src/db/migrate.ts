import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import type { Logger } from 'pino';

// Resolves to <project>/migrations from both src/db (tsx) and dist/db (compiled).
const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '../../migrations');

// Arbitrary constant shared by every instance, so concurrent boots serialize
// on the migration step instead of racing to apply the same file.
const MIGRATION_LOCK_ID = 727_001;

const MIGRATION_FILE = /^\d{3,}_[\w-]+\.sql$/;

interface AppliedMigration {
  name: string;
  checksum: string;
}

export async function runMigrations(pool: Pool, log: Logger): Promise<void> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => MIGRATION_FILE.test(f)).sort();

  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          name       TEXT        PRIMARY KEY,
          checksum   TEXT        NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      const { rows } = await client.query<AppliedMigration>(
        'SELECT name, checksum FROM schema_migrations',
      );
      const applied = new Map(rows.map((r) => [r.name, r.checksum]));

      for (const file of files) {
        const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
        // Hash with normalized line endings so a CRLF checkout (Windows autocrlf)
        // doesn't look like an edit to an already-applied migration.
        const checksum = createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
        const previous = applied.get(file);

        if (previous !== undefined) {
          if (previous !== checksum) {
            throw new Error(
              `Migration ${file} was modified after it was applied. ` +
                'Add a new migration instead of editing an applied one.',
            );
          }
          continue;
        }

        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
            file,
            checksum,
          ]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`Migration ${file} failed`, { cause: err });
        }
        log.info({ migration: file }, 'applied migration');
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
    }
  } finally {
    client.release();
  }
}
