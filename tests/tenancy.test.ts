import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getContentPack } from '../src/content/index.js';
import { createApp } from '../src/server/app.js';
import {
  JsonAuthStore,
  type AuthContext,
  type OtpPolicy,
} from '../src/server/auth/index.js';
import type { OtpTransport } from '../src/server/auth/otp.js';
import { MockClient } from '../src/llm/mock/index.js';
import { Store } from '../src/server/store.js';
import { TenantViolationError } from '../src/server/storage.js';

/**
 * M2-C3 acceptance: the two-organisation exit test (docs/11 §7).
 *
 * Two orgs onboard independently; every cross-tenant read, write, update,
 * export, delete, cohort view and sync path must fail WITHOUT revealing the
 * other tenant's data — including attempts to manipulate ids and parameters.
 * There is no tenant parameter anywhere in the API; tenant identity derives
 * exclusively from server-side verified identity.
 */

const JWT_SECRET = 'tenancy-secret-0123456789-0123456789-abc';
const ORG_A = 'org_test_alpha';
const ORG_B = 'org_test_beta';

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

describe('two-organisation isolation (M2-C3 exit test)', () => {
  let server: Server;
  let base: string;
  let transport: CapturingTransport;
  let authContext: AuthContext;
  const store = new Store();

  beforeAll(async () => {
    transport = new CapturingTransport();
    authContext = {
      mode: 'otp',
      jwtSecret: JWT_SECRET,
      authStore: new JsonAuthStore(undefined, {
        ttlMs: 5 * 60_000,
        cooldownMs: 50,
        windowMs: 600_000,
        maxPerWindow: 50,
        maxAttempts: 5,
      }),
      otpTransport: transport,
      tokenTtlSeconds: 3600,
      otpRequestRatePerMinute: 1000,
    };
    const pack = await getContentPack();
    const app = createApp({
      store,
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
    await store.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers });

  async function loginIntoOrg(phone: string, orgId: string): Promise<{ token: string; teacherId: string }> {
    expect((await post('/api/auth/otp/request', { phone })).status).toBe(200);
    const code = transport.lastCode(`+91${phone}`);
    const res = await post('/api/auth/otp/verify', { phone, code });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; teacherId: string };
    // Ops assignment path (scripts/manage-org.ts does the same thing).
    await store.assignTeacher(body.teacherId, orgId);
    return body;
  }

  /** Onboard a teacher into an org: profile + one scored rehearsal. Returns the attempt id. */
  async function onboard(teacherId: string, token: string): Promise<string> {
    const put = await fetch(`${base}/api/teachers/${teacherId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ curriculum: { class: 2, subject: 'maths' }, language: 'hi' }),
    });
    expect(put.status).toBe(200);
    const session = await post('/api/sessions', {}, { authorization: `Bearer ${token}` });
    expect(session.status).toBe(201);
    const sid = ((await session.json()) as { session: { id: string } }).session.id;
    const turn = await post(`/api/sessions/${sid}/turns`, { text: 'देखो और सोचो। जैसे गोली से दिखाऊँ।', transport: 'text' }, {
      authorization: `Bearer ${token}`,
    });
    expect(turn.status).toBe(200);
    const score = await post(`/api/sessions/${sid}/score`, { heardCorrectly: true }, {
      authorization: `Bearer ${token}`,
    });
    expect(score.status).toBe(200);
    return ((await score.json()) as { record: { attempt: { id: string } } }).record.attempt.id;
  }

  const errorCode = async (res: Response): Promise<string | undefined> =>
    ((await res.json()) as { error?: { code?: string } }).error?.code;

  let a1: { token: string; teacherId: string };
  let a2: { token: string; teacherId: string };
  let b1: { token: string; teacherId: string };
  let b2: { token: string; teacherId: string };
  let b1AttemptId: string;

  it('onboards two organisations independently', async () => {
    a1 = await loginIntoOrg('9876600001', ORG_A);
    a2 = await loginIntoOrg('9876600002', ORG_A);
    b1 = await loginIntoOrg('9876600003', ORG_B);
    b2 = await loginIntoOrg('9876600004', ORG_B);
    await onboard(a1.teacherId, a1.token);
    await onboard(a2.teacherId, a2.token);
    b1AttemptId = await onboard(b1.teacherId, b1.token);
    await onboard(b2.teacherId, b2.token);
    expect(await store.resolveOrg(a1.teacherId)).toBe(ORG_A);
    expect(await store.resolveOrg(b1.teacherId)).toBe(ORG_B);
  });

  it('cross-tenant reads fail without revealing the other org (state, export, attempts)', async () => {
    // a1 touching b1's teacher id → ownership 403 (never 200-with-data)
    const state = await get(`/api/teachers/${b1.teacherId}/state`, { authorization: `Bearer ${a1.token}` });
    expect(state.status).toBe(403);
    expect(await errorCode(state)).toBe('forbidden_teacher');

    const exp = await get(`/api/teachers/${b1.teacherId}/export`, { authorization: `Bearer ${a1.token}` });
    expect(exp.status).toBe(403);

    // a well-formed id that is NOT the subject → ownership gate first (403),
    // regardless of whether the id exists — existence is never revealed
    const ghost = await get('/api/teachers/t_org_b_teacher_0000000001/state', {
      authorization: `Bearer ${a1.token}`,
    });
    expect(ghost.status).toBe(403);
    expect(await errorCode(ghost)).toBe('forbidden_teacher');

    // a1 fetching B's attempt id → 404, body reveals nothing about B
    const attempt = await get(`/api/teachers/${a1.teacherId}/attempts/${b1AttemptId}`, {
      authorization: `Bearer ${a1.token}`,
    });
    expect(attempt.status).toBe(404);
    expect(await errorCode(attempt)).toBe('attempt_not_found');
  });

  it('cross-tenant writes fail (profile update, delete) and B survives intact', async () => {
    const put = await fetch(`${base}/api/teachers/${b1.teacherId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${a1.token}` },
      body: JSON.stringify({ curriculum: { class: 3, subject: 'hindi' }, language: 'hi' }),
    });
    expect(put.status).toBe(403);

    const del = await fetch(`${base}/api/teachers/${b1.teacherId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${a1.token}` },
    });
    expect(del.status).toBe(403);

    // B's data is untouched and still visible to B
    const bState = await get(`/api/teachers/${b1.teacherId}/state`, { authorization: `Bearer ${b1.token}` });
    expect(bState.status).toBe(200);
    expect(((await bState.json()) as { state: { profile: { id: string } } }).state.profile.id).toBe(b1.teacherId);
  });

  it('cohort analytics never leak across orgs (the real leak point)', async () => {
    // Org A: 2 teachers × 1 attempt. Org B: 2 teachers × 1 attempt.
    // If scoping leaked, A's dashboard would count B's attempts too.
    const aCohort = (await (
      await get('/api/cohort?k=2&weeks=8', { authorization: `Bearer ${a1.token}` })
    ).json()) as { totalAttempts: number; contributingTeachers: number | null };
    expect(aCohort.totalAttempts).toBe(2);
    expect(aCohort.contributingTeachers).toBeLessThanOrEqual(2);

    const bCohort = (await (
      await get('/api/cohort?k=2&weeks=8', { authorization: `Bearer ${b1.token}` })
    ).json()) as { totalAttempts: number };
    expect(bCohort.totalAttempts).toBe(2);

    // Attempting to spoof the org via query parameters changes nothing.
    const spoofed = (await (
      await get(`/api/cohort?k=2&weeks=8&org=${ORG_B}&tenantId=${ORG_B}`, {
        authorization: `Bearer ${a1.token}`,
      })
    ).json()) as { totalAttempts: number };
    expect(spoofed.totalAttempts).toBe(2);
  });

  it('offline sync rejects attempts claiming a foreign teacher id', async () => {
    const forge = {
      id: 'a_forge_0000000000000000000000000001',
      teacherId: b1.teacherId,
      scenarioId: 'maths-c3-l1-add-carry',
      scenarioVersion: '1.0.0',
      rubricId: 'npst-fln-core',
      rubricVersion: '1.0.0',
      turns: [{ role: 'teacher', text: 'देखो और सोचो।', ts: Date.now() }],
      mode: 'offline' as const,
      clientCreatedAt: new Date().toISOString(),
      heardCorrectly: true,
    };
    const res = await post('/api/sync', { attempts: [forge] }, { authorization: `Bearer ${a1.token}` });
    expect(res.status).toBe(200); // sync itself succeeds
    const body = (await res.json()) as { rejected: Array<{ id: string; reason: string }>; accepted: unknown[] };
    expect(body.accepted).toHaveLength(0);
    expect(body.rejected[0]?.reason).toBe('foreign-teacher');
  });

  it('uuid mode: anonymous cohort is refused once data spans two orgs', async () => {
    const pack = await getContentPack();
    const uuidApp = createApp({
      store, // SAME store: it now holds records from two orgs
      content: pack,
      llm: { client: new MockClient(), engine: 'mock', mode: 'mock', fallback: true },
    });
    const s2 = uuidApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => s2.once('listening', resolve));
    const b2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
    try {
      const anon = await fetch(`${b2}/api/cohort?k=2&weeks=8`);
      expect(anon.status).toBe(401);
      expect(await errorCode(anon)).toBe('identity_required');

      // with identity, uuid-mode cohort is org-scoped too
      const scoped = await fetch(`${b2}/api/cohort?k=2&weeks=8`, {
        headers: { 'x-teacher-id': a1.teacherId },
      });
      expect(scoped.status).toBe(200);
      expect(((await scoped.json()) as { totalAttempts: number }).totalAttempts).toBe(2);
    } finally {
      await new Promise<void>((resolve) => s2.close(() => resolve()));
    }
  });

  it('scoped store views are fail-closed at the storage layer (defense in depth)', async () => {
    const scopedA = store.forTenant(ORG_A);
    const scopedB = store.forTenant(ORG_B);
    const scopedUnknown = store.forTenant('org_never_created');

    await expect(scopedA.getTeacher(b1.teacherId)).resolves.toBeUndefined();
    await expect(scopedA.listRecords(b1.teacherId)).resolves.toEqual([]);
    await expect(scopedA.deleteTeacher(b1.teacherId)).resolves.toEqual({ removedAttempts: 0 });
    await expect((await scopedUnknown.allRecords()).length).toBe(0);
    await expect(scopedUnknown.countTeachers()).resolves.toBe(0);
    await expect(scopedUnknown.countRecords()).resolves.toBe(0);

    // scoped writes refuse non-members outright
    const foreignState = await store.getTeacher(b1.teacherId);
    expect(foreignState).toBeDefined();
    await expect(scopedA.upsertTeacher(foreignState!)).rejects.toThrow(TenantViolationError);
  });
});
