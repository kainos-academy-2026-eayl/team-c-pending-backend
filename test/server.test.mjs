import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../src/app';
import { flushApplicationInsights } from '../src/lib/app_insights';
import { flushLogger } from '../src/lib/logger';
import 'dotenv/config';

vi.mock('../src/app', () => ({ createApp: vi.fn() }));
vi.mock('../src/lib/app_insights', () => ({
  initializeApplicationInsights: vi.fn(),
  flushApplicationInsights: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/lib/logger', () => ({
  flushLogger: vi.fn().mockResolvedValue(undefined),
}));

describe('server startup', () => {
  let listen;
  let close;
  let signalHandlers;

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('PORT', '3000');
    signalHandlers = new Map();
    vi.spyOn(process, 'on').mockImplementation((signal, handler) => {
      signalHandlers.set(signal, handler);
      return process;
    });
    vi.spyOn(process, 'exit').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    close = vi.fn((callback) => callback());
    listen = vi.fn((_port, _host, callback) => {
      callback();
      return { close };
    });
    vi.mocked(createApp).mockReturnValue({ listen });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  test.each(['0', '3000', '65535'])(
    'listens on valid port %s',
    async (port) => {
      vi.stubEnv('PORT', port);
      await import('../src/index.ts');

      expect(listen).toHaveBeenCalledWith(
        Number(port),
        '0.0.0.0',
        expect.any(Function),
      );
      expect(console.log).toHaveBeenCalledWith(
        `Listening on http://0.0.0.0:${port}`,
      );
    },
  );

  test('rejects a missing port', async () => {
    vi.stubEnv('PORT', undefined);

    await expect(import('../src/index.ts')).rejects.toThrow(
      'PORT environment variable is not set',
    );
    expect(listen).not.toHaveBeenCalled();
  });

  test.each(['abc', '-1', '65536', '1.5'])(
    'rejects invalid port %s',
    async (port) => {
      vi.stubEnv('PORT', port);

      await expect(import('../src/index.ts')).rejects.toThrow(
        `Invalid PORT: ${port}`,
      );
      expect(listen).not.toHaveBeenCalled();
    },
  );

  test.each(['SIGINT', 'SIGTERM'])(
    'closes the server on %s',
    async (signal) => {
      await import('../src/index.ts');
      signalHandlers.get(signal)();

      expect(close).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(0));
      expect(flushApplicationInsights).toHaveBeenCalledOnce();
      expect(flushLogger).toHaveBeenCalledOnce();
    },
  );

  test('waits for telemetry and console logs before exiting', async () => {
    let finishTelemetry;
    let finishLogs;
    vi.mocked(flushApplicationInsights).mockReturnValueOnce(
      new Promise((resolve) => {
        finishTelemetry = resolve;
      }),
    );
    vi.mocked(flushLogger).mockReturnValueOnce(
      new Promise((resolve) => {
        finishLogs = resolve;
      }),
    );
    await import('../src/index.ts');

    signalHandlers.get('SIGTERM')();
    expect(process.exit).not.toHaveBeenCalled();
    expect(flushLogger).not.toHaveBeenCalled();

    finishTelemetry();
    await vi.waitFor(() => expect(flushLogger).toHaveBeenCalledOnce());
    expect(process.exit).not.toHaveBeenCalled();

    finishLogs();
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(0));
  });

  test('reports telemetry flush failures on shutdown', async () => {
    const error = new Error('flush failed');
    vi.mocked(flushApplicationInsights).mockRejectedValueOnce(error);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../src/index.ts');

    signalHandlers.get('SIGTERM')();

    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1));
    expect(console.error).toHaveBeenCalledWith(
      'Failed to flush Application Insights:',
      error,
    );
    expect(flushLogger).toHaveBeenCalledOnce();
  });

  test('reports logger flush failures on shutdown', async () => {
    const error = new Error('logger flush failed');
    vi.mocked(flushLogger).mockRejectedValueOnce(error);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../src/index.ts');

    signalHandlers.get('SIGTERM')();

    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(1));
    expect(console.error).toHaveBeenCalledWith(
      'Failed to flush logger:',
      error,
    );
  });

  test('ignores repeated shutdown signals', async () => {
    await import('../src/index.ts');

    signalHandlers.get('SIGTERM')();
    signalHandlers.get('SIGINT')();

    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(0));
    expect(close).toHaveBeenCalledOnce();
    expect(flushLogger).toHaveBeenCalledOnce();
  });
});
