import { expect, test } from 'vitest';
import { isHighErrorRate } from '../src/monitoring/error_rate.ts';

const now = Date.parse('2026-12-01T12:00:00Z');

function requests(count) {
  return Array.from({ length: count }, () => ({
    timestamp: now - 1000,
    status: 200,
    timedOut: false,
  }));
}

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
