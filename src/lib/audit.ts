import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';
import { AuthorizationError } from '../services/authorization_service';
import logger from './logger';

type AuditAction =
  | 'customer.list'
  | 'customer.read'
  | 'customer.create'
  | 'customer.update'
  | 'customer.delete'
  | 'product.list'
  | 'product.create'
  | 'product.update'
  | 'product.delete'
  | 'order.list';

export type AuditEvent = {
  action: AuditAction;
  actorID?: number;
  targetID?: number;
};

const requestAudit = new AsyncLocalStorage<{
  action: AuditAction;
  logged: boolean;
}>();

function logAudit(
  event: AuditEvent,
  outcome: 'success' | 'denied' | 'failure',
  statusCode?: number,
): void {
  logger.audit('Admin action', {
    eventType: 'admin_audit',
    ...event,
    outcome,
    ...(statusCode === undefined ? {} : { statusCode }),
  });
}

export async function auditAdminAction<T>(
  event: AuditEvent,
  operation: () => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await operation();
  } catch (error) {
    logAudit(event, error instanceof AuthorizationError ? 'denied' : 'failure');
    const request = requestAudit.getStore();
    if (request?.action === event.action) request.logged = true;
    throw error;
  }
  logAudit(event, result === null ? 'failure' : 'success');
  const request = requestAudit.getStore();
  if (request?.action === event.action) request.logged = true;
  return result;
}

export function auditRequest(
  action: AuditAction,
  targetParam?: string,
  ownerAllowed = false,
): RequestHandler {
  return (req, res, next) => {
    const state = { action, logged: false };
    const rawTarget = targetParam ? req.params[targetParam] : undefined;
    const parsedTarget =
      typeof rawTarget === 'string' ? Number(rawTarget) : NaN;
    const targetID =
      typeof rawTarget === 'string' &&
      rawTarget.trim() !== '' &&
      Number.isSafeInteger(parsedTarget) &&
      parsedTarget > 0
        ? parsedTarget
        : undefined;
    res.once('finish', () => {
      if (state.logged || res.statusCode < 400) return;
      const actorID: number | undefined = res.locals.customerID;
      if (
        ownerAllowed &&
        (actorID === undefined ||
          targetID === undefined ||
          actorID === targetID)
      ) {
        return;
      }
      logAudit(
        { action, actorID, targetID },
        res.statusCode === 401 || res.statusCode === 403 ? 'denied' : 'failure',
        res.statusCode,
      );
    });
    requestAudit.run(state, next);
  };
}
