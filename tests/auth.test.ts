import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getContentPack } from '../src/content/index.js';
import { createApp } from '../src/server/app.js';
import {
  hashOtp,
  JsonAuthStore,
  normalizePhone,
  signJwt,
  verifyJwt,
  type AuthContext,
  type OtpPolicy,
} from '../src/server/auth/index.js';
import type { OtpTransport } from '../src/server/auth/otp.js';
import { MockClient } from '../src/llm/mock/index.js';
import { Store } from '../src/server/store.js';

/**
 * M2-C2 authentication: phone-OTP → JWT behind AUTH_MODE=otp, with ownership
 * checks on every sensitive route. uuid mode's behaviour is covered by the
 * existing suites (it must remain untouched).
 *
 * Tests inject a capture transport so codes never depend on console output,
 * and drive the auth store directly where clock manipulation is needed.
 */

const JWT_SECRET = 'test-secret-0123456789-0123456789-abcdef';

class CapturingTransport implements OtpTransport {
  readonly codes: Array<{ phone: string; code: string }> = [];

  async send(phone: string, code: string): Promise<void> {
    this.codes.push({ phone, code });
  }

  lastCode(phone: string): string {
    const rec = [...this.codes].reverse().find((c) => c.phone === phone);
    if (!rec) throw new Error(`no OTP captured for ${phone}`);
    return rec.code;
  }
}

describe('phone normalization', () => {
  it('normalises Indian mobile formats to +91XXXXXXXXXX', () => {
    expect(normalizePhone('98765 43210')).toBe('+919876543210');
    expect(normalizePhone('09876543210')).toBe('+919876543210');
    expect(normalizePhone('919876543210')).toBe('+919876543210');
    expect(normalizePhone('+91-98765-43210')).toBe('+919876543210');
  });

  it('rejects invalid numbers', () => {
    expect(() => normalizePhone('1234567890')).toThrow();
    expect(() => normalizePhone('5876543210')).toThrow();
    expect(() => normalizePhone('98765')).toThrow();
    expect(() => normalizePhone('')).toThrow();
  });
});

