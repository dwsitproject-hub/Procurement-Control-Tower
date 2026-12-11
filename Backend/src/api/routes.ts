/**
 * HTTP routes — TECH 02.
 *
 * Every route declares its access explicitly via `pub()` or `role()`. There is no
 * implicit default, so a forgotten guard is visible in the route table rather
 * than silently public.
 */

import { clearResultCache, memo } from '../modules/analytics/cache.js';
import { warmDefaultView } from '../modules/analytics/warm.js';

import { storageHealth } from '../config/storage.js';
import { qint } from './guards.js';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import multer from 'multer';
import { FileFormatError } from '../modules/ingest/parse.js';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { freshnessState, type FreshnessState } from '@pct/rules';
import { FEEDS, KPI_TITLES, ROLE_RANK, type PageKey, type Role } from '@pct/contracts';
import {
  buildErrorWorkbook, errorWorkbookName, loadFindingRows, loadRowErrors,
} from '../modules/ingest/error_report.js';
import { allows, resolvePages } from '../modules/authz/pages.js';
import { loadEnv } from '../config/env.js';
import { healthCheck, pool, query, queryOne } from '../db/client.js';
import { buildMart } from '../modules/analytics/mart.js';
import { openItemsSummary } from '../modules/analytics/openitems.js';
import { execTilePeriods } from '../modules/analytics/execperiods.js';
import {
  AuthError, buildAuthorizeUrl, changeLocalPassword, ensureOidcReady, handleOidcCallback,
  loadPrincipal, localLogin, oidcEnabled,
  type Principal,
} from '../modules/auth/auth.js';
import {
  destroySession, loadSession, sessionFingerprint, sessionStoreHealthy, sessionStoreKind,
} from '../modules/auth/session.js';
import { resolveScope, scopeIsUnrestricted, type ScopeEntry } from '../modules/authz/scope.js';
import { recordAudit, listAudit, verifyAuditChain } from '../modules/audit/audit.js';
import {
  DrillTokenError, executeDrill, issueDrillToken, openDrillToken, type DrillPredicate,
} from '../modules/analytics/drill.js';
import { CHART_BY_ID, CHART_META } from '../modules/analytics/charts.js';
import { getFindings, publishVersion } from '../modules/ingest/pipeline.js';
import { type DiscoveredFile } from '../modules/ingest/sources.js';
import { IngestWorkerError, runIngestIsolated } from '../modules/ingest/isolated.js';
import {
  INGEST_LOCK_KEY, diagnoseMissing, withIngestLock,
} from '../modules/ingest/share_poller.js';
import { archiveSummary } from '../modules/ingest/archive.js';
import { notify } from '../modules/notify/mailer.js';
import { ingestFailureBody } from '../modules/notify/messages.js';
import { kpiThreshold } from '../modules/analytics/mart_parity.js';
import { loadRuleSnapshot, listRuleHistory, setRule } from '../modules/admin/rules.js';
import {
  queryDetail, DETAIL_COLUMNS, DETAIL_QUERY_PARAMS, parseDetailQuery,
  describeDetailFilters, isAgeBand, isMoneyState, detailCatalog, detailLookup,
} from '../modules/analytics/detail.js';
import {
  buildExportWorkbook, exportFileName, MAX_EXPORT_ROWS,
} from '../modules/analytics/export.js';
import {
  describeFilter, isEmptyFilter, parseGlobalFilter, type GlobalFilter,
} from '../modules/analytics/globalfilter.js';
import {
  computeLiveChart, computeLiveChartSeries, computeLiveKpis, globalFilterOptions, liveChartAvailable,
} from '../modules/analytics/live.js';
import { mountExtraRoutes } from './routes_extra.js';

/** Drop cached results of the current version and re-warm the default view in the background. */
function refreshResultCache(): void {
  clearResultCache();
  void warmDefaultView().catch(() => undefined);
}

const env = loadEnv();

// ─────────────────────────────────────────────────────────────── middleware

interface Ctx {
  principal: Principal;
  scope: ScopeEntry[];
  sid: string;
  /** How THIS session signed in - a Hub session never owes a password change. */
  authMethod: 'sso' | 'local';
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      ctx?: Ctx;
      requestId?: string;
    }
  }
}

/** A failed ingest thread, as a problem the operator can read (26 Nov 2026). */
function asIngestProblem(e: unknown): unknown {
  return e instanceof IngestWorkerError ? new HttpProblem(500, 'ingest-failed', 'The load failed', e.message) : e;
}

export class HttpProblem extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    public readonly title: string,
    public readonly detail?: string,
  ) {
    super(title);
  }
}

/** Reachable while must_change_password is set — nothing else is. */
const PASSWORD_CHANGE_ALLOWLIST = new Set([
  '/api/v1/me',
  '/auth/local/change-password',
  '/auth/logout',
]);

function pub(handler: (req: Request, res: Response) => Promise<void> | void) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      await handler(req, res);
    } catch (e) {
      next(e);
    }
  };
}

/**
 * Endpoints that return totals over ALL data. They are not yet computed per
 * data scope, so a user whose scope is narrower than everything must not get
 * them - they would see figures for plants and companies outside their grant
 * (security review SEC-S-06). Every grant today is ('*','*','*'), so nobody is
 * affected now; this keeps the User Access scope editor from silently leaking
 * the day someone is narrowed. Row-level routes (drill, rows, detail, export)
 * ARE scope-filtered and stay open.
 */
const FULL_SCOPE_PREFIXES = [
  // Not /api/v1/openitems/ (11 Dec 2026): its summary is row-scoped like the
  // Detail Table, so a plant-scoped Store user sees their own backlog.
  '/api/v1/kpi', '/api/v1/chart', '/api/v1/filters', '/api/v1/exec/',
  '/api/v1/snapshot', '/api/v1/coupa/', '/api/v1/admin/fx', '/api/v1/entity/', '/api/v1/custom/',
  '/api/v1/master',
];

/**
 * API routes that belong to ONE page of the page-permission matrix. The matrix
 * used to hide tabs only; a user with 'none' on a page could still call its
 * API (security review SEC-S-07). Shared endpoints (KPIs, charts, drills, the
 * 360 popups that open from many pages) are deliberately not listed - they
 * serve every page. Writes need 'edit', reads 'view'.
 */
const PAGE_ROUTES: [string, PageKey][] = [
  ['/api/v1/exec/', 'execsummary'],
  ['/api/v1/coupa/sourcing', 'coupa_src'],
  ['/api/v1/coupa/invoices', 'coupa_inv'],
  ['/api/v1/sap-dp', 'coupa_inv'],
  ['/api/v1/master', 'master'],
  ['/api/v1/admin/master/', 'master'],
  ['/api/v1/entity/vendors', 'vendors'],
  ['/api/v1/entity/vendor-pivot', 'vendors'],
  ['/api/v1/entity/vendor-otd', 'vendors'],
  ['/api/v1/entity/material-groups', 'materials'],
];
// Not listed, on purpose: /openitems/summary (the sidebar badge on every page),
// /custom/saved (layouts load on every page), /dataset/:id/validation (inline
// findings on every tab) and /detail (the Detail Table is embedded in Open
// Items). Guarding them would break pages the user IS allowed to see; their
// rows are scope-filtered regardless.

function pageFor(path: string): PageKey | null {
  for (const [prefix, key] of PAGE_ROUTES) if (path === prefix || path.startsWith(prefix)) return key;
  return null;
}

function role(min: Role, handler: (req: Request, res: Response, ctx: Ctx) => Promise<void> | void) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const session = await loadSession(req);
      if (!session) {
        throw new HttpProblem(401, 'not-authenticated', 'Not signed in');
      }
      const principal = await loadPrincipal(session.data.userId);
      if (!principal) {
        throw new HttpProblem(401, 'not-authenticated', 'Session no longer valid');
      }
      const rank = Math.max(...principal.roles.map((r) => ROLE_RANK[r] ?? 0), 0);
      if (rank < ROLE_RANK[min]) {
        await recordAudit({
          action: 'authz.denied', actorUserId: principal.userId, actorEmail: principal.email,
          outcome: 'denied', detail: { required: min, path: req.path }, ip: req.ip,
        });
        throw new HttpProblem(403, 'insufficient-role', `Requires ${min}`);
      }
      // Forced rotation (011): while the flag is set the ONLY reachable
      // endpoints are the ones needed to change it. Enforced here, in the one
      // guard every authenticated route goes through — not merely in the UI.
      // Not for a Hub session: it did not use a password, so a temporary one
      // (e.g. issued by an admin later) is no reason to block it.
      if (principal.mustChangePassword && session.data.authMethod !== 'sso'
          && !PASSWORD_CHANGE_ALLOWLIST.has(req.path)) {
        throw new HttpProblem(
          403, 'password-change-required',
          'Your temporary password must be changed before using the application.',
        );
      }
      const scope = await resolveScope(principal.userId);
      if (scope.length > 0 && !scopeIsUnrestricted(scope)
          && FULL_SCOPE_PREFIXES.some((p) => req.path === p || req.path.startsWith(p))) {
        throw new HttpProblem(
          403, 'scope-restricted', 'This view summarises all data',
          'Your data access covers part of the data, and this summary is not yet computed per scope. '
            + 'Use the Detail Table, which shows exactly the rows you may see.',
        );
      }
      const page = pageFor(req.path);
      if (page && rank < ROLE_RANK.admin) {
        const need = req.method === 'GET' ? 'view' : 'edit';
        if (!allows(await resolvePages(principal.userId, principal.roles), page, need)) {
          await recordAudit({
            action: 'authz.denied', actorUserId: principal.userId, actorEmail: principal.email,
            outcome: 'denied', detail: { page, need, path: req.path }, ip: req.ip,
          });
          throw new HttpProblem(403, 'page-not-permitted', `Your access does not include this page (${page})`);
        }
      }
      const ctx: Ctx = { principal, scope, sid: session.sid, authMethod: session.data.authMethod };
      req.ctx = ctx;
      await handler(req, res, ctx);
    } catch (e) {
      next(e);
    }
  };
}

