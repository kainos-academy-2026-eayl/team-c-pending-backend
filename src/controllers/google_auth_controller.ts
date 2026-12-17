import { type Request, type Response, Router } from 'express';
import { z } from 'zod';

const googleAuthRouter = Router();

const authorizationSchema = z.object({
  code: z.string().min(1).max(2048),
  codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

const linkSchema = authorizationSchema.extend({
  password: z.string().min(1),
});

googleAuthRouter.post('/auth/google', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  const parsed = authorizationSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid Google authorization response' });
    return;
  }

  const googleAuthService = req.app.locals.googleAuthService;
  if (!googleAuthService) {
    res.status(503).json({ error: 'Google sign-in is not configured' });
    return;
  }

  const result = await googleAuthService.authenticate(
    parsed.data.code,
    parsed.data.codeVerifier,
    parsed.data.nonce,
  );
  if (!result.success) {
    if (result.reason === 'email_exists') {
      res.status(409).json({
        error:
          'An account with this email already exists. Sign in with your password first.',
      });
      return;
    }

    res.status(401).json({ error: 'Google could not verify this account' });
    return;
  }

  res.status(200).json({ success: true, token: result.token });
});

googleAuthRouter.post(
  '/auth/google/link',
  async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const parsed = linkSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid Google authorization response' });
      return;
    }

    const googleAuthService = req.app.locals.googleAuthService;
    if (!googleAuthService) {
      res.status(503).json({ error: 'Google sign-in is not configured' });
      return;
    }

    const token = req.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const loginService = req.app.locals.loginService;
    const customerID = token
      ? await loginService.getCustomerIDFromToken(token)
      : null;
    if (customerID === null) {
      res.status(401).json({ error: 'Sign in again before linking Google' });
      return;
    }

    if (
      !(await loginService.reauthenticate(
        customerID,
        parsed.data.password,
        req.ip ?? 'unknown',
      ))
    ) {
      res.status(401).json({ error: 'Password confirmation failed' });
      return;
    }

    const result = await googleAuthService.link(
      customerID,
      parsed.data.code,
      parsed.data.codeVerifier,
      parsed.data.nonce,
    );
    if (!result.success) {
      const error =
        result.reason === 'invalid_identity'
          ? 'Google could not verify this account'
          : result.reason === 'identity_in_use'
            ? 'This Google account is already linked to another account'
            : 'A Google account is already linked to this account';
      res.status(result.reason === 'invalid_identity' ? 401 : 409).json({
        error,
      });
      return;
    }

    res.status(200).json({ success: true });
  },
);

export default googleAuthRouter;
