import type { NextFunction, Request, Response } from 'express';
import logger, {
  generateCorrelationId,
  runWithCorrelationId,
} from '../lib/logger';

export function correlationIdMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const incomingCorrelationId = req.get('X-Correlation-ID');
  const correlationId = incomingCorrelationId || generateCorrelationId();
  res.set('X-Correlation-ID', correlationId);

  runWithCorrelationId(correlationId, () => {
    logger.info(`${req.method} ${req.path}`, {
      method: req.method,
      path: req.path,
      ip: req.ip,
    });
    next();
  });
}
