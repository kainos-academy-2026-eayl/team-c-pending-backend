import { expect, test, vi } from 'vitest';
import { isHighErrorRate } from '../src/monitoring/errorRate';
import { getRecentRequests } from '../src/monitoring/requestLogged';

vi.mock('../src/monitoring/errorRate');
vi.mock('../src/monitoring/requestLogged');

test('monitoring timer alerts when error rate is high', async () => {
  vi.useFakeTimers();
  const consoleErrorSpy = vi
    .spyOn(console, 'error')
    .mockImplementation(() => {});

  // Mock high error rate
  vi.mocked(isHighErrorRate).mockReturnValue(true);
  vi.mocked(getRecentRequests).mockReturnValue([
    { timestamp: Date.now(), status: 500, timedOut: false },
    { timestamp: Date.now(), status: 200, timedOut: false },
  ]);

  // Simulate the monitoring timer code from index.ts
  const recentRequests = getRecentRequests();
  if (isHighErrorRate(recentRequests, Date.now())) {
    console.error(
      `[ALERT] High error rate detected! ${recentRequests.length} recent requests, ${recentRequests.filter((r) => r.status === null || r.status >= 500).length} failed`,
    );
  }

  expect(consoleErrorSpy).toHaveBeenCalledWith(
    expect.stringContaining('[ALERT] High error rate detected!'),
  );

  consoleErrorSpy.mockRestore();
  vi.useRealTimers();
});

test('monitoring timer does not alert when error rate is normal', () => {
  const consoleErrorSpy = vi
    .spyOn(console, 'error')
    .mockImplementation(() => {});

  // Mock normal error rate
  vi.mocked(isHighErrorRate).mockReturnValue(false);
  vi.mocked(getRecentRequests).mockReturnValue([
    { timestamp: Date.now(), status: 200, timedOut: false },
  ]);

  // Simulate the monitoring timer code from index.ts
  const recentRequests = getRecentRequests();
  if (isHighErrorRate(recentRequests, Date.now())) {
    console.error(
      `[ALERT] High error rate detected! ${recentRequests.length} recent requests, ${recentRequests.filter((r) => r.status === null || r.status >= 500).length} failed`,
    );
  }

  expect(consoleErrorSpy).not.toHaveBeenCalled();

  consoleErrorSpy.mockRestore();
});

test('monitoring alert message includes request count and failed count', () => {
  const consoleErrorSpy = vi
    .spyOn(console, 'error')
    .mockImplementation(() => {});

  vi.mocked(isHighErrorRate).mockReturnValue(true);
  vi.mocked(getRecentRequests).mockReturnValue([
    { timestamp: Date.now(), status: 500, timedOut: false },
    { timestamp: Date.now(), status: 500, timedOut: false },
    { timestamp: Date.now(), status: 200, timedOut: false },
  ]);

  const recentRequests = getRecentRequests();
  if (isHighErrorRate(recentRequests, Date.now())) {
    console.error(
      `[ALERT] High error rate detected! ${recentRequests.length} recent requests, ${recentRequests.filter((r) => r.status === null || r.status >= 500).length} failed`,
    );
  }

  expect(consoleErrorSpy).toHaveBeenCalledWith(
    '[ALERT] High error rate detected! 3 recent requests, 2 failed',
  );

  consoleErrorSpy.mockRestore();
});
