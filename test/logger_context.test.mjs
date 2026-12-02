import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { expect, test, vi } from 'vitest';

const captured = vi.hoisted(() => []);

vi.mock('winston', async (importOriginal) => {
  const { default: winston } = await importOriginal();
  return {
    default: {
      ...winston,
      createLogger(options) {
        const instance = winston.createLogger(options);
        instance.clear();
        const transport = new winston.transports.Stream({
          stream: new Writable({
            objectMode: true,
            write(_entry, _encoding, callback) {
              callback();
            },
          }),
        });
        transport.log = (info, callback) => {
          captured.push(info);
          setTimeout(callback, 1);
        };
        instance.add(transport);
        return instance;
      },
    },
  };
});

import logger, { runWithCorrelationId } from '../src/lib/logger.ts';

test('writes structured logs to the console without creating log files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'backend-logging-'));
  try {
    const loggerUrl = new URL('../src/lib/logger.ts', import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        '--input-type=module',
        '-e',
        `import logger from ${JSON.stringify(loggerUrl)}; logger.info('console test');`,
      ],
      { cwd: directory, encoding: 'utf8' },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      level: 'info',
      message: 'console test',
    });
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('preserves correlation IDs when the log transport is backlogged', async () => {
  for (let index = 0; index < 100; index++) {
    const id = `request-${index}`;
    runWithCorrelationId(id, () => logger.info('message', { expectedId: id }));
  }

  await vi.waitFor(() => expect(captured).toHaveLength(100));
  for (const entry of captured) {
    expect(entry.correlationId).toBe(entry.expectedId);
  }
});