/**
 * Analyst, OR a viewer whom the page matrix grants Open Items (11 Dec 2026).
 *
 * BUH and Store users sign in through the Hub with the viewer role, and are
 * given Open Items in Admin -> Page Permission. The page reads the Open Items
 * summary, the Detail rows it embeds, the card drills and the inline findings,
 * all analyst routes - so without this the page would open and stay empty.
 * Rows are scope-filtered as for everyone else.
 */
function analystOrOpenItems(handler: (req: Request, res: Response, ctx: Ctx) => Promise<void> | void) {
  return role('viewer', async (req, res, ctx) => {
    const rank = Math.max(...ctx.principal.roles.map((r) => ROLE_RANK[r] ?? 0), 0);
    if (rank < ROLE_RANK.analyst
        && !allows(await resolvePages(ctx.principal.userId, ctx.principal.roles), 'openitems', 'view')) {
      await recordAudit({
        action: 'authz.denied', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
        outcome: 'denied', detail: { required: 'analyst or openitems:view', path: req.path }, ip: req.ip,
      });
      throw new HttpProblem(403, 'insufficient-role', 'Requires analyst, or Open Items in your page access');
    }
    await handler(req, res, ctx);
  });
}

/**
 * The same session + role test as role(), as a plain middleware, for routes
 * whose body is parsed by a middleware that would otherwise run first. The
 * upload route used to let multer buffer up to 10 x 60 MB into memory for an
 * anonymous caller before role('steward') ever looked (security review
 * SEC-S-11). role() still runs afterwards and does the audit and scope work.
 */
function preAuth(min: Role) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const session = await loadSession(req);
      if (!session) throw new HttpProblem(401, 'not-authenticated', 'Not signed in');
      const principal = await loadPrincipal(session.data.userId);
      if (!principal) throw new HttpProblem(401, 'not-authenticated', 'Session no longer valid');
      const rank = Math.max(...principal.roles.map((r) => ROLE_RANK[r] ?? 0), 0);
      if (rank < ROLE_RANK[min]) throw new HttpProblem(403, 'insufficient-role', `Requires ${min}`);
      next();
    } catch (e) {
      next(e);
    }
  };
}

/** UPLOAD_MAX_BATCH_MB across all files of one request (it was declared, never enforced). */
function batchLimit() {
  return (req: Request, _res: Response, next: NextFunction) => {
    const files = (req.files ?? []) as Express.Multer.File[];
    const total = files.reduce((n, f) => n + f.size, 0);
    if (total > env.UPLOAD_MAX_BATCH_MB * 1024 * 1024) {
      return next(new HttpProblem(413, 'batch-too-large',
        `The files total ${Math.round(total / 1048576)} MB, over the ${env.UPLOAD_MAX_BATCH_MB} MB limit for one upload`));
    }
    next();
  };
}

/**
 * A writable spool root. The configured path is a mounted volume; if it was
 * created before the image set its ownership it is root-owned and this process
 * (uid 1001) cannot write there. Rather than failing every manual upload, fall
 * back to the OS temp dir and say so — spooled files are request-scoped and
 * deleted when the batch reaches a terminal state, so durability is irrelevant.
 */
let spoolRootCache: string | null = null;
async function spoolRoot(): Promise<string> {
  if (spoolRootCache) return spoolRootCache;
  const configured = env.UPLOAD_SPOOL_PATH;
  try {
    await mkdir(configured, { recursive: true });
    const probe = join(configured, `.probe-${randomUUID()}`);
    await writeFile(probe, '');
    await unlink(probe).catch(() => undefined);
    spoolRootCache = configured;
  } catch (err) {
    const fallback = join(tmpdir(), 'pct-spool');
    await mkdir(fallback, { recursive: true });
    process.stderr.write(
      `WARNING: upload spool ${configured} is not writable ` +
      `(${err instanceof Error ? err.message : String(err)}); using ${fallback}. ` +
      `Fix the volume's ownership to uid 1001 to silence this.
`,
    );
    spoolRootCache = fallback;
  }
  return spoolRootCache;
}

// ────────────────────────────────────────────────────────────── helpers

async function currentVersion(): Promise<{
  id: number; asOfDate: string; publishedAt: string; asOfSource: string; fxPolicy: string;
  ruleSnapshot: Record<string, unknown>; sourceKind: 'synology' | 'manual';
  publishedBy: string | null; batchId: number; feedRowCounts: Record<string, number>;
  feedRowDeltas: Record<string, number> | null; metrics: Record<string, unknown>;
} | null> {
  const r = await queryOne<{
    id: number; as_of_date: string; published_at: string; as_of_source: string; fx_policy: string;
    rule_snapshot: Record<string, unknown>; source_kind: 'synology' | 'manual'; email: string | null;
    batch_id: number; feed_row_counts: Record<string, number>;
    feed_row_deltas: Record<string, number> | null; metrics: Record<string, unknown>;
  }>(
    `SELECT v.id, v.as_of_date, v.published_at, v.as_of_source, v.fx_policy, v.rule_snapshot,
            b.source_kind, u.email, v.batch_id, v.feed_row_counts, v.feed_row_deltas, v.metrics
       FROM core.dataset_pointer p
       JOIN core.dataset_version v ON v.id = p.current_version_id
       JOIN ingest.batch b ON b.id = v.batch_id
       LEFT JOIN app.app_user u ON u.id = v.published_by
      WHERE p.id = 1`,
  );
  if (!r) return null;
  return {
    id: r.id,
    asOfDate: r.as_of_date,
    publishedAt: new Date(r.published_at).toISOString(),
    asOfSource: r.as_of_source,
    fxPolicy: r.fx_policy,
    ruleSnapshot: r.rule_snapshot,
    sourceKind: r.source_kind,
    publishedBy: r.email,
    batchId: r.batch_id,
    feedRowCounts: r.feed_row_counts,
    feedRowDeltas: r.feed_row_deltas,
    metrics: r.metrics,
  };
}

function requireScope(ctx: Ctx): void {
  if (ctx.scope.length === 0) {
    throw new HttpProblem(
      403,
      'scope-empty',
      'No data access granted',
      'Your account has no data scope. Ask an administrator to grant access.',
    );
  }
}

// ───────────────────────────────────────────────────────────────── router

