import type { Express } from 'express';
import { z } from 'zod';
import { asyncHandler, HttpError, rateLimit } from '../http.js';
import { log } from '../logger.js';
import { generateOtp, hashOtp, normalizePhone, newTeacherId, OtpFormatError, scrubPhone, signJwt } from './index.js';
import { readTeacherIdentity } from './middleware.js';
import type { AuthContext } from './index.js';

const phoneSchema = z.object({ phone: z.string().min(8).max(20) });
const otpSchema = z.object({
  phone: z.string().min(8).max(20),
  // Exactly 6 digits — no separators, no plus signs in the code itself.
  code: z.string().regex(/^\d{6}$/),
});

const VERIFY_ERRORS: Record<string, [string, string]> = {
  invalid: ['otp_invalid', 'That code is not right. Check the message and try again.'],
  expired: ['otp_expired', 'That code has expired. Request a new one.'],
  locked: ['otp_locked', 'Too many wrong attempts. Request a new code.'],
};

function otpError(result: string): HttpError {
  const [code, message] = VERIFY_ERRORS[result] ?? VERIFY_ERRORS.invalid!;
  return new HttpError(401, code!, message!);
}

/** Server-side tenancy hook: new accounts join the default org at mint time. */
export interface AuthTenancy {
  assignDefaultOrg(teacherId: string): Promise<void>;
}

/**
 * Authentication routes (M2-C2). Mounted only when an AuthContext is provided.
 *
 * - POST /api/auth/otp/request — send a 6-digit code (per-phone cooldown +
 *   window caps in the auth store; per-IP limiter here).
 * - POST /api/auth/otp/verify — verify + issue the HS256 JWT. An unlinked
 *   phone mints a NEW pseudonymous teacher id (a `teacherId` in the request
 *   is never accepted — that would be an account-takeover hole). Existing
 *   phones resolve to their linked teacher (the recovery path). New ids are
 *   assigned the default org by the server (M2-C3) — never a client choice.
 * - POST /api/auth/link-phone — authenticated: bind a verified phone to the
 *   caller's teacher id for future recovery.
 * - GET /api/auth/me — identity echo for clients/tests.
 */
export function registerAuthRoutes(app: Express, auth: AuthContext, tenancy?: AuthTenancy): void {
  const otpSenderLimiter = rateLimit({
    windowMs: 60_000,
    max: auth.otpRequestRatePerMinute ?? 10,
    name: 'auth-otp',
  });

  app.post(
    '/api/auth/otp/request',
    otpSenderLimiter,
    asyncHandler(async (req, res) => {
      const { phone: raw } = phoneSchema.parse(req.body ?? {});
      let phone: string;
      try {
        phone = normalizePhone(raw);
      } catch (err) {
        throw new HttpError(400, 'invalid_phone', err instanceof OtpFormatError ? err.message : 'Invalid phone number.');
      }

      const code = generateOtp();
      const decision = await auth.authStore!.requestOtp(phone, hashOtp(code), Date.now());
      if (!decision.ok) {
        log.info('auth_otp_request_denied', { phone: scrubPhone(phone), reason: decision.reason });
        res.set('Retry-After', String(decision.retryAfterSeconds ?? 60));
        throw new HttpError(
          429,
          decision.reason === 'cooldown' ? 'otp_cooldown' : 'otp_rate_limited',
          decision.reason === 'cooldown'
            ? 'Please wait before requesting another code.'
            : 'Too many codes requested. Try again later.',
        );
      }
      await auth.otpTransport!.send(phone, code);
      log.info('auth_otp_requested', { phone: scrubPhone(phone) });
      res.json({ sent: true, expiresInSeconds: Math.floor(auth.authStore!.policy.ttlMs / 1000) });
    }),
  );

  app.post(
    '/api/auth/otp/verify',
    asyncHandler(async (req, res) => {
      const { phone: raw, code } = otpSchema.parse(req.body ?? {});
      let phone: string;
      try {
        phone = normalizePhone(raw);
      } catch (err) {
        throw new HttpError(400, 'invalid_phone', err instanceof OtpFormatError ? err.message : 'Invalid phone number.');
      }

      const result = await auth.authStore!.verifyOtp(phone, hashOtp(code), Date.now());
      if (result !== 'ok') {
        log.info('auth_otp_verify_failed', { phone: scrubPhone(phone), result });
        throw otpError(result);
      }

      // A verified phone resolves to its linked teacher; an unlinked phone
      // mints a NEW pseudonymous id. `teacherId` in the request is ignored.
      const existing = await auth.authStore!.resolveTeacher(phone);
      const isNew = existing === undefined;
      const teacherId = existing ?? newTeacherId();
      if (isNew) {
        await auth.authStore!.linkTeacher(phone, teacherId);
        // Tenant assignment is server-side policy, never a client choice
        // (M2-C3): new accounts join the default org.
        await tenancy?.assignDefaultOrg(teacherId);
      }
      const token = signJwt({ sub: teacherId, typ: 'abhyas-teacher' }, auth.jwtSecret!, auth.tokenTtlSeconds);
      log.info('auth_otp_verified', { phone: scrubPhone(phone), teacherId, isNew });
      res.json({ token, teacherId, isNew, expiresInSeconds: auth.tokenTtlSeconds });
    }),
  );

  app.post(
    '/api/auth/link-phone',
    asyncHandler(async (req, res) => {
      const caller = readTeacherIdentity(req, auth);
      const { phone: raw, code } = otpSchema.parse(req.body ?? {});
      let phone: string;
      try {
        phone = normalizePhone(raw);
      } catch (err) {
        throw new HttpError(400, 'invalid_phone', err instanceof OtpFormatError ? err.message : 'Invalid phone number.');
      }

      const result = await auth.authStore!.verifyOtp(phone, hashOtp(code), Date.now());
      if (result !== 'ok') {
        log.info('auth_link_failed', { phone: scrubPhone(phone), result });
        throw otpError(result);
      }
      const existing = await auth.authStore!.resolveTeacher(phone);
      if (existing !== undefined && existing !== caller) {
        throw new HttpError(409, 'phone_already_linked', 'That phone number is already linked to another account.');
      }
      await auth.authStore!.linkTeacher(phone, caller);
      log.info('auth_phone_linked', { phone: scrubPhone(phone), teacherId: caller });
      res.json({ linked: true, teacherId: caller });
    }),
  );

  app.get(
    '/api/auth/me',
    asyncHandler(async (req, res) => {
      res.json({ teacherId: readTeacherIdentity(req, auth), mode: auth.mode });
    }),
  );
}
