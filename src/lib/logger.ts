import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import type { TelemetryClient } from 'applicationinsights';
import { v4 as uuidv4 } from 'uuid';
import winston from 'winston';

const correlationContext = new AsyncLocalStorage<string>();
let telemetryClient: Pick<TelemetryClient, 'trackTrace'> | undefined;

type LogLevel =
  | 'error'
  | 'warn'
  | 'info'
  | 'http'
  | 'verbose'
  | 'debug'
  | 'silly';

const severityByLevel: Record<LogLevel, string> = {
  error: 'Error',
  warn: 'Warning',
  info: 'Information',
  http: 'Information',
  verbose: 'Verbose',
  debug: 'Verbose',
  silly: 'Verbose',
};

export function getCorrelationId(): string {
  return correlationContext.getStore() ?? 'no-correlation-id';
}

export function runWithCorrelationId<T>(id: string, callback: () => T): T {
  return correlationContext.run(id, callback);
}

export function generateCorrelationId(): string {
  return uuidv4();
}

export function setTelemetryClient(
  client: Pick<TelemetryClient, 'trackTrace'>,
): void {
  telemetryClient = client;
}

const jsonFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.json(),
);

const winstonLogger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: jsonFormat,
  defaultMeta: { service: 'team-c-pending-backend' },
  transports: [new winston.transports.Console()],
});

const auditLogger = winston.createLogger({
  level: 'info',
  format: jsonFormat,
  defaultMeta: { service: 'team-c-pending-backend' },
  transports: [new winston.transports.Console()],
});

export async function flushLogger(): Promise<void> {
  await Promise.all(
    [winstonLogger, auditLogger].map(async (instance) => {
      const finished = once(instance, 'finish');
      instance.end();
      await finished;
    }),
  );

  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) =>
        new Promise<void>((resolve, reject) => {
          stream.write('', (error) => {
            if (error) reject(error);
            else resolve();
          });
        }),
    ),
  );
}

function writeLog(
  level: LogLevel,
  message: string,
  metadata: Record<string, unknown> = {},
  target = winstonLogger,
): void {
  if (!target.isLevelEnabled(level)) return;

  const properties = {
    ...metadata,
    service: 'team-c-pending-backend',
    correlationId: getCorrelationId(),
    level,
  };
  target.log({ ...properties, message });

  if (telemetryClient) {
    try {
      telemetryClient.trackTrace({
        message,
        severity: severityByLevel[level],
        properties,
      });
    } catch (error) {
      console.error('Failed to send logs to Application Insights:', error);
    }
  }
}

export const logger = {
  audit: (message: string, metadata?: Record<string, unknown>) =>
    writeLog('info', message, metadata, auditLogger),
  error: (message: string, metadata?: Record<string, unknown>) =>
    writeLog('error', message, metadata),
  warn: (message: string, metadata?: Record<string, unknown>) =>
    writeLog('warn', message, metadata),
  info: (message: string, metadata?: Record<string, unknown>) =>
    writeLog('info', message, metadata),
  http: (message: string, metadata?: Record<string, unknown>) =>
    writeLog('http', message, metadata),
  verbose: (message: string, metadata?: Record<string, unknown>) =>
    writeLog('verbose', message, metadata),
  debug: (message: string, metadata?: Record<string, unknown>) =>
    writeLog('debug', message, metadata),
  silly: (message: string, metadata?: Record<string, unknown>) =>
    writeLog('silly', message, metadata),
};

export default logger;