export function buildRouter(): Router {
  const r = express.Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    // FEEDS.length, not 6: the bundle grew by four optional reference files
    // (018) and multer silently rejects the surplus, which would surface as a
    // confusing "incomplete bundle" for a user who selected all ten.
    limits: {
      fileSize: env.UPLOAD_MAX_FILE_MB * 1024 * 1024, files: FEEDS.length,
      // No form fields are expected beyond the files themselves.
      fields: 20, fieldSize: 64 * 1024, parts: FEEDS.length + 20,
    },
  });

  // ── auth ──

  r.get('/auth/oidc/login', pub(async (req, res) => {
    if (!oidcEnabled()) {
      throw new HttpProblem(404, 'not-found', 'SSO is not configured in this environment');
    }
    // Discovery may have failed at boot (Hub down / booted later): retry here,
    // and answer 503 while it stays unreachable so the login page hides the
    // SSO button instead of offering a dead link. Local login is unaffected.
    if (!(await ensureOidcReady())) {
      throw new HttpProblem(503, 'sso-unavailable', 'The DWS Hub is not reachable right now');
    }
    res.redirect(302, await buildAuthorizeUrl(req.query.returnTo as string | undefined));
  }));

  r.get('/auth/oidc/callback', pub(async (req, res) => {
    if (!oidcEnabled()) throw new HttpProblem(404, 'not-found', 'SSO is not configured');
    if (!(await ensureOidcReady())) {
      throw new HttpProblem(503, 'sso-unavailable', 'The DWS Hub is not reachable right now');
    }
    let out;
    try {
      out = await handleOidcCallback(
        {
          code: req.query.code as string | undefined,
          state: req.query.state as string | undefined,
          // Present ONLY in the IdP-initiated flow: the Hub created the PKCE
          // challenge itself. Branching on this is what makes both flows work.
          code_verifier: req.query.code_verifier as string | undefined,
        },
        req,
        res,
      );
    } catch (e) {
      // A refused SSO sign-in is a page the person reads in the browser, not an
      // API error: say why, in words, instead of a bare 500 JSON body.
      if (!(e instanceof AuthError)) throw e;
      await recordAudit({
        action: 'auth.login', outcome: 'failure', ip: req.ip,
        detail: { method: 'sso', reason: e.message.slice(0, 300) },
      });
      const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
      res.status(e.code === 'disabled' ? 403 : 401).type('html').send(
        `<!doctype html><meta charset="utf-8"><title>Sign-in failed</title>`
        + `<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#1f2a3c">`
        + `<h1 style="font-size:1.4rem">Sign-in through the DWS Hub did not complete</h1>`
        + `<p>${esc(e.code === 'invalid-credentials' && /e-mail|email|Hub/.test(e.message) ? e.message : 'The sign-in could not be verified. Please try again from the Hub.')}</p>`
        + `<p><a href="/">Back to the Procurement Control Tower sign-in page</a></p></body>`,
      );
      return;
    }
    // 303 so the browser issues a GET carrying the fresh cookie.
    res.redirect(303, out.returnTo);
  }));

  r.post('/auth/local/login', pub(async (req, res) => {
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
    if (!email || !password) throw new HttpProblem(400, 'invalid-body', 'email and password are required');
    try {
      const principal = await localLogin(email, password, req, res);
      res.json({ userId: principal.userId, email: principal.email, displayName: principal.displayName });
    } catch (e) {
      if (e instanceof AuthError) {
        // 'disabled' is only ever thrown AFTER the password verified, so its
        // message is safe to pass through; 401 keeps one uniform sentence so a
        // wrong password and an unknown user stay indistinguishable.
        const status = e.code === 'account-locked' ? 423 : e.code === 'disabled' ? 403 : 401;
        throw new HttpProblem(
          status, e.code, 'Sign-in failed',
          status === 401 ? 'Invalid email or password.' : e.message,
        );
      }
      throw e;
    }
  }));

  r.post('/auth/local/change-password', role('viewer', async (req, res, ctx) => {
    const { currentPassword, newPassword } = (req.body ?? {}) as {
      currentPassword?: string; newPassword?: string;
    };
    if (!currentPassword || !newPassword) {
      throw new HttpProblem(400, 'invalid-body', 'currentPassword and newPassword are required');
    }
    try {
      await changeLocalPassword(ctx.principal.userId, currentPassword, newPassword, ctx.sid);
    } catch (e) {
      if (e instanceof AuthError) {
        await recordAudit({
          action: 'auth.password_change', actorUserId: ctx.principal.userId,
          actorEmail: ctx.principal.email, outcome: 'failure',
          detail: { reason: e.message }, ip: req.ip,
        });
        throw new HttpProblem(400, 'invalid-credentials', e.message);
      }
      throw e;
    }
    await recordAudit({
      action: 'auth.password_change', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success', detail: {}, ip: req.ip,
    });
    res.json({ ok: true });
  }));

  r.post('/auth/logout', pub(async (req, res) => {
    const session = await loadSession(req);
    if (session) {
      await destroySession(res, session.sid, session.data.userId);
      await recordAudit({ action: 'auth.logout', actorUserId: session.data.userId, outcome: 'success', ip: req.ip });
    }
    res.status(204).end();
  }));

  r.get('/api/v1/me', role('viewer', async (_req, res, ctx) => {
    const caps = ['view'];
    const rank = Math.max(...ctx.principal.roles.map((x) => ROLE_RANK[x] ?? 0), 0);
    if (rank >= ROLE_RANK.analyst) caps.push('drill', 'export');
    if (rank >= ROLE_RANK.steward) caps.push('ingest');
    if (rank >= ROLE_RANK.admin) caps.push('admin', 'publish');
    res.json({
      userId: ctx.principal.userId,
      email: ctx.principal.email,
      displayName: ctx.principal.displayName,
      authMethod: ctx.principal.authMethod,
      roles: ctx.principal.roles,
      scope: ctx.scope,
      capabilities: caps,
      department: ctx.principal.department,
      jobRole: ctx.principal.jobRole,
      pages: await resolvePages(ctx.principal.userId, ctx.principal.roles),
      // The browser shows the change-password screen from this flag; never to
      // a Hub session.
      mustChangePassword: ctx.principal.mustChangePassword && ctx.authMethod !== 'sso',
      ssoEnabled: oidcEnabled(),
      // The Hub user id (OIDC `sub`) of an SSO user, for the Hub SDK's
      // identify call (11 Nov 2026). Null for a local-password user.
      hubSubject: (await queryOne<{ s: string | null }>(
        'SELECT sso_subject AS s FROM app.app_user WHERE id = $1', [ctx.principal.userId],
      ))?.s ?? null,
    });
  }));


  // ── per-user UI preferences (v1 used browser localStorage) ──

  r.get('/api/v1/me/preferences/:key', role('viewer', async (req, res, ctx) => {
    const row = await queryOne<{ pref_value: unknown }>(
      `SELECT pref_value FROM app.user_preference WHERE user_id = $1 AND pref_key = $2`,
      [ctx.principal.userId, req.params.key],
    );
    res.json({ key: req.params.key, value: row?.pref_value ?? null });
  }));

  r.put('/api/v1/me/preferences/:key', role('viewer', async (req, res, ctx) => {
    const value = (req.body ?? {}).value;
    if (value === undefined) throw new HttpProblem(400, 'invalid-body', 'value is required');
    // Bounded per user (security review SEC-S-34): a sane key, at most 64 KB a
    // value and 200 keys - enough for every layout and view the app saves.
    const pkey = String(req.params.key ?? '');
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(pkey)) throw new HttpProblem(400, 'invalid-key', 'Invalid preference key');
    if (JSON.stringify(value).length > 64 * 1024) throw new HttpProblem(413, 'too-large', 'Preference value over 64 KB');
    const count = await queryOne<{ n: number; has: boolean }>(
      `SELECT count(*)::int AS n, coalesce(bool_or(pref_key = $2), false) AS has
         FROM app.user_preference WHERE user_id = $1`,
      [ctx.principal.userId, pkey],
    );
    if (!count?.has && (count?.n ?? 0) >= 200) throw new HttpProblem(409, 'too-many', 'Too many saved preferences');
    await query(
      `INSERT INTO app.user_preference (user_id, pref_key, pref_value)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (user_id, pref_key)
         DO UPDATE SET pref_value = EXCLUDED.pref_value, updated_at = now()`,
      [ctx.principal.userId, req.params.key, JSON.stringify(value)],
    );
    res.json({ key: req.params.key, value });
  }));

  // ── dataset & freshness ──

  r.get('/api/v1/dataset/current', role('viewer', async (_req, res) => {
    const v = await currentVersion();
    if (!v) {
      res.json({ datasetVersionId: null, state: 'no_data', message: 'No dataset has been published yet.' });
      return;
    }
    const findings = await getFindings(v.batchId);
    const caveats = findings.filter((f) => f.severity === 'CAVEAT');
    const today = new Date().toISOString().slice(0, 10);
    const base: FreshnessState = freshnessState(v.asOfDate, today, {
      ageingDays: Number(v.ruleSnapshot['freshness.ageing_days'] ?? 3),
      staleDays: Number(v.ruleSnapshot['freshness.stale_days'] ?? 7),
    });

    const files = await query<{ detected_feed: string; original_filename: string; row_count: number; sha256: string }>(
      `SELECT detected_feed, original_filename, row_count, sha256
         FROM ingest.batch_file WHERE batch_id = $1 AND detected_feed IS NOT NULL`,
      [v.batchId],
    );

    // v1's Overview header shows the requisition-date span of the data.
    const prRange = await queryOne<{ min: string | null; max: string | null }>(
      `SELECT min(requisition_date)::text AS min, max(requisition_date)::text AS max
         FROM core.fact_pr_item WHERE dataset_version_id = $1`,
      [v.id],
    );

    // The PO commitment period, which is NOT prDateRange. Requisitions in this
    // extract reach back to 2023 while the orders are 2026 — so an Executive
    // Summary headed with the PR span would claim a period the value figures do
    // not cover. Same population as the page: purchase lines only.
    const poRange = await queryOne<{ min: string | null; max: string | null }>(
      `SELECT min(document_date)::text AS min, max(document_date)::text AS max
         FROM core.fact_po_line
        WHERE dataset_version_id = $1 AND NOT is_sto AND NOT is_deleted`,
      [v.id],
    );

    res.json({
      datasetVersionId: v.id,
      prDateRange: prRange && prRange.min ? { from: prRange.min, to: prRange.max } : null,
      poDateRange: poRange && poRange.min ? { from: poRange.min, to: poRange.max } : null,
      asOfDate: v.asOfDate,
      asOfSource: v.asOfSource,
      publishedAt: v.publishedAt,
      publishedBy: v.publishedBy,
      sourceKind: v.sourceKind,
      sourceLabel: v.sourceKind === 'synology' ? 'Share folder sync' : `Manual upload${v.publishedBy ? ` — ${v.publishedBy}` : ''}`,
      // Caveats override the time-based state: the reader needs to know a KPI is
      // disabled more urgently than that the data is two days old.
      freshnessState: caveats.length > 0 ? 'caveats' : base,
      timeFreshness: base,
      fxPolicy: v.fxPolicy,
      feeds: files.map((f) => ({
        feed: f.detected_feed,
        filename: f.original_filename,
        rowCount: f.row_count,
        rowDelta: v.feedRowDeltas?.[f.detected_feed] ?? null,
        sha256Short: f.sha256.slice(0, 8),
      })),
      validationSummary: {
        blocker: findings.filter((f) => f.severity === 'BLOCKER').length,
        caveat: caveats.length,
        warning: findings.filter((f) => f.severity === 'WARNING').length,
        info: findings.filter((f) => f.severity === 'INFO').length,
      },
      activeCaveats: caveats.map((c) => ({
        ruleId: c.ruleId,
        message: c.message,
        disablesKpis: c.disablesKpis,
      })),
      ruleSnapshot: v.ruleSnapshot,
      metrics: v.metrics,
    });
  }));

  r.get('/api/v1/dataset/versions', role('viewer', async (_req, res) => {
    const rows = await query(
      `SELECT v.id, v.as_of_date AS "asOfDate", v.published_at AS "publishedAt", v.status,
              b.source_kind AS "sourceKind", u.email AS "publishedBy",
              (SELECT sum(x)::int FROM jsonb_each_text(v.feed_row_counts) AS t(k, x2),
                      LATERAL (SELECT x2::int AS x) s) AS "rowTotal"
         FROM core.dataset_version v
         JOIN ingest.batch b ON b.id = v.batch_id
         LEFT JOIN app.app_user u ON u.id = v.published_by
        ORDER BY v.id DESC LIMIT 25`,
    );
    res.json({ versions: rows, retained: env.DATASET_VERSIONS_RETAINED });
  }));

  r.get('/api/v1/dataset/:id/validation', analystOrOpenItems(async (req, res) => {
    const id = Number(req.params.id);
    const v = await queryOne<{ batch_id: number }>(
      `SELECT batch_id FROM core.dataset_version WHERE id = $1`,
      [id],
    );
    if (!v) throw new HttpProblem(404, 'not-found', 'Dataset version not found');
    res.json({ datasetVersionId: id, batchId: v.batch_id, findings: await memo(id, ['findings', v.batch_id], () => getFindings(v.batch_id)) });
  }));

  // ── KPIs ──

  r.get('/api/v1/filters', role('viewer', async (_req, res, ctx) => {
    requireScope(ctx);
    const v = await currentVersion();
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset');
    res.json({ datasetVersionId: v.id, ...(await memo(v.id, ['filters'], () => globalFilterOptions(v.id))) });
  }));

  r.get('/api/v1/kpi', role('viewer', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await currentVersion();
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset');

    const gf: GlobalFilter = parseGlobalFilter(req.query as Record<string, unknown>);

    /**
     * Optional `?ids=a,b,c` — return only these KPIs.
     *
     * The dashboard asks for the KPIs of the page being opened rather than all
     * 71 on first paint, and asks again on every page change so the figures are
     * current. Filtering here rather than in the browser is what makes that
     * cheap: under a global filter each KPI is recomputed from the facts, so
     * sending ids turns a full recompute into one for the dozen the page shows.
     *
     * Unknown ids are ignored rather than rejected: a browser running an older
     * build must degrade to "that card is missing", never to a failed request
     * that empties the whole page.
     */
    const idsParam = String((req.query as Record<string, unknown>)['ids'] ?? '').trim();
    const wanted = idsParam === ''
      ? null
      : new Set(idsParam.split(',').map((x) => x.trim()).filter((x) => x !== '').slice(0, 200));

    // A filtered request recomputes from the facts using the SAME spec SQL the
    // mart precomputes. The precomputed path below is untouched, so a bug in the
    // live path cannot affect the default dashboard.
    if (!isEmptyFilter(gf)) {
      const fpLive = sessionFingerprint(ctx.sid);
      // Only the page's own KPIs are computed (24 Nov 2026), each cached on its
      // own - see computeLiveKpis. The grouped builders return their whole
      // group, so the result is still narrowed to what was asked.
      const liveAll = await computeLiveKpis(v.id, gf, wanted);
      const live = wanted ? liveAll.filter((k) => wanted.has(k.kpiId)) : liveAll;
      // A wanted KPI with no live computation is not in liveAll and is listed
      // as unavailable below; one that recomputes live always is.
      const liveIds = new Set(liveAll.map((k) => k.kpiId));

      // The 18 original mart KPIs (cycle times, GR/IR share, expedite, WBS…)
      // have no live recomputation yet. Under a filter they must NOT silently
      // vanish, and they must NOT show their unfiltered value as if filtered —
      // so they render as unavailable with the reason stated.
      const martOnly = await query<{ kpi_id: string; unit: string }>(
        `SELECT kpi_id, unit FROM mart.kpi_value
          WHERE dataset_version_id = $1 ORDER BY kpi_id`,
        [v.id],
      );

      const filteredOut = martOnly
        .filter((m) => !liveIds.has(m.kpi_id))
        .filter((m) => !wanted || wanted.has(m.kpi_id))
        .map((m) => ({
          kpiId: m.kpi_id,
          title: KPI_TITLES[m.kpi_id as keyof typeof KPI_TITLES] ?? m.kpi_id,
          status: 'unavailable' as const,
          value: null,
          numerator: null,
          denominator: null,
          sampleSize: null,
          unit: m.unit,
          currencyBasis: null,
          severity: null,
          statusReason: 'This figure does not support the global filter yet.',
          detail: null,
          drillToken: null,
        }));

      res.json({
        datasetVersionId: v.id,
        asOfDate: v.asOfDate,
        appliedFilters: describeFilter(gf),
        computed: 'live',
        kpis: [
          ...live.map((k) => ({
            kpiId: k.kpiId,
            title: KPI_TITLES[k.kpiId as keyof typeof KPI_TITLES] ?? k.kpiId,
            status: k.status,
            value: k.value,
            numerator: k.numerator,
            denominator: k.denominator,
            sampleSize: k.sampleSize,
            unit: k.unit,
            currencyBasis: k.currencyBasis,
            severity: k.severity,
            threshold: kpiThreshold(k.kpiId),
            statusReason: k.statusReason,
            detail: k.detail,
            drillToken:
              k.drillPredicate && k.status === 'ok'
                ? issueDrillToken(k.drillPredicate as unknown as DrillPredicate, v.id, ctx.scope, fpLive)
                : null,
          })),
          ...filteredOut,
        ],
      });
      return;
    }

    const rows = await query<{
      kpi_id: string; status: string; value_num: number | null; numerator: number | null;
      denominator: number | null; sample_size: number | null; unit: string;
      currency_basis: string | null; severity: string | null; status_reason: string | null;
      detail: Record<string, unknown> | null; drill_predicate: DrillPredicate | null;
    }>(
      `SELECT kpi_id, status, value_num, numerator, denominator, sample_size, unit,
              currency_basis, severity, status_reason, detail, drill_predicate
         FROM mart.kpi_value
        WHERE dataset_version_id = $1
          AND ($2::text[] IS NULL OR kpi_id = ANY($2::text[]))
        ORDER BY kpi_id`,
      [v.id, wanted ? [...wanted] : null],
    );

    const fp = sessionFingerprint(ctx.sid);
    res.json({
      datasetVersionId: v.id,
      asOfDate: v.asOfDate,
      appliedFilters: {},
      computed: 'precomputed',
      kpis: rows.map((k) => ({
        kpiId: k.kpi_id,
        title: KPI_TITLES[k.kpi_id as keyof typeof KPI_TITLES] ?? k.kpi_id,
        status: k.status,
        value: k.value_num,
        numerator: k.numerator,
        denominator: k.denominator,
        sampleSize: k.sample_size,
        unit: k.unit,
        currencyBasis: k.currency_basis,
        severity: k.severity,
        threshold: kpiThreshold(k.kpi_id),
        statusReason: k.status_reason,
        detail: k.detail,
        // A disabled KPI gets no drill token: there is nothing behind it.
        drillToken:
          k.drill_predicate && k.status === 'ok'
            ? issueDrillToken(k.drill_predicate, v.id, ctx.scope, fp)
            : null,
      })),
    });
  }));

  // ── charts ──

  r.get('/api/v1/chart', role('viewer', async (_req, res) => {
    res.json({ charts: CHART_META });
  }));

  r.get('/api/v1/chart/:chartId', role('viewer', async (req, res, ctx) => {
    requireScope(ctx);
    const meta = CHART_BY_ID.get(req.params.chartId!);
    if (!meta) throw new HttpProblem(404, 'not-found', 'Unknown chart');

    const v = await currentVersion();
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset');

    const gf: GlobalFilter = parseGlobalFilter(req.query as Record<string, unknown>);

    // Same rule as the KPI endpoint: filtered requests recompute live from the
    // spec SQL; the precomputed path is left alone.
    if (!isEmptyFilter(gf) && liveChartAvailable(meta.chartId)) {
      // Every series, not just the first: computeLiveChart used to return one,
      // so a filtered multi-series panel silently lost the rest.
      const liveSeries = await memo(v.id, ['chart', meta.chartId, gf], () => computeLiveChartSeries(v.id, meta.chartId, gf));
      if (liveSeries) {
        const fpLive = sessionFingerprint(ctx.sid);
        // Buckets are the UNION across series, ordered by the ordinal the specs
        // assigned. A series may legitimately miss a bucket — a size band with
        // only Delivered rows has no Open segment — so taking them from one
        // series would drop columns from the axis.
        const bucketOrder = new Map<string, { key: string; label: string; ordinal: number }>();
        for (const one of liveSeries) {
          for (const pt of one.points) {
            if (!bucketOrder.has(pt.bucketKey)) {
              bucketOrder.set(pt.bucketKey, {
                key: pt.bucketKey, label: pt.bucketLabel, ordinal: pt.ordinal,
              });
            }
          }
        }
        res.json({
          datasetVersionId: v.id,
          asOfDate: v.asOfDate,
          chartId: meta.chartId,
          title: meta.title,
          unit: meta.unit,
          currencyBasis: null,
          computed: 'live',
          appliedFilters: describeFilter(gf),
          buckets: [...bucketOrder.values()].sort((a, b) => a.ordinal - b.ordinal),
          series: liveSeries.map((one) => ({
            key: one.seriesKey,
            label: one.seriesLabel,
            points: one.points.map((pt) => ({
              bucketKey: pt.bucketKey,
              value: pt.value,
              rowCount: pt.rowCount,
              drillToken: issueDrillToken(
                {
                  ...(pt.drillPredicate as unknown as DrillPredicate),
                  label: `${meta.title} — ${one.seriesLabel} — ${pt.bucketLabel}`,
                },
                v.id,
                ctx.scope,
                fpLive,
              ),
            })),
          })),
          notes: liveSeries.length === 0
            ? ['No rows match the active filter']
            : (meta.notes ?? []),
        });
        return;
      }
    }

    const rows = await query<{
      series_key: string; series_label: string; bucket_key: string; bucket_label: string;
      bucket_ordinal: number; value_num: number | null; row_count: number;
      drill_predicate: DrillPredicate;
    }>(
      `SELECT series_key, series_label, bucket_key, bucket_label, bucket_ordinal,
              value_num, row_count, drill_predicate
         FROM mart.chart_series
        WHERE dataset_version_id = $1 AND chart_id = $2
        ORDER BY bucket_ordinal, series_key`,
      [v.id, meta.chartId],
    );

    const fp = sessionFingerprint(ctx.sid);
    const bucketMap = new Map<string, { key: string; label: string; ordinal: number }>();
    const seriesMap = new Map<string, { key: string; label: string; points: unknown[] }>();

    for (const row of rows) {
      if (!bucketMap.has(row.bucket_key)) {
        bucketMap.set(row.bucket_key, {
          key: row.bucket_key,
          label: row.bucket_label,
          ordinal: row.bucket_ordinal,
        });
      }
      let s = seriesMap.get(row.series_key);
      if (!s) {
        s = { key: row.series_key, label: row.series_label, points: [] };
        seriesMap.set(row.series_key, s);
      }
      s.points.push({
        bucketKey: row.bucket_key,
        value: row.value_num,
        // The count the drill will return — asserted equal in CI for every chart.
        rowCount: row.row_count,
        drillToken: issueDrillToken(
          { ...row.drill_predicate, label: `${meta.title} — ${row.bucket_label}` },
          v.id,
          ctx.scope,
          fp,
        ),
      });
    }

    // Charts without a live recomputation path fall back to the precomputed
    // (unfiltered) series. Showing an unfiltered figure while a filter is
    // active would be silently wrong, so the fallback is declared.
    const filterNotApplied =
      !isEmptyFilter(gf) && !liveChartAvailable(meta.chartId)
        ? ['⚠ Global filter NOT applied to this chart — showing all data']
        : [];

    res.json({
      datasetVersionId: v.id,
      asOfDate: v.asOfDate,
      chartId: meta.chartId,
      title: meta.title,
      unit: meta.unit,
      currencyBasis: null,
      computed: 'precomputed',
      buckets: [...bucketMap.values()].sort((a, b) => a.ordinal - b.ordinal),
      series: [...seriesMap.values()],
      notes: [
        ...filterNotApplied,
        ...(rows.length === 0
          ? ['No rows with the required dates in this dataset']
          : (meta.notes ?? [])),
      ],
    });
  }));

  // ── drill ──

  r.get('/api/v1/drill/:token', analystOrOpenItems(async (req, res, ctx) => {
    const limit = qint(req.query.limit, 100, 1, 1000);
    const offset = qint(req.query.cursor, 0, 0, 1_000_000_000);
    try {
      const payload = openDrillToken(req.params.token!, sessionFingerprint(ctx.sid), ctx.scope);
      const sortKey = req.query.sort === undefined ? null : String(req.query.sort);
      const sort = sortKey === null ? null
        : { key: sortKey, dir: String(req.query.dir) === 'desc' ? 'desc' as const : 'asc' as const };
      const extra = req.query.cols === undefined ? []
        : String(req.query.cols).split(',').map((x) => x.trim()).filter((x) => x.startsWith('dt_')).slice(0, 100);
      const page = await executeDrill(payload, limit, offset, sort, extra);
      res.json({ ...page, asOfDate: (await currentVersion())?.asOfDate ?? null });
    } catch (e) {
      if (e instanceof DrillTokenError) {
        if (e.code === 'foreign') {
          await recordAudit({
            action: 'drill.token_replay', actorUserId: ctx.principal.userId,
            actorEmail: ctx.principal.email, outcome: 'denied', ip: req.ip,
          });
          throw new HttpProblem(403, 'drill-token-foreign', 'Drill token does not belong to this session');
        }
        throw new HttpProblem(
          401,
          e.code === 'expired' ? 'drill-token-expired' : 'drill-token-invalid',
          e.code === 'expired' ? 'Drill token expired' : 'Invalid drill token',
        );
      }
      throw e;
    }
  }));

  /**
   * Drill panel -> Excel.
   *
   * The token IS the filter: it carries the stored predicate of the figure
   * that was clicked, so the export needs no query parameters and cannot
   * disagree with the panel. Columns are the grain's own, which is what the
   * panel shows -- there is no column chooser there to honour.
   *
   * The panel pages 200 rows at a time; this returns every row the figure
   * counts, up to the export cap, which is the point of the button.
   */
  r.get('/api/v1/drill/:token/export.xlsx', role('analyst', async (req, res, ctx) => {
    try {
      const payload = openDrillToken(req.params.token!, sessionFingerprint(ctx.sid), ctx.scope);
      // The panel's sort, so the file is in the order on screen.
      const sortKey = req.query.sort === undefined ? null : String(req.query.sort);
      // The Detail columns shown on screen come along (27 Nov 2026).
      const extraKeys = req.query.cols === undefined ? []
        : String(req.query.cols).split(',').map((x) => x.trim()).filter((x) => x.startsWith('dt_')).slice(0, 100);
      const page = await executeDrill(payload, MAX_EXPORT_ROWS, 0, sortKey === null ? null
        : { key: sortKey, dir: String(req.query.dir) === 'desc' ? 'desc' : 'asc' }, extraKeys);
      const v = await currentVersion();

      // The panel's heading, so the file is named after the figure the user
      // clicked ("Total PO Amount") rather than after the stored predicate
      // ("po_line: notSto=true, notDeleted=true"). Tokens issued for KPI cards
      // carry no label of their own, so the server cannot know it.
      //
      // Cosmetic only, and treated as such: it names the file and titles the
      // sheet, while the authoritative description of what the rows ARE stays
      // server-derived and is recorded below as "Figure". Trimmed and stripped
      // of control characters because it reaches a Content-Disposition header.
      const clientLabel = req.query.label === undefined
        ? null
        : String(req.query.label).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
      const title = clientLabel || page.label;

      const filters: Array<[string, string]> = Object.entries(payload.filters ?? {})
        .map(([k, val]) => [k, typeof val === 'object' ? JSON.stringify(val) : String(val)]);
      filters.unshift(['Figure', page.label]);
      if (page.note) filters.push(['Note', page.note]);
      if (page.totals?.idrSum !== null && page.totals?.idrSum !== undefined) {
        const what = page.totals.basis === 'still_to_deliver' ? ', still to deliver'
          : page.totals.basis === 'still_to_invoice' ? ', still to invoice' : '';
        filters.push([page.grain === 'po_line' ? `Total (IDR, every currency at the dataset rate${what})`
          : 'Total (IDR)', String(page.totals.idrSum)]);
      }
      // Stated rather than omitted: a USD total the panel refused to show
      // because some lines have no rate must not look like a zero here.
      if (page.totals) {
        filters.push([
          'Total (USD)',
          page.totals.usdComplete && page.totals.usdSum !== null
            ? String(page.totals.usdSum)
            : 'not shown \u2014 some lines have no FX rate',
        ]);
      }

      // The panel's chosen columns in the panel's order (7 Oct 2026); unknown
      // keys are dropped rather than failing the download, and none chosen
      // means every column, as before.
      const wanted = req.query.cols === undefined ? []
        : String(req.query.cols).split(',').map((x) => x.trim()).filter((x) => x !== '');
      const byKey = new Map([...page.columns, ...(page.extraColumns ?? [])].map((c) => [c.key, c]));
      const picked = wanted.map((k) => byKey.get(k)).filter((c): c is NonNullable<typeof c> => c !== undefined);
      const wb = buildExportWorkbook(picked.length > 0 ? picked : page.columns, page.rows, {
        sheetName: 'Rows',
        title,
        datasetVersionId: payload.v,
        asOfDate: v?.asOfDate ?? '',
        generatedBy: ctx.principal.email,
        totalRows: page.totalCount,
        filters,
      });

      await recordAudit({
        action: 'drill.export', actorUserId: ctx.principal.userId,
        actorEmail: ctx.principal.email, outcome: 'success',
        detail: {
          datasetVersionId: payload.v,
          grain: payload.grain,
          label: page.label,
          rows: page.rows.length,
          totalRows: page.totalCount,
          truncated: page.totalCount > page.rows.length,
        },
        ip: req.ip,
      });

      res.setHeader('Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition',
        `attachment; filename="${exportFileName(title)}"`);
      res.setHeader('X-Export-Rows', String(page.rows.length));
      res.setHeader('X-Export-Total', String(page.totalCount));
      res.send(wb);
    } catch (e) {
      // Same token errors as the panel itself, so an expired link explains
      // itself the same way rather than arriving as a broken download.
      if (e instanceof DrillTokenError) {
        if (e.code === 'foreign') {
          await recordAudit({
            action: 'drill.token_replay', actorUserId: ctx.principal.userId,
            actorEmail: ctx.principal.email, outcome: 'denied', ip: req.ip,
          });
          throw new HttpProblem(403, 'drill-token-foreign', 'Drill token does not belong to this session');
        }
        throw new HttpProblem(
          401,
          e.code === 'expired' ? 'drill-token-expired' : 'drill-token-invalid',
          e.code === 'expired' ? 'Drill token expired' : 'Invalid drill token',
        );
      }
      throw e;
    }
  }));

  // ── detail rows ──

  r.get('/api/v1/rows', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await currentVersion();
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset');

    const grain = (req.query.grain as string) ?? 'po_line';
    if (!['pr_item', 'po_line', 'gr_posting'].includes(grain)) {
      throw new HttpProblem(400, 'invalid-parameter', 'Unsupported grain');
    }
    const filters: Record<string, unknown> = {};
    if (req.query.status) filters['status'] = String(req.query.status);
    if (req.query.plant) filters['plant'] = String(req.query.plant);

    const payload = openDrillToken(
      issueDrillToken({ grain: grain as DrillPredicate['grain'], filters, label: 'Detail table' }, v.id, ctx.scope, sessionFingerprint(ctx.sid)),
      sessionFingerprint(ctx.sid),
      ctx.scope,
    );
    const page = await executeDrill(
      payload,
      qint(req.query.limit, 100, 1, 1000),
      qint(req.query.cursor, 0, 0, 1_000_000_000),
    );
    res.json({ ...page, asOfDate: v.asOfDate, appliedFilters: filters });
  }));


  // ── detail table (v1 pg-dt, 41 columns) ──

  r.get('/api/v1/detail/columns', analystOrOpenItems(async (_req, res) => {
    res.json({ columns: DETAIL_COLUMNS.map(({ sql: _s, ...rest }) => rest) });
  }));

  /**
   * Detail columns for rows another table already holds (27 Nov 2026): the
   * entity popups' PO lists ask for the Detail columns their reader added.
   * GET with no body returns the catalog; POST {grain, keys, cols} the values.
   */
  r.get('/api/v1/detail/catalog', analystOrOpenItems(async (_req, res) => {
    res.json({ columns: detailCatalog() });
  }));

  r.post('/api/v1/detail/lookup', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await currentVersion();
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset');
    const b = (req.body ?? {}) as { grain?: unknown; keys?: unknown; cols?: unknown };
    const grain = b.grain === 'pr_item' ? 'pr_item' : b.grain === 'po_line' ? 'po_line' : null;
    if (grain === null) throw new HttpProblem(400, 'invalid-parameter', 'grain must be pr_item or po_line');
    const keys = (Array.isArray(b.keys) ? b.keys : [])
      .filter((k): k is [unknown, unknown] => Array.isArray(k) && k.length === 2)
      .map((k) => [String(k[0]), Number(k[1])] as const)
      .filter((k) => k[0] !== '' && Number.isInteger(k[1]))
      .slice(0, 1000);
    const cols = (Array.isArray(b.cols) ? b.cols : []).map(String).slice(0, 100);
    res.json(await detailLookup(v.id, ctx.scope, grain, keys, cols));
  }));

  r.get('/api/v1/detail', analystOrOpenItems(async (req, res, ctx) => {
    requireScope(ctx);
    const v = await currentVersion();
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset');

    // Unknown parameters are rejected, not ignored: a typo must not silently
    // return unfiltered data.
    const allowed = new Set<string>([...DETAIL_QUERY_PARAMS, 'limit', 'cursor', 'facets']);
    for (const k of Object.keys(req.query)) {
      if (!allowed.has(k)) {
        throw new HttpProblem(400, 'invalid-parameter', `Unknown query parameter: ${k}`);
      }
    }

    // Parsed by the same function the export uses, so the two cannot drift.
    const { filters, sort } = parseDetailQuery(req.query as Record<string, unknown>);
    if (filters.ageBand !== undefined && !isAgeBand(filters.ageBand)) {
      throw new HttpProblem(400, 'invalid-parameter', `Unknown age band: ${filters.ageBand}`);
    }
    if (filters.moneyState !== undefined && !isMoneyState(filters.moneyState)) {
      throw new HttpProblem(400, 'invalid-parameter', `Unknown state: ${filters.moneyState}`);
    }

    const page = await queryDetail(
      v.id,
      v.asOfDate,
      ctx.scope,
      filters,
      sort,
      qint(req.query.limit, 200, 1, 1000),
      qint(req.query.cursor, 0, 0, 1_000_000_000),
      String(req.query.facets ?? '') === 'true',
    );
    res.json(page);
  }));

  /**
   * Detail table -> Excel.
   *
   * Takes the SAME query string the table is showing, plus `cols` naming the
   * visible columns in their on-screen order, and returns those rows as a
   * workbook. Same parser, same query, same scope: the only differences from
   * the table request are that paging is replaced by the export cap and facets
   * are not computed.
   *
   * `cols` is validated against the column whitelist rather than trusted --
   * these keys reach a SELECT list.
   */
  r.get('/api/v1/detail/export.xlsx', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await currentVersion();
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset');

    const allowed = new Set<string>([...DETAIL_QUERY_PARAMS, 'cols']);
    for (const k of Object.keys(req.query)) {
      if (!allowed.has(k)) {
        throw new HttpProblem(400, 'invalid-parameter', `Unknown query parameter: ${k}`);
      }
    }

    const requested = req.query.cols === undefined
      ? null
      : String(req.query.cols).split(',').map((x) => x.trim()).filter((x) => x !== '');
    if (requested !== null) {
      const known = new Set(DETAIL_COLUMNS.map((c) => c.key));
      const bad = requested.filter((k) => !known.has(k));
      if (bad.length > 0) {
        throw new HttpProblem(400, 'invalid-parameter', `Unknown column(s): ${bad.join(', ')}`);
      }
      if (requested.length === 0) {
        throw new HttpProblem(400, 'invalid-parameter', 'No columns selected');
      }
    }
    const byKey = new Map(DETAIL_COLUMNS.map((c) => [c.key, c]));
    const columns = (requested ?? DETAIL_COLUMNS.filter((c) => c.default).map((c) => c.key))
      .map((k) => byKey.get(k)!)
      .map((c) => ({ key: c.key, label: c.label, type: c.type, currency: c.currency }));

    const { filters, sort } = parseDetailQuery(req.query as Record<string, unknown>);
    const page = await queryDetail(
      v.id, v.asOfDate, ctx.scope, filters, sort, MAX_EXPORT_ROWS, 0, false,
      columns.some((c) => byKey.get(c.key)?.coupa === true),
    );

    const wb = buildExportWorkbook(columns, page.rows, {
      sheetName: 'Detail',
      title: 'Detail table',
      datasetVersionId: v.id,
      asOfDate: v.asOfDate,
      generatedBy: ctx.principal.email,
      totalRows: page.totalCount,
      filters: describeDetailFilters(filters, sort),
    });

    // Audited like the ingest error workbook: this file carries row-level data
    // out of the application, and how much of it left is worth recording.
    await recordAudit({
      action: 'detail.export', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: {
        datasetVersionId: v.id,
        rows: page.rows.length,
        totalRows: page.totalCount,
        truncated: page.totalCount > page.rows.length,
        columns: columns.map((c) => c.key),
      },
      ip: req.ip,
    });

    res.setHeader('Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition',
      `attachment; filename="${exportFileName('detail')}"`);
    // Read by the browser so the page can say a file was cut short. A header,
    // not a failure: the file is still useful, it is just not the whole set.
    res.setHeader('X-Export-Rows', String(page.rows.length));
    res.setHeader('X-Export-Total', String(page.totalCount));
    res.send(wb);
  }));

  /**
   * Rebuild the derived layer for the CURRENTLY published version, from the
   * facts already stored. No files are read and no new version is created.
   *
   * ── Why this exists ─────────────────────────────────────────────────────
   *
   * KPI values and chart series are precomputed at ingest. A release that
   * changes how a figure is computed therefore changes nothing until someone
   * re-ingests — and "Rebuild from the same files" can only do that while the
   * source files are still in the pickup folder. They often are not: after-run
   * filing moves them, or the next export has not arrived, or (staging, 16 Sep
   * 2026) the export itself is broken and no bundle will complete at all.
   *
   * That left a deployed change visible nowhere, with no way forward that did
   * not involve the share folder. The facts, though, are already in the
   * database; only the derivation was stale.
   *
   * ── What it does and does not touch ─────────────────────────────────────
   *
   * Rewrites mart.kpi_value and mart.chart_series for that version. Does NOT
   * touch core.fact_*, the row counts, the as-of date or the version id — so
   * drill tokens, saved links and published snapshots stay valid.
   *
   * It does mean a published version can DISPLAY different numbers after a
   * release than it did before one, which is worth being clear about rather
   * than hiding: the alternative is a figure that the code says is wrong and
   * the screen keeps showing. The facts it is derived from have not moved.
   *
   * The rule snapshot and the disabled-KPI set are read back from the version
   * itself — the snapshot from the row, the disabled set from the KPI rows
   * about to be replaced — so the rebuild reproduces the rules the version was
   * PUBLISHED under, not whatever is configured today. A rule change still
   * needs a real recompute, and Admin -> Data Exclusions still says so.
   */
  r.post('/api/v1/admin/mart/rebuild', role('admin', async (req, res, ctx) => {
    const v = await queryOne<{ id: number; as_of: string; rule_snapshot: Record<string, unknown> }>(
      `SELECT id, as_of_date::text AS as_of, rule_snapshot
         FROM core.dataset_version
        WHERE upper(status) = 'PUBLISHED'
        ORDER BY published_at DESC LIMIT 1`,
    );
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset to rebuild');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // The pickup's lock, held to COMMIT: a rebuild must not interleave with a load.
      const lk = await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [INGEST_LOCK_KEY]);
      if (!lk.rows[0]?.ok) {
        await client.query('ROLLBACK');
        throw new HttpProblem(409, 'busy', 'A load is running - try the rebuild again in a minute');
      }

      // Read the disabled set BEFORE deleting the rows that carry it. A KPI
      // disabled by a validation finding must stay disabled and keep saying
      // why, rather than quietly coming back with a computed number.
      const dis = await client.query<{ kpi_id: string }>(
        `SELECT kpi_id FROM mart.kpi_value
          WHERE dataset_version_id = $1 AND status = 'disabled'`,
        [v.id],
      );
      const before = await client.query<{ charts: number; kpis: number }>(
        `SELECT (SELECT count(*)::int FROM mart.chart_series WHERE dataset_version_id = $1) AS charts,
                (SELECT count(*)::int FROM mart.kpi_value    WHERE dataset_version_id = $1) AS kpis`,
        [v.id],
      );

      await client.query(`DELETE FROM mart.chart_series WHERE dataset_version_id = $1`, [v.id]);
      await client.query(`DELETE FROM mart.kpi_value    WHERE dataset_version_id = $1`, [v.id]);
      await buildMart(
        client, v.id, v.as_of, v.rule_snapshot,
        new Set(dis.rows.map((r2) => r2.kpi_id)),
      );

      const after = await client.query<{ charts: number; kpis: number }>(
        `SELECT (SELECT count(*)::int FROM mart.chart_series WHERE dataset_version_id = $1) AS charts,
                (SELECT count(*)::int FROM mart.kpi_value    WHERE dataset_version_id = $1) AS kpis`,
        [v.id],
      );
      // One transaction: a half-rebuilt mart would leave pages with some
      // figures and not others, and no way to tell which.
      await client.query('COMMIT');
      // Mart inputs (HO flag, plant area...) are read by the live views too:
      // the cached results of this version are stale now.
      refreshResultCache();

      await recordAudit({
        action: 'admin.mart.rebuild', actorUserId: ctx.principal.userId,
        actorEmail: ctx.principal.email, outcome: 'success',
        detail: {
          datasetVersionId: v.id,
          chartSeries: { before: before.rows[0]?.charts ?? 0, after: after.rows[0]?.charts ?? 0 },
          kpiValues: { before: before.rows[0]?.kpis ?? 0, after: after.rows[0]?.kpis ?? 0 },
          disabledKpisPreserved: dis.rows.length,
        },
        ip: req.ip,
      });

      res.json({
        outcome: 'rebuilt',
        datasetVersionId: v.id,
        asOfDate: v.as_of,
        chartSeries: after.rows[0]?.charts ?? 0,
        kpiValues: after.rows[0]?.kpis ?? 0,
        chartSeriesBefore: before.rows[0]?.charts ?? 0,
        disabledKpisPreserved: dis.rows.length,
      });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }));

  /**
   * The Open Items page's stage pipeline and desk table.
   *
   * Everything else on that page comes from the KPI and chart endpoints it
   * already used; this covers the three figures those cannot supply — oldest
   * age per stage, the priority split per stage, and the backlog grouped by
   * purchasing group. See modules/analytics/openitems.ts for why the stage
   * counts are computed here rather than read from the tiles.
   */
  /**
   * YTD and current-month figures for the Executive Summary's headline tiles.
   *
   * Its own endpoint rather than more KPIs: a KPI's drill is a static literal
   * and cannot say "the months of the as-of year", and the measures that needed
   * this most - distinct vendors, distinct desks, four averages - cannot be
   * summed out of a monthly chart the way a total can.
   */
  r.get('/api/v1/exec/tile-periods', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await currentVersion();
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset');
    const gf = parseGlobalFilter(req.query as Record<string, unknown>);
    res.json({
      datasetVersionId: v.id,
      ...(await memo(v.id, ['tiles', ctx.scope, gf], () => execTilePeriods(v.id, v.asOfDate, ctx.scope, gf))),
    });
  }));

  r.get('/api/v1/openitems/summary', analystOrOpenItems(async (req, res, ctx) => {
    requireScope(ctx);
    const v = await currentVersion();
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset');
    // The same global filter every other figure on the page is recomputed
    // under. A filter this page cannot express (a GR-grain dimension, say)
    // throws inside, and is reported rather than quietly ignored.
    const gf = parseGlobalFilter(req.query as Record<string, unknown>);
    // The backlog table's own Plant / PR Type / PO Type filters.
    const list = (k: string): string[] => String((req.query as Record<string, unknown>)[k] ?? '')
      .split(',').map((x) => x.trim()).filter((x) => x !== '').slice(0, 300);
    const section = {
      plant: list('catPlant'), prType: list('catPrType'), poType: list('catPoType'), stage: list('catStage'),
    };
    try {
      res.json({
        datasetVersionId: v.id,
        ...(await memo(v.id, ['openitems', ctx.scope, gf, section], () => openItemsSummary(v.id, v.asOfDate, ctx.scope, gf, section))),
      });
    } catch (e) {
      throw new HttpProblem(
        400, 'invalid-parameter',
        `This page cannot be filtered that way: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }));

  // ── ingestion ──

  r.get('/api/v1/ingest/batches', role('analyst', async (_req, res) => {
    const rows = await query(
      `SELECT b.id, b.source_kind AS "sourceKind", b.state, b.started_at AS "startedAt",
              b.finished_at AS "finishedAt", b.failure_reason AS "failureReason",
              b.timings, u.email AS "submittedBy",
              (SELECT count(*)::int FROM ingest.batch_file f WHERE f.batch_id = b.id) AS "fileCount",
              (SELECT id FROM core.dataset_version v WHERE v.batch_id = b.id) AS "datasetVersionId",
              (SELECT jsonb_build_object(
                 'blocker', count(*) FILTER (WHERE severity='BLOCKER'),
                 'caveat',  count(*) FILTER (WHERE severity='CAVEAT'),
                 'warning', count(*) FILTER (WHERE severity='WARNING'),
                 'info',    count(*) FILTER (WHERE severity='INFO'))
                 FROM ingest.validation_finding vf WHERE vf.batch_id = b.id) AS "findingCounts"
         FROM ingest.batch b
         LEFT JOIN app.app_user u ON u.id = b.submitted_by
        ORDER BY b.id DESC LIMIT 50`,
    );
    res.json({ batches: rows });
  }));

  r.post('/api/v1/ingest/sync', role('steward', async (req, res, ctx) => {
    // Same per-feed folders/patterns the scheduler uses, so "Sync now" and the
    // scheduled pickup can never read different files.
    // The same ingest job the scheduled pickup runs - same folders, patterns
    // and after-run filing - in a worker thread so it never blocks the API
    // (isolated.ts, 26 Nov 2026).
    const force = Boolean((req.body ?? {}).force);
    const ran = await withIngestLock(() => runIngestIsolated(
      { kind: 'share', submittedBy: ctx.principal.userId, force }, 'sync now'))
      .catch(async (e) => {
        // Audited too (27 Nov 2026): a run that died left no trace at all, so
        // "why did nothing change" could not be answered from the app.
        await recordAudit({
          action: 'ingest.sync', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
          outcome: 'failure', detail: { force, error: e instanceof Error ? e.message : String(e) }, ip: req.ip,
        }).catch(() => undefined);
        throw asIngestProblem(e);
      });
    if (ran === null) throw new HttpProblem(409, 'busy', 'Another load, upload or rebuild is running - try again in a minute');
    const { out, archive, lastScan } = ran;
    await recordAudit({
      action: 'ingest.sync', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      outcome: out.outcome === 'failed' ? 'failure' : 'success',
      detail: { outcome: out.outcome, force, archive }, ip: req.ip,
    });
    // A manual sync notifies on FAILURE only: the person who pressed the button
    // is already looking at the result, but a failure is worth telling the team.
    if (['failed', 'incomplete_bundle', 'source_unavailable'].includes(out.outcome)) {
      const m = await ingestFailureBody({
        trigger: 'manual',
        outcome: out.outcome,
        detail: 'missing' in out ? `missing ${out.missing.join(',')}`
          : 'path' in out ? out.path
          : 'reason' in out ? out.reason : undefined,
        // The manual button sends the same mail as the scheduler, so it must
        // carry the same diagnosis — otherwise pressing "Sync now" to
        // reproduce a failure would produce a LESS informative mail than the
        // one being investigated.
        missingReasons: 'missing' in out
          ? diagnoseMissing(out.missing, lastScan ?? [], out.filesRead)
          : undefined,
        batchId: 'batchId' in out && out.batchId !== null ? out.batchId : undefined,
        archive: archive ? archiveSummary(archive) : undefined,
      });
      await notify('ingest.failure', m.subject, m.body);
    }
    res.json(out);
  }));

  /**
   * Recompute (27 Nov 2026): rebuild every fact from the records already
   * loaded, under the exclusions and rules in force now - what Admin ->
   * Exclusions' "Save & recompute" needs. It used to re-read the pickup folder,
   * which after-run filing empties once a load has published, and parsing the
   * workbooks is the heaviest part of a load: on the shared staging host that
   * pushed the server into swap until its database connections timed out.
   */
  r.post('/api/v1/ingest/recompute', role('admin', async (req, res, ctx) => {
    const audit = (outcome: 'success' | 'failure', detail: Record<string, unknown>) => recordAudit({
      action: 'ingest.recompute', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      outcome, detail, ip: req.ip,
    }).catch(() => undefined);
    const ran = await withIngestLock(() => runIngestIsolated(
      { kind: 'recompute', submittedBy: ctx.principal.userId }, 'recompute'))
      .catch(async (e) => {
        await audit('failure', { error: e instanceof Error ? e.message : String(e) });
        throw asIngestProblem(e);
      });
    if (ran === null) throw new HttpProblem(409, 'busy', 'Another load, upload or rebuild is running - try again in a minute');
    const { out } = ran;
    await audit(out.outcome === 'failed' ? 'failure' : 'success', {
      outcome: out.outcome,
      ...('datasetVersionId' in out ? { datasetVersionId: out.datasetVersionId } : {}),
      ...('reason' in out ? { reason: out.reason } : {}),
    });
    res.json(out);
  }));


  /**
   * The failing rows of a batch, as a workbook.
   *
   * A separate endpoint rather than bytes inlined in the ingest response: the
   * report can be tens of thousands of rows, an operator often wants it minutes
   * later rather than at the moment of failure, and a download must be
   * re-requestable without re-running an ingest.
   *
   * Scoped to steward like the ingest itself. The workbook contains source data,
   * so it must not be more widely readable than the ingest that produced it.
   */
  r.get('/api/v1/ingest/batch/:id/errors.xlsx', role('steward', async (req, res, ctx) => {
    const batchId = Number(req.params.id);
    if (!Number.isInteger(batchId) || batchId <= 0) {
      throw new HttpProblem(400, 'invalid-body', 'batch id must be a positive integer');
    }
    const rows = await loadRowErrors(batchId);
    // The requester's own scope, so the workbook can never contain rows they
    // could not open on screen.
    const findings = await loadFindingRows(batchId, ctx.scope);
    const wb = buildErrorWorkbook(batchId, rows, findings);
    if (wb === null) {
      throw new HttpProblem(
        404, 'not-found',
        `Batch ${batchId} has nothing to report: no unreadable cells and no rule flagged any `
        + 'rows it could name. Either the data is clean, or the batch predates row-level '
        + 'capture, or its staging rows have been pruned.',
      );
    }
    await recordAudit({
      action: 'ingest.errors.download', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: {
        batchId,
        cellErrors: rows.length,
        findingSheets: findings.filter((f) => f.rows.length > 0).length,
        findingRows: findings.reduce((a, f) => a + f.rows.length, 0),
      },
      ip: req.ip,
    });
    res.setHeader('Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${errorWorkbookName(batchId)}"`);
    res.send(wb);
  }));

  // Multer parses the multipart body first; role() then authorises before any
  // file is written to the spool.
  r.post('/api/v1/ingest/upload', preAuth('steward'), upload.array('files', FEEDS.length), batchLimit(), role('steward', async (req, res, ctx) => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) throw new HttpProblem(400, 'invalid-body', 'No files supplied');

    const spool = join(await spoolRoot(), randomUUID());
    await mkdir(spool, { recursive: true });

    const staged: DiscoveredFile[] = [];
    try {
      for (const f of files) {
        // The user's filename is NEVER used as a path component.
        const handle = join(spool, `${randomUUID()}.xlsx`);
        await writeFile(handle, f.buffer);
        staged.push({
          handle,
          displayName: f.originalname,
          byteSize: f.size,
          mtime: new Date(),
        });
      }

      // In a worker thread, like every ingest (isolated.ts, 26 Nov 2026).
      const ran = await withIngestLock(() => runIngestIsolated({
        kind: 'manual',
        files: staged,
        submittedBy: ctx.principal.userId,
        // Manual batches wait for confirmation; automatic batches publish at once.
        autoPublish: req.query.publish === 'true',
      }, 'upload')).catch((e) => { throw asIngestProblem(e); });
      if (ran === null) throw new HttpProblem(409, 'busy', 'Another load, upload or rebuild is running - try again in a minute');
      const out = ran.out;

      await recordAudit({
        action: 'ingest.upload', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
        outcome: out.outcome === 'failed' ? 'failure' : 'success',
        detail: { outcome: out.outcome, files: staged.map((s) => s.displayName) }, ip: req.ip,
      });
      res.status(201).json(out);
    } finally {
      // Spooled uploads are deleted once the batch reaches a terminal state; only
      // metadata and hashes are retained.
      for (const s of staged) await unlink(s.handle).catch(() => undefined);
    }
  }));

  r.post('/api/v1/dataset/:id/publish', role('admin', async (req, res, ctx) => {
    const id = Number(req.params.id);
    await publishVersion(id, ctx.principal.userId);
    await recordAudit({
      action: 'dataset.publish', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      objectType: 'dataset_version', objectId: String(id), outcome: 'success', ip: req.ip,
    });
    res.json({ datasetVersionId: id, published: true });
  }));

  r.post('/api/v1/dataset/:id/rollback', role('admin', async (req, res, ctx) => {
    const id = Number(req.params.id);
    const reason = (req.body?.reason as string | undefined)?.trim();
    if (!reason) throw new HttpProblem(400, 'invalid-body', 'A reason is required and is audited');
    await publishVersion(id, ctx.principal.userId);
    await recordAudit({
      action: 'dataset.rollback', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      objectType: 'dataset_version', objectId: String(id), outcome: 'success',
      detail: { reason }, ip: req.ip,
    });
    res.json({ datasetVersionId: id, rolledBack: true, reason });
  }));

  // ── admin ──

  r.get('/api/v1/admin/rules', role('admin', async (_req, res) => {
    res.json({ rules: await loadRuleSnapshot() });
  }));

  r.get('/api/v1/admin/rules/:key/history', role('admin', async (req, res) => {
    res.json({ history: await listRuleHistory(req.params.key!) });
  }));

  r.put('/api/v1/admin/rules/:key', role('admin', async (req, res, ctx) => {
    const { value, effectiveFrom, note } = (req.body ?? {}) as {
      value?: unknown; effectiveFrom?: string; note?: string;
    };
    if (value === undefined || !effectiveFrom) {
      throw new HttpProblem(400, 'invalid-body', 'value and effectiveFrom are required');
    }
    const before = await loadRuleSnapshot();
    await setRule(req.params.key!, value, effectiveFrom, note ?? null, ctx.principal.userId);
    await recordAudit({
      action: 'admin.rule.update', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      objectType: 'rule_config', objectId: req.params.key!, outcome: 'success',
      detail: { before: before[req.params.key!], after: value, effectiveFrom }, ip: req.ip,
    });
    res.json({
      ruleKey: req.params.key,
      value,
      effectiveFrom,
      // Published versions carry their own snapshot, so nothing changes retroactively.
      appliesFromNextPublish: true,
      publishedVersionsUnaffected: true,
    });
  }));

  r.get('/api/v1/audit', role('auditor', async (req, res) => {
    res.json({ entries: await listAudit(qint(req.query.limit, 100, 1, 500), qint(req.query.offset, 0, 0, 1_000_000_000)) });
  }));

  r.get('/api/v1/audit/verify', role('admin', async (_req, res) => {
    res.json({ ...(await verifyAuditChain()), checkedAt: new Date().toISOString() });
  }));

  // ── W3 entity views, W6 steward tooling, W7 custom builder ──
  mountExtraRoutes(r, { role, requireScope, currentVersion, HttpProblem });

  // ── health ──

  r.get('/api/v1/health', pub((_req, res) => {
    res.json({
      status: 'ok',
      version: process.env.APP_VERSION ?? '2.0.0-local',
      gitSha: process.env.GIT_SHA ?? 'dev',
      builtAt: process.env.BUILT_AT ?? null,
    });
  }));

  r.get('/api/v1/ready', pub(async (_req, res) => {
    const db = await healthCheck();
    const redis = await sessionStoreHealthy();
    // Redis and the NAS folder count too: without Redis every sign-in falls
    // back to process memory, and without the folder no pickup can run
    // (architecture review). Status stays 'fail' only for the database; the
    // others are 'degraded', which a probe can alert on without restarting.
    const storage = await storageHealth();
    const checks = [
      { name: 'database', status: db.ok ? 'ok' : 'fail', latencyMs: db.latencyMs },
      { name: 'session_store', status: redis && sessionStoreKind() === 'redis' ? 'ok' : 'degraded', detail: sessionStoreKind() },
      { name: 'storage', status: storage.readable && !storage.mountWarning ? 'ok' : 'degraded' },
    ];
    const status = checks.some((c) => c.status === 'fail') ? 'fail'
      : checks.some((c) => c.status === 'degraded') ? 'degraded' : 'ok';
    res.status(status === 'fail' ? 503 : 200).json({ status, checks });
  }));

  return r;
}

