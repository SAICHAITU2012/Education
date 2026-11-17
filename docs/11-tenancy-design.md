# 11 — Multi-tenancy design (M2-C3)

Status: **design report — written before implementation** (per the C3
instruction: report the migration strategy and data-access changes first).
Companions: [08-architecture.md](08-architecture.md) · [09-technical-debt.md](09-technical-debt.md).

## 1. The architectural rule

A tenant boundary is **enforced server-side on every data access** — at the
storage/query layer, not represented by a column. Concretely: request handlers
obtain a **fail-closed tenant-scoped store view** derived from verified
server-side identity; the scoped view applies the org filter inside every
teacher/record query. Unknown orgs and non-member teachers yield *empty*, not
*error-with-data*: cross-tenant access is indistinguishable from
not-found (no existence leak).

## 2. Data model

```
orgs(id PK, name, created_at)
teacher_orgs(teacher_id PK, org_id NOT NULL, joined_at)   -- exactly one org per teacher
```

- **One org per teacher** for the pilot (matches "one controlled pilot org
  first" in the roadmap). The `teacher_id` primary key makes multi-org
  membership structurally impossible until a future need is proven.
- **`src/core` is untouched.** Membership lives in the storage envelope:
  - PostgreSQL: the two tables above (migration `0002`), which also
    back-fills **every existing teacher into `org_legacy_pilot`**.
  - JSON driver: optional `teacherOrgs: Record<teacherId, orgId>` in the
    store file envelope (loader tolerates absence); the constructor
    back-fills any unassigned teacher into `org_legacy_pilot`, so the JSON
    store can never hold an org-less teacher after load.
- The rehearsal `TeacherState` / `AttemptRecord` engine types gain no fields.

## 3. Tenant identity derivation (never client-supplied)

| Mode | Identity | Org resolution |
|---|---|---|
| `AUTH_MODE=otp` | JWT `sub` (verified signature) | `resolveOrg(sub)` — fail-closed 403 `tenant_unassigned` if absent |
| `AUTH_MODE=uuid` | `x-teacher-id` header (the retained V0 trust model) | `resolveOrg(header)` — legacy data back-fills to `org_legacy_pilot` |

There is **no tenant parameter anywhere in the API**. New sign-ups (otp
verify → minted teacher id) are assigned `DEFAULT_ORG_ID`
(env, default `org_pilot`) by the server at mint time. Org creation is an
**ops action** (`scripts/manage-org.ts`), not a public API — invite-code
onboarding is intentionally unsupported for now (§9).

## 4. Enforcement points (storage/query layer)

`StorageAdapter` gains:

```ts
forTenant(orgId: string): StorageAdapter;   // fail-closed scoped view
ensureOrg(orgId, name?): Promise<void>;
resolveOrg(teacherId): Promise<string | undefined>;
assignTeacher(teacherId, orgId): Promise<void>;
countOrgsWithRecords(): Promise<number>;    // legacy cohort guard (§5)
```

The scoped view (`forTenant`) shares the driver's connection/maps but every
method applies membership:

| Operation | Scoped behaviour |
|---|---|
| `getTeacher` | `JOIN teacher_orgs … AND org_id = scope` → not-found if non-member |
| `upsertTeacher` | reject (throw) unless the teacher is already a member — a scoped view can never *create* out-of-org teachers |
| `deleteTeacher` | non-member → not-found semantics (0 removed), no cascade leak |
| `getRecord` / `hasRecord` | join through the record's teacher membership → not-found if foreign |
| `addRecord` / `recordAttempt` | reject unless the record's teacher is a member |
| `listRecords` | member-filtered |
| `allRecords` | member-filtered (the cohort feed) |
| `countTeachers` / `countRecords` | org-filtered |

`Orchestrator.inTenant(orgId)` returns a shallow clone sharing sessions (in
memory, subject-keyed) and content/LLM, but with the **scoped store** — so
every orchestrator read/write for a request runs through the org filter.
Sessions themselves carry only the verified subject's id; the pre-existing
`session_forbidden` 403 remains the session boundary, now backed by
org-scoped teacher lookups.

Request flow (otp mode): verify JWT → subject → `resolveOrg(subject)` →
`orchestrator.inTenant(org)` + `store.forTenant(org)` for direct store calls
(export, attempt fetch, cohort). uuid mode resolves the same way from the
header; uuid deployments are **single-org by policy** (no authentication ⇒ no
enforceable boundary — documented, not hidden).

## 5. Route-by-route audit

| Route | Change |
|---|---|
| `PUT/GET/DELETE /api/teachers/:id`, `/export`, `/attempts/:attemptId` | C2 ownership gate (unchanged) **+** tenant resolution → scoped orchestrator/store. Foreign-org ids now 403 (ownership) or 404 (in-org id, wrong org — no leak) |
| `POST /api/sessions`, `/turns`, `/score`, `/sync` | identity = token subject (C2) → tenant resolution → scoped orchestrator. Session map stays subject-keyed |
| `GET /api/cohort` | **The real leak point.** otp mode: bearer required → org-scoped `allRecords()`. uuid mode: anonymous PWA calls keep working **only while the store's records span ≤ 1 org** (`countOrgsWithRecords() > 1` → 401 `identity_required`); with identity present, always org-scoped |
| `POST /api/auth/otp/verify` | mints teacher + assigns `DEFAULT_ORG_ID` (server-side) |
| `/api/health`, `/api/content`, `/api/scenarios/:id` | static, no tenant data — unchanged |

## 6. Migration strategy

1. PG migration `0002`: create `orgs` + `teacher_orgs`, insert
   `org_legacy_pilot`, **back-fill every existing teacher into it** — one
   deterministic statement, applied by the boot migrator with the rest.
2. JSON driver: constructor back-fill (above). The existing
   `data/abhyas.json` (42 teachers) needs no manual step.
3. Importer (`npm run import:pg`): unchanged upserts + assigns imported
   teachers to `org_legacy_pilot` (legacy data migrates as legacy).
4. New sign-ups: `DEFAULT_ORG_ID` (default `org_pilot`, ensured at assign
   time). Legacy org is never a default for new accounts.
5. **No silent exposure:** legacy data lives in one designated org that no
   new account can reach; the two-org test asserts it.

**Rollback:** flip `AUTH_MODE=uuid` + `STORE_DRIVER=json` (the pre-tenancy
configuration) — the JSON path is byte-compatible; PG rollback = restore the
pre-`0002` backup (orgs/teacher_orgs are additive; nothing else is rewritten).

## 7. Two-organisation exit test (the acceptance gate)

`tests/tenancy.test.ts` (JSON driver, fast) + a PG-gated variant in
`tests/pg-store.test.ts`:

1. Onboard org A and org B (ops tooling path); two teachers each, profiles +
   attempts through the API with real tokens.
2. Cross-tenant **reads**: A's token → B's state/export/attempt ⇒ 403/404,
   response never contains B data (asserted, not assumed).
3. Cross-tenant **writes**: A's token PUT/DELETE against B's teacher id ⇒ 403;
   scoped `upsertTeacher` refuses non-members (defense in depth).
4. **ID manipulation**: B's attempt id in A's route; fake `org=` query params
   and headers are ignored (there is no tenant input to spoof).
5. **Cohort leak**: org B generates ≥ k attempts; A's cohort
   `contributingTeachers`/`totalAttempts` must exclude them.
6. **Sync**: attempts claiming a foreign teacher id ⇒ `foreign-teacher`
   rejection (existing behaviour, now under tenancy).
7. **Legacy guard**: with ≥ 2 orgs of records, anonymous uuid-mode cohort ⇒ 401.
8. PG variant repeats reads/writes/cohort/isolation on `abhyas_test`.

## 8. Operational risks

- A teacher with a lost phone AND no linked recovery phone cannot be re-bound
  across orgs — ops re-assignment tooling (`manage-org.ts assign`) covers it.
- `resolveOrg` miss (data corruption / manual DB edits) fails closed with
  403 `tenant_unassigned` + structured log, never an open response.
- PG row counts: `teacher_orgs` join adds one index-hit per query —
  negligible at pilot scale, indexed by primary key.

## 9. Intentionally unsupported flows (documented, not accidents)

- Invite-code / self-serve org onboarding (orgs are ops-created).
- Multi-org membership per teacher (structurally impossible for now).
- Org admin API / RBAC roles (M2 target list item; lands after C4/C5 need it).
- Cross-org analytics (by design — k-anonymised aggregates are per-org).
