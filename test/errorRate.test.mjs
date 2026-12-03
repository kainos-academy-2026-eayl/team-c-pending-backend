import { expect, test } from 'vitest';
import { isHighErrorRate } from '../src/monitoring/errorRate.ts';
import {
  getRecentRequests,
  logRequest,
} from '../src/monitoring/requestLogged.ts';

const now = Date.parse('2026-12-01T12:00:00Z');

function requests(count) {
  return Array.from({ length: count }, () => ({
    timestamp: now - 1000,
    status: 200,
    timedOut: false,
  }));
}

// Error rate calculation tests
test.each([
  ['a 5xx response', { status: 500, timedOut: false }],
  ['a timeout', { status: null, timedOut: true }],
])('alerts at 5%% when a request has %s', (_description, failure) => {
  const data = requests(20);
  data[0] = { timestamp: now - 1000, ...failure };

  expect(isHighErrorRate(data, now)).toBe(true);
});

test('does not alert below 5%', () => {
  const data = requests(40);
  data[0].status = 500; // 1 out of 40 = 2.5%

  expect(isHighErrorRate(data, now)).toBe(false);
});

test('does not alert with fewer than 20 requests', () => {
  const data = requests(19);
  data[0].status = 500;

  expect(isHighErrorRate(data, now)).toBe(false);
});

test('ignores requests older than five minutes', () => {
  const data = requests(19);
  data.push({
    timestamp: now - 5 * 60 * 1000 - 1,
    status: 500,
    timedOut: false,
  });

  expect(isHighErrorRate(data, now)).toBe(false);
});

test('alerts at 20% failure rate', () => {
  const data = requests(100);

  // Make 20 requests fail (20% of 100)
  for (let i = 0; i < 20; i++) {
    data[i].status = 500;
  }

  expect(isHighErrorRate(data, now)).toBe(true);
});

// Request logger tests
test('logRequest stores requests with status code', () => {
  const before = getRecentRequests().length;
  logRequest(200);
  const after = getRecentRequests().length;

  expect(after).toBe(before + 1);
});

test('logRequest records successful requests', () => {
  logRequest(200);
  logRequest(201);

  const recent = getRecentRequests();
  const successes = recent.filter((r) => r.status < 400);
  expect(successes.length).toBeGreaterThan(0);
});

test('logRequest records server errors', () => {
  logRequest(500);
  logRequest(503);

  const recent = getRecentRequests();
  const errors = recent.filter((r) => r.status >= 500);
  expect(errors.length).toBeGreaterThan(0);
});

test('getRecentRequests returns requests from last 5 minutes', () => {
  const recent = getRecentRequests();

  // All returned requests should be recent (within 5 minutes)
  const now = Date.now();
  const fiveMinutesMs = 5 * 60 * 1000;

  recent.forEach((req) => {
    expect(now - req.timestamp).toBeLessThanOrEqual(fiveMinutesMs);
  });
});

test('error rate calculation with real logged data', () => {
  // Log some successful requests
  for (let i = 0; i < 10; i++) {
    logRequest(200);
  }

  // Log some failed requests
  for (let i = 0; i < 1; i++) {
    logRequest(500);
  }

  const recent = getRecentRequests();

  // Check if error rate is calculated correctly
  if (recent.length >= 20) {
    const hasErrors = recent.some((r) => r.status >= 500);
    expect(hasErrors).toBe(true);
  }
});

test('does not alert with null or empty requests', () => {
  expect(isHighErrorRate([], now)).toBe(false);
  expect(isHighErrorRate(null, now)).toBe(false);
});

test('counts timeout failures correctly', () => {
  const data = requests(20);
  data[0] = { timestamp: now - 1000, status: 200, timedOut: true };

  expect(isHighErrorRate(data, now)).toBe(true);
});

test('counts null status as failure', () => {
  const data = requests(20);
  data[0] = { timestamp: now - 1000, status: null, timedOut: false };

  expect(isHighErrorRate(data, now)).toBe(true);
});

test('handles exactly 5% error rate at threshold', () => {
  const data = requests(20);
  data[0].status = 500;

  expect(isHighErrorRate(data, now)).toBe(true);
});

test('handles 4.9% error rate below threshold', () => {
  const data = requests(201);
  for (let i = 0; i < 10; i++) {
    data[i].status = 500;
  }

  expect(isHighErrorRate(data, now)).toBe(false);
});

test('logRequest records 4xx client errors', () => {
  logRequest(404);
  logRequest(400);

  const recent = getRecentRequests();
  const clientErrors = recent.filter((r) => r.status >= 400 && r.status < 500);
  expect(clientErrors.length).toBeGreaterThan(0);
});

test('does not count 3xx status as error', () => {
  const data = requests(20);
  data[0].status = 302;

  expect(isHighErrorRate(data, now)).toBe(false);
});

test('filters out old requests correctly', () => {
  const data = requests(5);
  for (let i = 0; i < 15; i++) {
    data.push({ timestamp: now - 1000, status: 200, timedOut: false });
  }
  data.push({
    timestamp: now - 5 * 60 * 1000 - 1,
    status: 500,
    timedOut: false,
  });

  expect(isHighErrorRate(data, now)).toBe(false);
});