describe('JWT core (HS256, alg-pinned)', () => {
  it('round-trips claims', () => {
    const token = signJwt({ sub: 't_abc', typ: 'abhyas-teacher' }, JWT_SECRET, 3600);
    expect(verifyJwt(token, JWT_SECRET).sub).toBe('t_abc');
  });

  it('rejects a different secret, tampering, garbage, and alg:none', () => {
    const token = signJwt({ sub: 't_abc', typ: 'abhyas-teacher' }, JWT_SECRET, 3600);
    expect(() => verifyJwt(token, 'another-secret-0123456789-0123456789')).toThrow();
    expect(() => verifyJwt(`${token}x`, JWT_SECRET)).toThrow();
    expect(() => verifyJwt('garbage', JWT_SECRET)).toThrow();
    const forged = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub: 't_hacker', typ: 'abhyas-teacher', iat: 0, exp: 9999999999 })).toString('base64url')}.`;
    expect(() => verifyJwt(forged, JWT_SECRET)).toThrow();
  });

  it('rejects expired tokens with a distinct code', () => {
    const token = signJwt({ sub: 't_abc', typ: 'abhyas-teacher' }, JWT_SECRET, 60, Math.floor(Date.now() / 1000) - 120);
    try {
      verifyJwt(token, JWT_SECRET);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('expired');
    }
  });
});

describe('AUTH_MODE=otp (full HTTP matrix)', () => {
  let server: Server;
  let base: string;
  let transport: CapturingTransport;
  let authContext: AuthContext;
  // Fast policy: cooldowns/limits stay testable without real-time waits.
  // Caps are per-phone and every login below uses a distinct phone, so the
  // generous window cap never masks a real denial.
  const testPolicy: OtpPolicy = {
    ttlMs: 5 * 60_000,
    cooldownMs: 50,
    windowMs: 60_000,
    maxPerWindow: 10,
    maxAttempts: 5,
  };
  const authStore = new JsonAuthStore(undefined, testPolicy);

  beforeAll(async () => {
    transport = new CapturingTransport();
    authContext = {
      mode: 'otp',
      jwtSecret: JWT_SECRET,
      authStore,
      otpTransport: transport,
      tokenTtlSeconds: 3600,
      otpRequestRatePerMinute: 100, // the suite legitimately exceeds the prod default of 10
    };
    const pack = await getContentPack();
    const app = createApp({
      store: new Store(),
      content: pack,
      llm: { client: new MockClient(), engine: 'mock', mode: 'mock', fallback: true },
      auth: authContext,
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await authStore.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers });

  const errorCode = async (res: Response): Promise<string | undefined> =>
    ((await res.json()) as { error?: { code?: string } }).error?.code;

  async function login(phone: string): Promise<{ token: string; teacherId: string }> {
    const req = await post('/api/auth/otp/request', { phone });
    expect(req.status).toBe(200);
    const code = transport.lastCode(normalizePhone(phone));
    const res = await post('/api/auth/otp/verify', { phone, code });
    expect(res.status).toBe(200);
    return (await res.json()) as { token: string; teacherId: string };
  }

  const SHORT_WAIT = () => new Promise((r) => setTimeout(r, 150)); // > cooldownMs

  it('issues a token via request→verify and mints a new teacher id', async () => {
    const a = await login('9876500001');
    expect(a.token.split('.')).toHaveLength(3);
    expect(a.teacherId).toMatch(/^t_[0-9a-f-]{36}$/);

    const me = await get('/api/auth/me', { authorization: `Bearer ${a.token}` });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { teacherId: string }).teacherId).toBe(a.teacherId);
  });

  it('re-verifying the same phone resolves to the SAME teacher (recovery path)', async () => {
    const first = await login('9876500002');
    await SHORT_WAIT();
    const second = await login('9876500002');
    expect(second.teacherId).toBe(first.teacherId);
    expect(second.token).not.toBe(first.token);
  });

  it('401 without a token on teacher and session routes', async () => {
    const noAuth = await get('/api/teachers/t_x_0000000001/state');
    expect(noAuth.status).toBe(401);
    expect(await errorCode(noAuth)).toBe('missing_token');

    const noAuthSession = await post('/api/sessions', {});
    expect(noAuthSession.status).toBe(401);
    expect(await errorCode(noAuthSession)).toBe('missing_token');
  });

  it('401 for invalid signature, foreign algorithms, and expired tokens', async () => {
    const bogus = await get('/api/teachers/t_x_0000000001/state', { authorization: 'Bearer not.a.jwt' });
    expect(bogus.status).toBe(401);
    expect(await errorCode(bogus)).toBe('invalid_token');

    const foreign = signJwt({ sub: 't_abc', typ: 'abhyas-teacher' }, 'wrong-secret-0123456789-abcdef00', 3600);
    const badSig = await get('/api/teachers/t_x_0000000001/state', { authorization: `Bearer ${foreign}` });
    expect(badSig.status).toBe(401);
    expect(await errorCode(badSig)).toBe('invalid_token');

    const expired = signJwt(
      { sub: 't_abc', typ: 'abhyas-teacher' },
      JWT_SECRET,
      60,
      Math.floor(Date.now() / 1000) - 7200,
    );
    const dead = await get('/api/teachers/t_x_0000000001/state', { authorization: `Bearer ${expired}` });
    expect(dead.status).toBe(401);
    expect(await errorCode(dead)).toBe('expired_token');

    // x-teacher-id is IGNORED in otp mode — no identity bypass via headers
    const headerSneak = await get('/api/teachers/t_x_0000000001/state', { 'x-teacher-id': 't_x_0000000001' });
    expect(headerSneak.status).toBe(401);
    expect(await errorCode(headerSneak)).toBe('missing_token');
  });

  it('403 cross-account: token for A cannot touch B — profile, delete, export', async () => {
    const a = await login('9876500003');
    const b = await login('9876500004');
    const authzA = { authorization: `Bearer ${a.token}` };

    const profB = await fetch(`${base}/api/teachers/${b.teacherId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...authzA },
      body: JSON.stringify({ curriculum: { class: 2, subject: 'maths' }, language: 'hi' }),
    });
    expect(profB.status).toBe(403);
    expect(await errorCode(profB)).toBe('forbidden_teacher');

    const delB = await fetch(`${base}/api/teachers/${b.teacherId}`, {
      method: 'DELETE',
      headers: authzA,
    });
    expect(delB.status).toBe(403);

    const exportB = await get(`/api/teachers/${b.teacherId}/export`, authzA);
    expect(exportB.status).toBe(403);

    // B can access their own account (404 = no profile yet, not forbidden)
    const own = await get(`/api/teachers/${b.teacherId}/export`, { authorization: `Bearer ${b.token}` });
    expect(own.status).toBe(404);
  });

  it('own-token rehearsal loop works end-to-end in otp mode', async () => {
    const t = await login('9876500005');
    const authz = { authorization: `Bearer ${t.token}` };
    const put = await fetch(`${base}/api/teachers/${t.teacherId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...authz },
      body: JSON.stringify({ curriculum: { class: 2, subject: 'maths' }, language: 'hi' }),
    });
    expect(put.status).toBe(200);
    const session = await post('/api/sessions', {}, authz);
    expect(session.status).toBe(201);
    const sid = ((await session.json()) as { session: { id: string } }).session.id;
    const turn = await post(`/api/sessions/${sid}/turns`, { text: 'देखो और सोचो।', transport: 'text' }, authz);
    expect(turn.status).toBe(200);
    const score = await post(`/api/sessions/${sid}/score`, { heardCorrectly: true }, authz);
    expect(score.status).toBe(200);
  });

  it('OTP abuse: wrong codes lock out, replay fails, cooldown + expiry hold', async () => {
    const phone = '9876500006';
    expect((await post('/api/auth/otp/request', { phone })).status).toBe(200);
    const correct = transport.lastCode(normalizePhone(phone));

    // attempts 1..4 → otp_invalid; the maxAttempts-th wrong code → otp_locked
    let lastCodeName = '';
    for (let i = 1; i <= testPolicy.maxAttempts; i++) {
      const wrong = await post('/api/auth/otp/verify', { phone, code: '000000' });
      lastCodeName = (await errorCode(wrong)) ?? '';
      expect(wrong.status).toBe(401);
    }
    expect(lastCodeName).toBe('otp_locked');

    // the correct code no longer works — the lock consumed the record
    const afterLock = await post('/api/auth/otp/verify', { phone, code: correct });
    expect(afterLock.status).toBe(401);
    expect(await errorCode(afterLock)).toBe('otp_invalid');

    // replay: the same code cannot verify twice
    const phone2 = '9876500007';
    await post('/api/auth/otp/request', { phone: phone2 });
    const code2 = transport.lastCode(normalizePhone(phone2));
    expect((await post('/api/auth/otp/verify', { phone: phone2, code: code2 })).status).toBe(200);
    const replay = await post('/api/auth/otp/verify', { phone: phone2, code: code2 });
    expect(replay.status).toBe(401);
    expect(await errorCode(replay)).toBe('otp_invalid');

    // resend cooldown: an immediate second request is denied (Retry-After)
    const phone3 = '9876500008';
    expect((await post('/api/auth/otp/request', { phone: phone3 })).status).toBe(200);
    const immediate = await post('/api/auth/otp/request', { phone: phone3 });
    expect(immediate.status).toBe(429);
    expect(immediate.headers.get('retry-after')).toBeTruthy();
    expect(await errorCode(immediate)).toBe('otp_cooldown');

    // expired OTP: verify after the TTL → otp_expired
    const phone4 = normalizePhone('9876500009');
    const now = Date.now();
    await authStore.requestOtp(phone4, hashOtp('123456'), now);
    expect(await authStore.verifyOtp(phone4, hashOtp('123456'), now + testPolicy.ttlMs + 60_000)).toBe('expired');
  });

  it('link-phone binds a verified phone to the caller and blocks takeovers', async () => {
    const t = await login('9876500010');
    const authz = { authorization: `Bearer ${t.token}` };
    const phone = '9876500011';

    await post('/api/auth/otp/request', { phone });
    const code = transport.lastCode(normalizePhone(phone));
    const linked = await post('/api/auth/link-phone', { phone, code }, authz);
    expect(linked.status).toBe(200);

    // recovery from a fresh login now resolves to the SAME teacher
    await SHORT_WAIT();
    const recovered = await login(phone);
    expect(recovered.teacherId).toBe(t.teacherId);

    // another account cannot re-link that phone to itself
    const attacker = await login('9876500012');
    await SHORT_WAIT(); // the recovery login reset the per-phone cooldown
    await post('/api/auth/otp/request', { phone });
    const code2 = transport.lastCode(normalizePhone(phone));
    const steal = await post('/api/auth/link-phone', { phone, code: code2 }, {
      authorization: `Bearer ${attacker.token}`,
    });
    expect(steal.status).toBe(409);
  });

  it('uuid mode (no auth context) keeps the x-teacher-id flow untouched', async () => {
    const pack = await getContentPack();
    const app2 = createApp({
      store: new Store(),
      content: pack,
      llm: { client: new MockClient(), engine: 'mock', mode: 'mock', fallback: true },
    });
    const s2 = app2.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => s2.once('listening', resolve));
    const b2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
    try {
      // uuid mode: routes stay open (404 semantics), no bearer requirement
      const me = await fetch(`${b2}/api/teachers/t_uuid_teacher_0000000001/state`, {
        headers: { 'x-teacher-id': 't_uuid_teacher_0000000001' },
      });
      expect(me.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => s2.close(() => resolve()));
    }
  });
});
