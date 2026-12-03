interface RequestRecord {
  timestamp: number;
  status: number | null;
  timedOut: boolean;
}

const requestLog: RequestRecord[] = [];

export function logRequest(status: number): void {
  requestLog.push({
    timestamp: Date.now(),
    status,
    timedOut: false,
  });
  if (requestLog.length > 20) {
    requestLog.shift();
  }
}

export function getRecentRequests(): RequestRecord[] {
  const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
  return requestLog.filter((r) => r.timestamp > fiveMinutesAgo);
}
