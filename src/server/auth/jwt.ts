import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * Minimal HS256 JWT — dependency-free by design (the same principle as the
 * M1 security headers). Exactly one algorithm is accepted: a token whose
 * header claims anything other than HS256 is rejected before any signature
 * comparison, so `alg: none` and algorithm-confusion tricks cannot pass.
 */

export interface JwtClaims {
  /** Pseudonymous teacher id the token authorises. */
  sub: string;
  /** Token type — lets us reject tokens minted for other purposes later. */
  typ: 'abhyas-teacher';
  /** Unique token id — makes re-issued tokens distinct and revocation lists possible. */
  jti: string;
  iat: number;
  exp: number;
}

const SIGNING_ALG = 'HS256';

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function hmac(data: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(data).digest();
}

export class JwtError extends Error {
  constructor(
    message: string,
    readonly code: 'malformed' | 'bad_algorithm' | 'bad_signature' | 'expired',
  ) {
    super(message);
  }
}

export function signJwt(
  claims: Pick<JwtClaims, 'sub' | 'typ'>,
  secret: string,
  ttlSeconds: number,
  now: number = Math.floor(Date.now() / 1000),
): string {
  const header = { alg: SIGNING_ALG, typ: 'JWT' };
  const payload: JwtClaims = {
    ...claims,
    jti: randomUUID(),
    iat: now,
    exp: now + Math.max(60, Math.floor(ttlSeconds)),
  };
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const signature = hmac(`${head}.${body}`, secret).toString('base64url');
  return `${head}.${body}.${signature}`;
}

/** Verify strictly. Throws JwtError with a stable code for any failure. */
export function verifyJwt(token: string, secret: string, now: number = Math.floor(Date.now() / 1000)): JwtClaims {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    throw new JwtError('malformed token', 'malformed');
  }
  const [head, body, sig] = parts as [string, string, string];

  let header: { alg?: string };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new JwtError('malformed token', 'malformed');
  }
  if (header.alg !== SIGNING_ALG) {
    throw new JwtError('algorithm not allowed', 'bad_algorithm');
  }

  const expected = hmac(`${head}.${body}`, secret);
  let given: Buffer;
  try {
    given = Buffer.from(sig, 'base64url');
  } catch {
    throw new JwtError('malformed token', 'malformed');
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new JwtError('bad signature', 'bad_signature');
  }

  const { sub, typ, iat, exp, jti } = payload as Record<string, unknown>;
  if (typeof sub !== 'string' || sub.length === 0 || typ !== 'abhyas-teacher') {
    throw new JwtError('malformed claims', 'malformed');
  }
  if (typeof exp !== 'number' || typeof iat !== 'number' || typeof jti !== 'string') {
    throw new JwtError('malformed claims', 'malformed');
  }
  if (exp <= now) {
    throw new JwtError('token expired', 'expired');
  }
  return { sub, typ, jti, iat, exp };
}

/** Mint the pseudonymous teacher id used as the JWT subject on first verify. */
export function newTeacherId(): string {
  return `t_${randomUUID()}`;
}
