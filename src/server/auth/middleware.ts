import type { Request } from 'express';
import { HttpError } from '../http.js';
import { verifyJwt, type AuthContext } from './index.js';

/**
 * Identity + ownership for the API (M2-C2).
 *
 * - uuid mode: the `x-teacher-id` header is the credential (V0 behaviour,
 *   unchanged — the offline/recovery tier).
 * - otp mode: `Authorization: Bearer <HS256 JWT>`; the token subject is the
 *   only source of identity — client-supplied teacher ids are ignored, and
 *   every teacher-scoped route must match the subject (403 otherwise).
 */

function bearerSubject(req: Request, auth: AuthContext): string {
  const header = req.header('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    throw new HttpError(401, 'missing_token', 'Missing bearer token. Sign in with your phone number.');
  }
  try {
    return verifyJwt(match[1]!, auth.jwtSecret!).sub;
  } catch (err) {
    if ((err as { code?: string }).code === 'expired') {
      throw new HttpError(401, 'expired_token', 'Your session expired. Sign in again with your phone number.');
    }
    throw new HttpError(401, 'invalid_token', 'Invalid session token. Sign in again with your phone number.');
  }
}

/** Teacher id for the caller (sessions/sync routes; no :teacherId param). */
export function readTeacherIdentity(req: Request, auth: AuthContext): string {
  if (auth.mode === 'uuid') {
    const header = req.header('x-teacher-id');
    if (!header) {
      throw new HttpError(401, 'missing_teacher', 'Missing x-teacher-id header.');
    }
    return header;
  }
  return bearerSubject(req, auth);
}

/**
 * Ownership gate for `/api/teachers/:teacherId/*` routes: in otp mode the
 * requested teacher must BE the token's subject — cross-account access is a
 * 403 even for ids that exist. uuid mode keeps V0 semantics unchanged.
 */
export function assertTeacherOwnership(req: Request, auth: AuthContext, teacherId: string): void {
  if (auth.mode !== 'otp') return;
  if (bearerSubject(req, auth) !== teacherId) {
    throw new HttpError(403, 'forbidden_teacher', 'This account belongs to a different sign-in.');
  }
}
