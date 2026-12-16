import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import pg from 'pg';
import { expect, test } from 'vitest';

const adminUrl = process.env.TEST_SEED_DATABASE_URL;
const image = process.env.TEST_SEED_IMAGE;
const postgresContainer = process.env.TEST_SEED_POSTGRES_CONTAINER;
const run = promisify(execFile);
const docker = (...args) => run('docker', args);

test.skipIf(!adminUrl || !image || !postgresContainer)(
  'container startup seeds once, fails safely, and retries',
  async () => {
    const url = new URL(adminUrl);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('TEST_SEED_DATABASE_URL must point to local PostgreSQL');
    }
    const suffix = randomUUID().replaceAll('-', '');
    const database = `seed_test_${suffix}`;
    const names = [0, 1, 2].map((n) => `seed-test-${suffix}-${n}`);
    const admin = new pg.Pool({ connectionString: adminUrl });
    const createdContainers = [];
    let created = false;
    let db;
    try {
      await admin.query(`CREATE DATABASE "${database}"`);
      created = true;
      url.pathname = `/${database}`;
      db = new pg.Pool({ connectionString: url.toString() });
      url.hostname = '127.0.0.1';
      url.port = '5432';
      const start = async (name, port, seed) => {
        await docker(
          'run',
          '-d',
          '--name',
          name,
          '--network',
          `container:${postgresContainer}`,
          '-e',
          `DATABASE_URL=${url}`,
          '-e',
          'JWT_SECRET=seed-test-only',
          '-e',
          `PORT=${port}`,
          '-e',
          `SEED_PRODUCTS_ON_START=${seed}`,
          image,
        );
        createdContainers.push(name);
      };
      const waitForServer = async (name, starts = 1) => {
        for (let attempt = 0; attempt < 60; attempt++) {
          const { stdout } = await docker('logs', name);
          if (stdout.split('Listening on').length - 1 >= starts) return;
          const status = await docker(
            'inspect',
            '-f',
            '{{.State.Running}}',
            name,
          );
          if (status.stdout.trim() !== 'true') {
            throw new Error(
              `Container ${name} stopped before startup: ${stdout}`,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        throw new Error(`Container ${name} did not start in time`);
      };

      await start(names[0], 33331, 'false');
      await waitForServer(names[0]);
      let result = await db.query(
        'SELECT COUNT(*)::int AS count FROM "Product"',
      );
      expect(result.rows[0].count).toBe(0);
      await db.query(`
        CREATE FUNCTION reject_test_shovel() RETURNS trigger AS $$
        BEGIN
          IF NEW."seedKey" = 'shovel' THEN RAISE EXCEPTION 'injected seed failure'; END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER reject_test_shovel BEFORE INSERT ON "Product"
        FOR EACH ROW EXECUTE FUNCTION reject_test_shovel();
      `);
      await expect(
        docker(
          'run',
          '--rm',
          '--network',
          `container:${postgresContainer}`,
          '-e',
          `DATABASE_URL=${url}`,
          '-e',
          'SEED_PRODUCTS_ON_START=true',
          image,
        ),
      ).rejects.toThrow();
      result = await db.query('SELECT COUNT(*)::int AS count FROM "Product"');
      expect(result.rows[0].count).toBe(0);
      await db.query('DROP TRIGGER reject_test_shovel ON "Product"');
      await start(names[1], 33332, 'true');
      await start(names[2], 33333, 'true');
      await Promise.all([waitForServer(names[1]), waitForServer(names[2])]);
      result = await db.query(
        'SELECT COUNT(*)::int AS count, COUNT(DISTINCT "seedKey")::int AS keys FROM "Product"',
      );
      expect(result.rows[0]).toEqual({ count: 12, keys: 12 });
      await db.query('UPDATE "Product" SET price = 42 WHERE "seedKey" = $1', [
        'shovel',
      ]);
      await docker('restart', names[1]);
      await waitForServer(names[1], 2);
      result = await db.query(
        'SELECT price FROM "Product" WHERE "seedKey" = $1',
        ['shovel'],
      );
      expect(result.rows[0].price).toBe(42);
    } finally {
      if (createdContainers.length)
        await docker('rm', '-f', ...createdContainers);
      if (db) await db.end();
      if (created)
        await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.end();
    }
  },
  120000,
);
