import appInsights from 'applicationinsights';
import { setTelemetryClient } from './logger';

let activeClient: typeof appInsights.defaultClient | undefined;

export function initializeApplicationInsights(): void {
  const connectionString = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;

  if (!connectionString) {
    console.warn(
      'WARNING: APPLICATIONINSIGHTS_CONNECTION_STRING not set. Application Insights disabled.',
    );
    return;
  }

  try {
    appInsights
      .setup(connectionString)
      .setAutoCollectConsole(false, false)
      .setAutoCollectExceptions(true);

    const client = appInsights.defaultClient;
    client.commonProperties = {
      service: 'team-c-pending-backend',
      environment: process.env.NODE_ENV || 'development',
    };

    appInsights.start();

    setTelemetryClient(client);
    activeClient = client;

    console.log('Application Insights initialized successfully');
  } catch (error) {
    console.error('Failed to initialize Application Insights:', error);
  }
}

export async function flushApplicationInsights(): Promise<void> {
  if (!activeClient) return;

  await activeClient.flush();
}
