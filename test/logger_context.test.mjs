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