// ─────────────────────────────────────────────────── problem+json error filter

function clientError(err: unknown): { status: number; type: string; title: string } | null {
  const e = err as { type?: string; status?: number; code?: string; message?: string };
  if (e?.type === 'entity.parse.failed') return { status: 400, type: 'invalid-json', title: 'The request body is not valid JSON' };
  if (e?.type === 'entity.too.large') return { status: 413, type: 'too-large', title: 'The request body is too large' };
  if (err instanceof multer.MulterError) {
    if (e.code === 'LIMIT_FILE_SIZE') {
      return { status: 413, type: 'file-too-large', title: `A file is larger than the ${env.UPLOAD_MAX_FILE_MB} MB limit` };
    }
    return { status: 400, type: 'invalid-upload', title: `Upload refused: ${e.message ?? e.code}` };
  }
  if (err instanceof FileFormatError) return { status: 400, type: 'invalid-file', title: err.message };
  return null;
}

export function problemHandler() {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const requestId = req.requestId ?? 'unknown';
    if (err instanceof HttpProblem) {
      res.status(err.status).type('application/problem+json').json({
        type: `/problems/${err.type}`,
        title: err.title,
        status: err.status,
        detail: err.detail,
        requestId,
      });
      return;
    }
    // Client mistakes are 4xx with a reason, never a 500 (security review
    // SEC-S-27): a body that is not JSON or too big, an upload over the limits,
    // a file that is not a readable export.
    const client = clientError(err);
    if (client) {
      res.status(client.status).type('application/problem+json').json({
        type: `/problems/${client.type}`, title: client.title, status: client.status, requestId,
      });
      return;
    }
    // Never leak stack traces, SQL, file paths or internal hostnames.
    // eslint-disable-next-line no-console
    console.error(`[${requestId}]`, err);
    res.status(500).type('application/problem+json').json({
      type: '/problems/internal-error',
      title: 'Internal error',
      status: 500,
      detail: 'An internal error occurred.',
      requestId,
    });
  };
}
