import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { loadCatalogue } from '../src/domain/catalogue-file.js';
import { seedCatalogue } from '../src/services/catalogue.js';

export const TEST_DATABASE_URL = 'file:./test.db?connection_limit=1';

/** Fresh test database (prisma/test.db) with the real catalogue, built once per run. */
export default async function setup(): Promise<void> {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dbFile = fileURLToPath(new URL('../prisma/test.db', import.meta.url));
  rmSync(dbFile, { force: true });
  rmSync(`${dbFile}-journal`, { force: true });
  const env = { ...process.env, DATABASE_URL: TEST_DATABASE_URL };
  execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['prisma', 'migrate', 'deploy'], { cwd: root, env, stdio: 'pipe', shell: process.platform === 'win32' });
  const db = new PrismaClient({ datasourceUrl: TEST_DATABASE_URL });
  try {
    await seedCatalogue(db, loadCatalogue());
  } finally {
    await db.$disconnect();
  }
}
