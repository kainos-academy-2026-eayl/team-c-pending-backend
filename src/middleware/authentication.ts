import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AuthorizationError } from '../services/authorization_service';

export const requireAuthentication: RequestHandler = async (req, res, next) => {
  const token = req.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) {
    res.status(401).json({ error: 'A Bearer token is required' });
    return;
  }
  const customerID =
    await req.app.locals.loginService.getCustomerIDFromToken(token);
  if (!customerID) {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }
  res.locals.customerID = customerID;
  next();
};

export const authorizationErrorHandler: ErrorRequestHandler = (
  error,
  _req,
  res,
  next,
) => {
  if (error instanceof AuthorizationError) {
    res.status(403).json({ error: error.message });
    return;
  }
  next(error);
};
