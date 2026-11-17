import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type Express, type Request } from 'express';
import type { CohortResponse, ContentPayload, HealthPayload } from '../shared/api.js';
import type { AttemptRecord } from '../core/types.js';
import { buildCohort } from './privacy.js';
import { log } from './logger.js';
import {
  asyncHandler,
  attemptIdSchema,
  errorHandler,
  HttpError,
  notFound,
  profileSchema,
  rateLimit,
  requestLogger,
  scoreRequestSchema,
  startSessionSchema,
  syncRequestSchema,
  teacherIdSchema,
  turnRequestSchema,
} from './http.js';
import { Orchestrator } from './orchestrator.js';
import { applyTrustProxy, allowedOriginsFromEnv, corsDelegate, securityHeaders } from './security.js';
import { assertTeacherOwnership, readTeacherIdentity } from './auth/middleware.js';
import { registerAuthRoutes } from './auth/routes.js';
import type { AuthContext } from './auth/index.js';
import type { StorageAdapter } from './storage.js';
import type { LoadedPack } from '../content/schema.js';
import type { LlmRuntime } from '../llm/index.js';

export interface AppDeps {
  store: StorageAdapter;
  content: LoadedPack;
  llm: LlmRuntime;
  now?: () => Date;
  /** CORS allowlist override (tests); defaults to ALLOWED_ORIGINS then the dev origins. */
  allowedOrigins?: string[];
  /** Authentication context (M2-C2). Absent = uuid mode (V0 behaviour). */
  auth?: AuthContext;
}

/** Vite dev server origins; production sets ALLOWED_ORIGINS to its own domain. */
const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

/**
 * Express app factory. Exported separately from the listener so tests can
 * start it on an ephemeral port without touching the real data file.
 */
