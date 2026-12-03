// Shape of a single request record: when it happened, what status it got, whether it timed out
interface RequestRecord {
  timestamp: number; // When the request was made (milliseconds since epoch)
  status: number | null; // HTTP status code (200, 500, etc.) or null if timed out
  timedOut: boolean; // Whether this request exceeded the timeout limit
}

// Checks if the error rate is too high (5% or more) in the last 5 minutes
export function isHighErrorRate(
  requests: RequestRecord[],
  now: number,
): boolean {
  //validate input
  if (!requests || requests.length === 0) {
    return false;
  }
  // Convert 5 minutes to milliseconds for comparison
  const fiveMinutesMs = 5 * 60 * 1000;

  // Keep only requests from the last 5 minutes; discard older ones
  const recent = requests.filter((req) => now - req.timestamp <= fiveMinutesMs);

  // Need at least 20 recent requests to make a reliable decision
  if (recent.length < 20) {
    return false;
  }

  // Count how many requests failed: status 500+ means server error, null means timeout
  const failures = recent.filter(
    (req) => req.status === null || req.status >= 500 || req.timedOut,
  ).length;

  // Calculate what percentage of requests failed
  const errorRate = failures / recent.length;

  // Alert if 5% or more of requests failed
  return errorRate >= 0.05;
}
