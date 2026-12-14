import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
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

test('audit events are emitted even when the ordinary log level is error', () => {
  const loggerUrl = new URL('../src/lib/logger.ts', import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '-e',
      `import logger, { runWithCorrelationId } from ${JSON.stringify(loggerUrl)}; runWithCorrelationId('request-1', () => logger.audit('Admin action', { action: 'product.update', actorID: 1 }));`,
    ],
    { encoding: 'utf8', env: { ...process.env, LOG_LEVEL: 'error' } },
  );
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    message: 'Admin action',
    level: 'info',
    correlationId: 'request-1',
    action: 'product.update',
    actorID: 1,
  });
});

test('logs circular and BigInt metadata without blocking telemetry', () => {
  const loggerUrl = new URL('../src/lib/logger.ts', import.meta.url).href;
  const script = `
    import logger, { setTelemetryClient } from ${JSON.stringify(loggerUrl)};
    const circular = {};
    circular.self = circular;
    setTelemetryClient({ trackTrace: () => process.stderr.write('sent\\n') });
    logger.info('circular', { circular });
    logger.info('bigint', { count: 1n });
  `;
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '-e',
      script,
    ],
    { encoding: 'utf8' },
  );

  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  const entries = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(entries).toEqual([
    expect.objectContaining({
      message: 'circular',
      circular: { self: '[Circular]' },
    }),
    expect.objectContaining({ message: 'bigint', count: '1' }),
  ]);
  expect(result.stderr.trim().split('\n')).toEqual(['sent', 'sent']);
});

test('flushes console logs when output is backlogged', async () => {
  const loggerUrl = new URL('../src/lib/logger.ts', import.meta.url).href;
  const script = `
    import logger, { flushLogger } from ${JSON.stringify(loggerUrl)};
    process.send('ready');
    for (let index = 0; index < 1500; index++) {
      logger.info('backlogged', { index, padding: 'x'.repeat(1024) });
    }
    await flushLogger();
    process.exit(0);
  `;
  const child = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--input-type=module',
      '-e',
      script,
    ],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  );
  const output = [];
  const errors = [];
  child.stdout.pause();
  child.stdout.on('data', (chunk) => output.push(chunk));
  child.stderr.on('data', (chunk) => errors.push(chunk));
  let resume;
  child.once('message', () => {
    resume = setTimeout(() => child.stdout.resume(), 250);
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15000);

  try {
    const [exitCode] = await once(child, 'close');
    expect(Buffer.concat(errors).toString()).toBe('');
    expect(exitCode).toBe(0);
    const entries = Buffer.concat(output).toString().trim().split('\n');
    expect(entries).toHaveLength(1500);
    expect(JSON.parse(entries.at(-1))).toMatchObject({
      message: 'backlogged',
      index: 1499,
    });
  } finally {
    clearTimeout(resume);
    clearTimeout(timeout);
  }
}, 20000);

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