export function createApp(deps: AppDeps): Express {
  const { store, content, llm } = deps;
  const auth: AuthContext = deps.auth ?? { mode: 'uuid', tokenTtlSeconds: 0 };
  if (auth.mode === 'otp' && (!auth.jwtSecret || !auth.authStore || !auth.otpTransport)) {
    throw new Error('AUTH_MODE=otp requires jwtSecret, authStore and otpTransport in the auth context.');
  }
  const orchestrator = new Orchestrator(store, content, llm, deps.now);
  const app = express();

  /** Default org for brand-new accounts (server-side; ops-tunable). */
  const defaultOrgId = (): string => process.env.DEFAULT_ORG_ID ?? 'org_pilot';

  /**
   * Verified identity → org → fail-closed tenant-scoped orchestrator/store
   * (M2-C3, docs/11 §3–§4). The tenant is NEVER read from a client parameter.
   *
   * `uuidParamTeacherId` preserves V0 semantics for teacher-param routes in
   * uuid mode: the validated URL param IS the identity (no header required —
   * pre-tenancy behaviour). otp mode always resolves from the bearer token.
   * uuid mode auto-assigns unassigned (brand-new) teachers to the default
   * org — the legacy tier is single-org by policy. otp mode fails closed: a
   * token whose teacher has no org means corruption, not an open door.
   */
  async function tenantFor(
    req: Request,
    uuidParamTeacherId?: string,
  ): Promise<{ teacherId: string; orgId: string; orch: Orchestrator; scoped: StorageAdapter }> {
    const teacherId =
      auth.mode === 'uuid' && uuidParamTeacherId !== undefined
        ? uuidParamTeacherId
        : readTeacherIdentity(req, auth);
    let orgId = await store.resolveOrg(teacherId);
    if (!orgId && auth.mode === 'uuid') {
      orgId = defaultOrgId();
      await store.assignTeacher(teacherId, orgId);
    }
    if (!orgId) {
      log.warn('tenant_unassigned', { teacherId });
      throw new HttpError(403, 'tenant_unassigned', 'This account is not attached to an organisation yet.');
    }
    return { teacherId, orgId, orch: orchestrator.inTenant(orgId), scoped: store.forTenant(orgId) };
  }

  app.disable('x-powered-by');
  applyTrustProxy(app);
  app.use(securityHeaders());
  app.use((req, res, next) => {
    const id = randomUUID();
    res.locals.requestId = id;
    res.setHeader('x-request-id', id);
    next();
  });
  app.use(cors(corsDelegate(deps.allowedOrigins ?? allowedOriginsFromEnv(DEV_ORIGINS))));
  app.use(express.json({ limit: '512kb' }));
  app.use(requestLogger);
  app.use('/api', rateLimit({ windowMs: 60_000, max: 180, name: 'API' }));
  const mlLimiter = rateLimit({ windowMs: 60_000, max: 40, name: 'rehearsal' });

  app.get('/api/health', (_req, res) => {
    const body: HealthPayload = {
      ok: true,
      service: 'abhyas',
      version: process.env.npm_package_version ?? '0.1.0',
      engine: llm.engine,
      mode: llm.mode,
      contentHash: content.rubric.hash ?? '',
      rubricVersion: content.rubric.version,
      scenarios: content.scenarios.length,
      now: (deps.now?.() ?? new Date()).toISOString(),
    };
    res.json(body);
  });

  app.get('/api/content', (_req, res) => {
    const body: ContentPayload = {
      rubric: content.rubric,
      scenarios: content.scenarios,
      packVersion: content.packVersion,
    };
    res.json(body);
  });

  app.get('/api/scenarios/:scenarioId', (req, res) => {
    const scenario = content.scenarios.find((s) => s.id === req.params.scenarioId);
    if (!scenario) throw new HttpError(404, 'scenario_not_found', 'No such scenario.');
    res.json(scenario);
  });

  /* ------------------------------------------------------------------ */
  /* Teacher profile & state                                            */
  /* ------------------------------------------------------------------ */

  app.put(
    '/api/teachers/:teacherId',
    asyncHandler(async (req, res) => {
      const teacherId = teacherIdSchema.parse(req.params.teacherId);
      assertTeacherOwnership(req, auth, teacherId);
      // uuid-mode V0 semantics: the URL param IS the identity (no header needed).
      const tenant = await tenantFor(req, teacherId);
      const body = profileSchema.parse(req.body);
      const state = await tenant.orch.upsertProfile(teacherId, body);
      res.json({ state });
    }),
  );

  app.get(
    '/api/teachers/:teacherId/state',
    asyncHandler(async (req, res) => {
      const teacherId = teacherIdSchema.parse(req.params.teacherId);
      assertTeacherOwnership(req, auth, teacherId);
      // uuid-mode V0 semantics: the URL param IS the identity (no header needed).
      const tenant = await tenantFor(req, teacherId);
      res.json(await tenant.orch.state(teacherId));
    }),
  );

  app.get(
    '/api/teachers/:teacherId/export',
    asyncHandler(async (req, res) => {
      const teacherId = teacherIdSchema.parse(req.params.teacherId);
      assertTeacherOwnership(req, auth, teacherId);
      // uuid-mode V0 semantics: the URL param IS the identity (no header needed).
      const tenant = await tenantFor(req, teacherId);
      const state = await tenant.orch.requireTeacher(teacherId);
      res.json({
        exportedAt: (deps.now?.() ?? new Date()).toISOString(),
        profile: state.profile,
        state,
        attempts: await tenant.scoped.listRecords(teacherId),
      });
    }),
  );

  app.get(
    '/api/teachers/:teacherId/attempts/:attemptId',
    asyncHandler(async (req, res) => {
      const teacherId = teacherIdSchema.parse(req.params.teacherId);
      const attemptId = attemptIdSchema.parse(req.params.attemptId);
      assertTeacherOwnership(req, auth, teacherId);
      // uuid-mode V0 semantics: the URL param IS the identity (no header needed).
      const tenant = await tenantFor(req, teacherId);
      const record = await tenant.scoped.getRecord(attemptId);
      if (!record || record.attempt.teacherId !== teacherId) {
        throw new HttpError(404, 'attempt_not_found', 'No such attempt for this device.');
      }
      res.json(record);
    }),
  );

  app.delete(
    '/api/teachers/:teacherId',
    asyncHandler(async (req, res) => {
      const teacherId = teacherIdSchema.parse(req.params.teacherId);
      assertTeacherOwnership(req, auth, teacherId);
      // uuid-mode V0 semantics: the URL param IS the identity (no header needed).
      const tenant = await tenantFor(req, teacherId);
      const removed = await tenant.orch.deleteTeacher(teacherId);
      res.json({ deleted: true, ...removed });
    }),
  );

  /* ------------------------------------------------------------------ */
  /* Rehearsal                                                          */
  /* ------------------------------------------------------------------ */

  app.post(
    '/api/sessions',
    mlLimiter,
    asyncHandler(async (req, res) => {
      const tenant = await tenantFor(req);
      const body = startSessionSchema.parse(req.body ?? {});
      res.status(201).json(await tenant.orch.startSession(tenant.teacherId, body));
    }),
  );

  app.post(
    '/api/sessions/:sessionId/turns',
    mlLimiter,
    asyncHandler(async (req, res) => {
      const sessionId = String(req.params.sessionId);
      if (!/^s_[A-Za-z0-9-]{8,80}$/.test(sessionId)) {
        throw new HttpError(400, 'invalid_session', 'Invalid session id.');
      }
      const body = turnRequestSchema.parse(req.body);
      const tenant = await tenantFor(req);
      const result = await tenant.orch.submitTurn(
        sessionId,
        tenant.teacherId,
        body.text,
        body.transport ?? 'voice',
      );
      res.json(result);
    }),
  );

  app.post(
    '/api/sessions/:sessionId/score',
    mlLimiter,
    asyncHandler(async (req, res) => {
      const sessionId = String(req.params.sessionId);
      if (!/^s_[A-Za-z0-9-]{8,80}$/.test(sessionId)) {
        throw new HttpError(400, 'invalid_session', 'Invalid session id.');
      }
      const body = scoreRequestSchema.parse(req.body);
      const tenant = await tenantFor(req);
      res.json(await tenant.orch.scoreSession(sessionId, tenant.teacherId, body));
    }),
  );

  app.post(
    '/api/sync',
    mlLimiter,
    asyncHandler(async (req, res) => {
      const body = syncRequestSchema.parse(req.body);
      const tenant = await tenantFor(req);
      res.json(await tenant.orch.sync(tenant.teacherId, body.attempts));
    }),
  );

  /* ------------------------------------------------------------------ */
  /* Authentication (M2-C2) — mounted whenever an auth context exists    */
  /* ------------------------------------------------------------------ */

  if (deps.auth) {
    registerAuthRoutes(app, auth, {
      // Brand-new accounts join the default pilot org at mint time (server-side).
      assignDefaultOrg: async (teacherId: string) => {
        await store.assignTeacher(teacherId, defaultOrgId());
      },
    });
  }

  /* ------------------------------------------------------------------ */
  /* Privacy-preserving cohort analytics (tenant-scoped, M2-C3)          */
  /*                                                                     */
  /* With identity: always the caller's org. Anonymous (the PWA's legacy  */
  /* demo path): allowed only while the data spans a single org — multi  */
  /* -org data is never served without identity (fail-closed).           */
  /* ------------------------------------------------------------------ */

  /**
   * Identity-OPTIONAL org resolution for the cohort route: resolves the org
   * when a valid identity is present, otherwise returns undefined (the
   * caller decides the anonymous policy). Invalid identities still fail.
   */
  async function tryOrgFromRequest(req: Request): Promise<{ teacherId: string; orgId: string } | undefined> {
    const header = req.header('authorization');
    const uuidHeader = req.header('x-teacher-id');
    if (auth.mode === 'otp' && !header && !uuidHeader) return undefined;
    if (auth.mode === 'uuid' && !header && !uuidHeader) return undefined;
    const teacherId = readTeacherIdentity(req, auth);
    const orgId = await store.resolveOrg(teacherId);
    return orgId ? { teacherId, orgId } : undefined;
  }

  app.get(
    '/api/cohort',
    asyncHandler(async (req, res) => {
      const k = clampInt(req.query.k, 2, 50, 5);
      const weeks = clampInt(req.query.weeks, 1, 52, 8);
      const org = await tryOrgFromRequest(req);
      let records: AttemptRecord[];
      if (org) {
        records = await store.forTenant(org.orgId).allRecords();
      } else if (auth.mode === 'otp') {
        throw new HttpError(401, 'missing_token', 'Sign in to view your organisation cohort trends.');
      } else {
        const orgCount = await store.countOrgsWithRecords();
        if (orgCount > 1) {
          throw new HttpError(401, 'identity_required', 'Sign in to view your organisation cohort trends.');
        }
        records = await store.allRecords();
      }
      const dashboard = buildCohort(records, {
        k,
        weeks,
        minTeachers: Math.max(2, Math.min(5, Math.ceil(k / 2) + 1)),
        now: deps.now?.() ?? new Date(),
      });
      const body: CohortResponse = {
        ...dashboard,
        label: {
          en: 'Anonymised cohort trends',
          hi: 'अनाम समूह रुझान',
        },
      };
      res.json(body);
    }),
  );

  /* ------------------------------------------------------------------ */
  /* Static web build (production)                                      */
  /* ------------------------------------------------------------------ */

  const distDir = fileURLToPath(new URL('../../dist', import.meta.url));
  if (existsSync(distDir)) {
    app.use(express.static(distDir, { maxAge: '1h', index: false }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      res.sendFile(`${distDir}/index.html`);
    });
  }

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
