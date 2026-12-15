import { type Request, type Response, Router } from 'express';
import { z } from 'zod';
import { Prisma } from '../generated/prisma/client';

const registrationRouter = Router();

const registrationSchema = z.object({
  firstName: z.string().trim().min(1).max(30),
  lastName: z.string().trim().min(1).max(40),
  email: z.email(),
  password: z
    .string()
    .min(8)
    .regex(/[A-Z]/, 'Must include at least one uppercase letter')
    .regex(/[a-z]/, 'Must include at least one lowercase letter')
    .regex(/[0-9]/, 'Must include at least one number')
    .regex(/[^A-Za-z0-9]/, 'Must include at least one special character')
    .refine((password) => Buffer.byteLength(password, 'utf8') <= 72, {
      message: 'Password must be at most 72 UTF-8 bytes',
    }),
});

const emailConstraint = z.union([
  z.object({
    target: z.union([
      z.tuple([z.literal('email')]),
      z.literal('Customer_email_key'),
    ]),
  }),
  z.object({
    driverAdapterError: z.object({
      cause: z.object({
        kind: z.literal('UniqueConstraintViolation'),
        constraint: z.union([
          z.object({ index: z.literal('Customer_email_key') }),
          z.object({ fields: z.tuple([z.literal('email')]) }),
        ]),
      }),
    }),
  }),
]);

registrationRouter.post('/register', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  const result = registrationSchema.safeParse(req.body);

  if (!result.success) {
    res.status(400).json({
      error: 'Invalid registration request',
      issues: result.error.issues,
    });
    return;
  }

  const customerService = req.app.locals.customerService;
  try {
    await customerService.create(result.data);
  } catch (error) {
    if (
      !(
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' &&
        emailConstraint.safeParse(error.meta).success
      )
    ) {
      throw error;
    }
  }

  res.status(202).json({
    message: 'If registration can be completed, you can sign in.',
  });
});

export default registrationRouter;
