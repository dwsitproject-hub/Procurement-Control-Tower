/**
 * W3/W6/W7 routes — entity views, steward tooling, custom builder.
 *
 * Split from routes.ts to keep each file reviewable. Same conventions: every
 * route declares its role, scope applies in the data layer, problems are RFC
 * 9457, and nothing user-supplied reaches SQL as text.
 */

import { FOLLOWUP_LABEL, getFollowup, parseFollowupStatus, setFollowup } from '../modules/followup/prFollowup.js';
import { reminderCandidates, reminderSettings, runVendorReminders } from '../modules/notify/vendorReminders.js';
import { allows, resolvePages } from '../modules/authz/pages.js';
import { setRule } from '../modules/admin/rules.js';
import type { Role } from '@pct/contracts';
import { lateToleranceDays } from '../modules/analytics/latetolerance.js';
import { clearResultCache, memo } from '../modules/analytics/cache.js';
import { warmDefaultView } from '../modules/analytics/warm.js';
import { qint } from './guards.js';
import type { Router } from 'express';
import { ROLE_RANK, PAGE_ACCESS, PAGE_KEYS } from '@pct/contracts';
import argon2 from 'argon2';
import { queryOne, query } from '../db/client.js';
import { recordAudit } from '../modules/audit/audit.js';
import {
  addRow, editRow, EditError, editSpecFor, fieldsForPage, hideRow, linkedRelations, overridesFor,
  pendingFxOverrides, revertRow,
} from '../modules/master/edit.js';
import { issueDrillToken, type DrillPredicate } from '../modules/analytics/drill.js';
import { revokeAllSessions, sessionFingerprint } from '../modules/auth/session.js';
import {
  approverBottlenecks, categoryDetail, materialDetail, materialGroupPage, requisitionerDemand,
  topMaterialsSpend, vendorDetail, vendorList, vendorPivot, vendorPivotMaterials, vendorOtdChart,
} from '../modules/analytics/entity.js';
import {
  coupaExclusionOptions, coupaPlantOptions, exclusionOptions, normalisePlantPrefixes, fxTable, loadExclusions, mappingStatus,
  saveExclusions, saveMapping,
} from '../modules/admin/steward.js';
import {
  computeCustomChart, computeCustomKpi, customVocabulary, validateSpec,
  type CustomChartSpec, type CustomKpiSpec,
} from '../modules/analytics/custom.js';
import type { Feed } from '@pct/contracts';
import { coupaConfigured, coupaGet, coupaHost } from '../modules/coupa/client.js';
import { COUPA_OBJECTS, coupaSyncInFlight, notifyCoupaErrors, runCoupaSync, storeQuoteResponses } from '../modules/coupa/sync.js';
import { dhmFxStatus, dhmFxSyncInFlight, runDhmFxSync } from '../modules/dhm/fx.js';
import { dhmPlantStatus, dhmPlantSyncInFlight, runDhmPlantSync } from '../modules/dhm/plant.js';
import { loadRuleSnapshot } from '../modules/admin/rules.js';
import { isEmail, loadNotifyConfig, notify, recentNotifications } from '../modules/notify/mailer.js';
import { loadMasterPage, masterIndex } from '../modules/analytics/master.js';
import { LabelError, listLabels, resetLabel, setLabel } from '../modules/ui/labels.js';
import { testBody } from '../modules/notify/messages.js';
import {
  FEED_META, loadShareConfig, nowInZone, recentSlotRuns, scanShare, shareLastArchive,
  shareLastResult,
} from '../modules/ingest/share_poller.js';
import { loadEnv } from '../config/env.js';
import { mergeIntoPredicate, parseGlobalFilter, type GlobalFilter } from '../modules/analytics/globalfilter.js';
import { parseVendorType } from '../modules/analytics/vendortype.js';

/** `?sort=<key>&dir=asc|desc` from a table header; the callee whitelists the key. */
function sortOf(q: Record<string, unknown>): { key: string; dir: 'asc' | 'desc' } | null {
  if (q['sort'] === undefined || String(q['sort']).trim() === '') return null;
  return { key: String(q['sort']).slice(0, 40), dir: String(q['dir']) === 'asc' ? 'asc' : 'desc' };
}
import { insideStorage, storageBasePath, storageHealth, storageRoots } from '../config/storage.js';

// Injected from routes.ts so both files share one implementation.
export interface RouteHelpers {
  role: (
    min: 'viewer' | 'analyst' | 'manager' | 'auditor' | 'steward' | 'admin',
    handler: (req: any, res: any, ctx: any) => Promise<void> | void,
  ) => any;
  requireScope: (ctx: any) => void;
  currentVersion: () => Promise<{ id: number; asOfDate: string } | null>;
  HttpProblem: new (status: number, type: string, title: string, detail?: string) => Error;
}

const FEEDS: Feed[] = ['pr', 'prel', 'po', 'por', 'gr', 'fx'];

/**
 * The folder the container resolved from its environment — informational, not
 * editable: an admin cannot arrange a mount from a web form.
 */
function shareEnvPath(): string {
  return storageBasePath(loadEnv());
}

/** Argon2id with the same parameters as the seeder and the login path. */
async function hashPassword(pw: string): Promise<string> {
  return argon2.hash(pw, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });
}

/** A popup's Plant filter: `popPlant=a,b` (`plant` is the filter bar's), capped like the other list params. */
function popupPlants(q: Record<string, unknown>): string[] {
  return String(q['popPlant'] ?? '').split(',').map((x) => x.trim()).filter((x) => x !== '').slice(0, 300);
}

/**
 * What a cached Coupa page depends on besides the dataset version (24 Nov 2026):
 * the sync watermarks (every run moves them, so a sync always shows) and, for
 * pages that convert currencies, the version's FX rates - the Data Hub upserts
 * those without publishing a new version. Exclusion edits clear the cache
 * outright (clearResultCache).
 */
async function coupaFingerprint(withFx: boolean): Promise<string> {
  const r = await queryOne<{ wm: string | null; fx: string | null }>(
    `SELECT (SELECT string_agg(object || '=' || COALESCE(last_updated_at::text, '') || '/'
                               || COALESCE(last_run_at::text, ''), ';' ORDER BY object)
               FROM ops.coupa_watermark) AS wm,
            ${withFx
    ? `(SELECT count(*)::text || ':' || COALESCE(sum(usd_per_unit), 0)::text FROM core.fx_rate
                WHERE dataset_version_id = (SELECT current_version_id FROM core.dataset_pointer WHERE id = 1))`
    : 'NULL'} AS fx`,
  );
  return `${r?.wm ?? ''}|${r?.fx ?? ''}`;
}

export function mountExtraRoutes(r: Router, h: RouteHelpers): void {
  const { role, requireScope, currentVersion, HttpProblem } = h;

  const version = async () => {
    const v = await currentVersion();
    if (!v) throw new HttpProblem(404, 'not-found', 'No published dataset');
    return v;
  };

  // ── Master data (31 Aug 2026) ────────────────────────────────────────────
  //
  // Reference code lists, one page per master. `viewer` rather than `analyst`
  // because these are the least sensitive data in the system — a plant list
  // says which plants exist, not what was bought at them — and every figure
  // derived from them stays scoped exactly as it was. The Master tab itself is
  // gated by the page-permission matrix like every other page.

  r.get('/api/v1/master', role('viewer', async (_req, res) => {
    const v = await version();
    res.json({ datasetVersionId: v.id, pages: await masterIndex(v.id) });
  }));

  r.get('/api/v1/master/:id', role('viewer', async (req, res, ctx) => {
    const v = await version();
    const query = req.query as Record<string, unknown>;
    const q = String(query['q'] ?? '');
    const sortKey = String(query['sort'] ?? '').trim();
    const sort = sortKey === ''
      ? undefined
      : { key: sortKey, dir: String(query['dir'] ?? 'asc') === 'desc' ? 'desc' as const : 'asc' as const };
    // The id selects a fixed query from the registry; it never reaches SQL, so
    // an unknown id is a 404 rather than a malformed statement. The sort key is
    // checked against the page's own columns for the same reason.
    // One page number per table on the master page: page0, page1, ...
    const pages = [0, 1, 2, 3, 4, 5].map((i) => qint(query[`page${i}`], 0, 0, 100_000));
    // Drop-down filters arrive as f_<key>; the loader accepts only keys and
    // values the registry offers, so anything else is simply ignored.
    const filterValues: Record<string, string> = {};
    for (const [k, val] of Object.entries(query)) {
      if (k.startsWith('f_') && typeof val === 'string' && val !== '') filterValues[k.slice(2)] = val;
    }
    const page = await loadMasterPage(String(req.params.id), v.id, q, sort, pages, filterValues);
    if (!page) throw new HttpProblem(404, 'not-found', `No master data called "${String(req.params.id)}"`);

    // Only an Admin is told what is editable, and the marks on overridden rows.
    // Everyone else sees exactly the page they saw before 032: the edit
    // controls are not merely hidden in the browser, the page never learns of
    // them.
    const isAdmin = Math.max(
      ...(ctx.principal.roles as string[]).map((r2) => ROLE_RANK[r2 as keyof typeof ROLE_RANK] ?? 0), 0,
    ) >= ROLE_RANK.admin;
    if (isAdmin) {
      for (const t of page.tables as unknown as Array<Record<string, unknown>>) {
        const spec = editSpecFor(String(t['relation']));
        if (!spec) continue;
        t['edit'] = {
          // fieldsForPage: a choice field carries its allowed values.
          keys: spec.keys, fields: await fieldsForPage(spec), readOnly: spec.readOnly,
          allowAdd: spec.allowAdd, allowDelete: spec.allowDelete, note: spec.note, fx: spec.fx === true,
        };
        // A table that edits a second relation (Materials writes the SAP
        // master's description and category to core.dim_material_master)
        // carries that relation's marks too, so an edit there is badged here.
        t['marks'] = [
          ...await overridesFor(spec.relation),
          ...(await Promise.all(linkedRelations(spec).map((r2) => overridesFor(r2)))).flat(),
        ];
        if (spec.fx) t['pendingFx'] = await pendingFxOverrides();
      }
    }
    res.json({ datasetVersionId: v.id, ...page });
  }));

  /*
   * Master data edits (032). Admin only, and every one audited: reference data
   * decides what a code is CALLED on every page, and for a few fields what it
   * is COUNTED as, so who changed it and when has to be answerable.
   *
   * The relation in the body is matched against the registry in
   * modules/master/edit.ts and never reaches SQL on its own; the values are
   * coerced to each column's declared type there.
   */
  const masterEdit = (
    verb: string,
    fn: (relation: string, input: Record<string, unknown>, actor: string) => Promise<void>,
  ) => role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as { relation?: unknown; values?: unknown };
    const relation = String(b.relation ?? '');
    const values = (b.values && typeof b.values === 'object' ? b.values : {}) as Record<string, unknown>;
    try {
      await fn(relation, values, ctx.principal.email);
    } catch (e) {
      if (e instanceof EditError) throw new HttpProblem(400, 'invalid-edit', e.message);
      throw e;
    }
    // Label edits show at once and mart inputs feed the live views: cached
    // results of this version must not outlive the edit.
    clearResultCache();
    void warmDefaultView().catch(() => undefined);
    await recordAudit({
      action: `master.${verb}`, actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      outcome: 'success', detail: { relation, values }, ip: req.ip,
    });
    res.json({ ok: true });
  });

  r.post('/api/v1/admin/master/rows', masterEdit('add', addRow));
  r.patch('/api/v1/admin/master/rows', masterEdit('edit', editRow));
  r.post('/api/v1/admin/master/rows/hide', masterEdit('hide', hideRow));
  r.post('/api/v1/admin/master/rows/revert', masterEdit('revert', revertRow));

  /*
   * Renamed section and card titles (039, 23 Oct 2026). Every signed-in user
   * reads them - every page draws its titles through them - and only an Admin
   * changes them, audited like a master edit: a title is what everyone reads
   * a figure as.
   */
  r.get('/api/v1/ui-labels', role('viewer', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await listLabels());
  }));

  r.put('/api/v1/admin/ui-labels', role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as { key?: unknown; label?: unknown; defaultText?: unknown };
    let out: { key: string; label: string };
    try {
      out = await setLabel(b.key, b.label, b.defaultText, ctx.principal.email);
    } catch (e) {
      if (e instanceof LabelError) throw new HttpProblem(400, 'invalid-label', e.message);
      throw e;
    }
    await recordAudit({
      action: 'ui.label.set', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      outcome: 'success', objectType: 'ui_label', objectId: out.key,
      detail: { label: out.label, defaultText: b.defaultText ?? null }, ip: req.ip,
    });
    res.json(await listLabels());
  }));

  r.post('/api/v1/admin/ui-labels/reset', role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as { key?: unknown };
    let removed: boolean;
    try {
      removed = await resetLabel(b.key);
    } catch (e) {
      if (e instanceof LabelError) throw new HttpProblem(400, 'invalid-label', e.message);
      throw e;
    }
    await recordAudit({
      action: 'ui.label.reset', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      outcome: 'success', objectType: 'ui_label', objectId: String(b.key ?? ''), detail: { removed }, ip: req.ip,
    });
    res.json(await listLabels());
  }));

  /*
   * Page layouts (049, 21 Nov 2026): one per page, the same for every user.
   * Everyone reads them - every page renders through them - and only an Admin
   * writes them, audited like a title rename.
   */
  const LAYOUT_TAB = /^[a-z0-9_-]{1,40}$/;
  r.get('/api/v1/ui-layouts/:tab', role('viewer', async (req, res) => {
    const tab = String(req.params.tab);
    if (!LAYOUT_TAB.test(tab)) throw new HttpProblem(400, 'bad-request', 'invalid page name');
    const row = await queryOne<{ layout: unknown }>(`SELECT layout FROM app.ui_layout WHERE tab = $1`, [tab]);
    res.set('Cache-Control', 'no-store');
    res.json({ tab, value: row?.layout ?? null });
  }));
  r.put('/api/v1/admin/ui-layouts/:tab', role('admin', async (req, res, ctx) => {
    const tab = String(req.params.tab);
    if (!LAYOUT_TAB.test(tab)) throw new HttpProblem(400, 'bad-request', 'invalid page name');
    const value = (req.body ?? {})['value'];
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new HttpProblem(400, 'bad-request', 'value must be a layout object');
    }
    const json = JSON.stringify(value);
    if (json.length > 50_000) throw new HttpProblem(413, 'too-large', 'layout is too large');
    await query(
      `INSERT INTO app.ui_layout (tab, layout, updated_by) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (tab) DO UPDATE SET layout = EXCLUDED.layout, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [tab, json, ctx.principal.email],
    );
    await recordAudit({
      action: 'ui.layout.set', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      outcome: 'success', objectType: 'ui_layout', objectId: tab, detail: { layout: value }, ip: req.ip,
    });
    res.json({ tab, value });
  }));

  // ── W3: entity views ─────────────────────────────────────────────────────

  r.get('/api/v1/entity/vendors', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    const vlArgs = [
      String(req.query.q ?? ''),
      qint(req.query.limit, 50, 1, 200),
      qint(req.query.offset, 0, 0, 1_000_000_000),
      parseGlobalFilter(req.query as Record<string, unknown>),
      sortOf(req.query as Record<string, unknown>),
    ] as const;
    const out = await memo(v.id, ['vendors', ctx.scope, vlArgs], () => vendorList(v.id, ctx.scope, ...vlArgs));
    res.json({ datasetVersionId: v.id, asOfDate: v.asOfDate, ...out });
  }));

  r.get('/api/v1/entity/vendor/:code', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    const gf = parseGlobalFilter(req.query as Record<string, unknown>);
    const detail = await vendorDetail(v.id, ctx.scope, String(req.params.code), gf);
    if (!detail) throw new HttpProblem(404, 'not-found', 'Vendor not found or outside your data scope');

    // Drill tokens for the vendor's own populations, so the popup's figures obey
    // the same count-equals-count rule as everything else.
    const fp = sessionFingerprint(ctx.sid);
    const mk = (filters: Record<string, unknown>, label: string) =>
      issueDrillToken(
        mergeIntoPredicate({ grain: 'po_line', filters, label }, gf) as unknown as DrillPredicate, v.id, ctx.scope, fp,
      );
    res.json({
      datasetVersionId: v.id,
      asOfDate: v.asOfDate,
      ...detail,
      drill: {
        allLines: mk({ vendorCode: req.params.code }, `Vendor ${req.params.code} — all PO lines`),
        openCommitment: mk(
          { vendorCode: req.params.code, notSto: true, notDeleted: true, hasOpenCommitment: true },
          `Vendor ${req.params.code} — open commitment`,
        ),
      },
    });
  }));

  r.get('/api/v1/entity/material/:code', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    // The popup's own Plant filter (19 Oct 2026).
    const plants = popupPlants(req.query as Record<string, unknown>);
    // And its Vendor Type filter (19 Nov 2026).
    const vt = parseVendorType((req.query as Record<string, unknown>)['popVendorType']);
    // The opening page's filter bar (20 Nov 2026), like the vendor and category
    // popups: the figures must describe the row that was clicked.
    const gf = parseGlobalFilter(req.query as Record<string, unknown>);
    const detail = await materialDetail(v.id, ctx.scope, String(req.params.code), plants, vt, gf);
    if (!detail) throw new HttpProblem(404, 'not-found', 'Material not found or outside your data scope');
    // The popup's plants within the bar's, as Category 360 combines them.
    const eff: GlobalFilter = plants.length === 0 ? gf : {
      ...gf,
      plant: gf.plant?.length ? (plants.filter((p2) => gf.plant!.includes(p2)).length > 0
        ? plants.filter((p2) => gf.plant!.includes(p2)) : ['(no plant in both)']) : plants,
    };

    const fp = sessionFingerprint(ctx.sid);
    res.json({
      datasetVersionId: v.id,
      asOfDate: v.asOfDate,
      ...detail,
      drill: {
        allLines: issueDrillToken(
          mergeIntoPredicate(
            { grain: 'po_line', filters: { materialCode: req.params.code, ...(vt ? { vendorType: vt } : {}) }, label: `Material ${req.params.code} — all PO lines` },
            eff,
          ) as unknown as DrillPredicate,
          v.id, ctx.scope, fp,
        ),
      },
    });
  }));

  // Category 360 (19 Oct 2026): the Material Group page's category charts and
  // summary open this instead of a row list. It follows the filter bar, as the
  // two charts that open it do; its own Plant filter narrows that further.
  r.get('/api/v1/entity/category', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    const q = req.query as Record<string, unknown>;
    // A query parameter, not a path segment: names carry '&' and spaces.
    const category = String(q['name'] ?? '').trim();
    if (category === '') throw new HttpProblem(400, 'bad-request', 'name (the spend category) is required');
    const gf = parseGlobalFilter(q);
    const plants = popupPlants(q);
    // The popup's plants within the filter bar's: both apply, so a plant the
    // bar excludes stays excluded (an empty overlap matches nothing).
    const eff: GlobalFilter = plants.length === 0 ? gf : {
      ...gf,
      plant: gf.plant?.length ? (plants.filter((p2) => gf.plant!.includes(p2)).length > 0
        ? plants.filter((p2) => gf.plant!.includes(p2)) : ['(no plant in both)']) : plants,
    };
    const vt = parseVendorType(q['popVendorType']);
    const detail = await categoryDetail(v.id, ctx.scope, category, eff, gf, vt);
    if (!detail) throw new HttpProblem(404, 'not-found', 'Category not found or outside your data scope');

    const fp = sessionFingerprint(ctx.sid);
    const mk = (grain: 'po_line' | 'pr_item', filters: Record<string, unknown>, label: string) => issueDrillToken(
      mergeIntoPredicate({ grain, filters: vt ? { ...filters, vendorType: vt } : filters, label }, eff) as unknown as DrillPredicate,
      v.id, ctx.scope, fp,
    );
    res.json({
      datasetVersionId: v.id,
      asOfDate: v.asOfDate,
      ...detail,
      drill: {
        allLines: mk('po_line', { ownSpendCategory: category, notSto: true, notDeleted: true }, `${category} — all PO lines`),
        prItems: mk('pr_item', { notDeleted: true, ownSpendCategory: category }, `${category} — all PR items`),
        openPrItems: mk('pr_item', { notDeleted: true, ownSpendCategory: category, scopeOpen: true }, `${category} — open items`),
        openCommitment: mk(
          'po_line',
          { ownSpendCategory: category, notSto: true, notDeleted: true, hasOpenCommitment: true },
          `${category} — open commitment`,
        ),
      },
    });
  }));

  // ── Notifications: recipients, event toggles, log, test send ──────────────
  //
  // The SMTP server and its password come from the environment (a password must
  // never live in a table an API can read); everything an operator changes day
  // to day lives in rule_config.

  r.get('/api/v1/admin/notify', role('steward', async (_req, res) => {
    const cfg = await loadNotifyConfig();
    res.json({ ...cfg, recent: await recentNotifications(15) });
  }));

  r.put('/api/v1/admin/notify', role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const raw = Array.isArray(b['recipients'])
      ? (b['recipients'] as unknown[]).map(String)
      : String(b['recipients'] ?? '').split(/[,;\s]+/);
    const recipients: string[] = [];
    for (const one of raw.map((x) => x.trim()).filter(Boolean)) {
      if (!isEmail(one)) throw new HttpProblem(400, 'invalid-body', `Not a valid email: ${one}`);
      if (!recipients.includes(one)) recipients.push(one);
    }

    const today = new Date().toISOString().slice(0, 10);
    for (const [key, value] of [
      ['notify.recipients', recipients],
      ['notify.on_ingest_success', b['onIngestSuccess'] === true],
      ['notify.on_ingest_failure', b['onIngestFailure'] === true],
      ['notify.on_coupa_error', b['onCoupaError'] === true],
    ] as const) {
      await query(
        `INSERT INTO app.rule_config (rule_key, rule_value, effective_from, note, created_by)
         VALUES ($1, $2::jsonb, $3, 'Notifications panel', $4)
         ON CONFLICT (rule_key, effective_from)
           DO UPDATE SET rule_value = EXCLUDED.rule_value, note = EXCLUDED.note,
                         created_by = EXCLUDED.created_by`,
        [key, JSON.stringify(value), today, ctx.principal.userId],
      );
    }
    await recordAudit({
      action: 'admin.notify.config', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: { recipients, ...b }, ip: req.ip,
    });
    res.json(await loadNotifyConfig());
  }));

  // Test send: goes to the saved recipients (or an address supplied for the
  // test) and ignores the event toggles, since the point is to prove delivery.
  r.post('/api/v1/admin/notify/test', role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const one = String(b['to'] ?? '').trim();
    if (one !== '' && !isEmail(one)) {
      throw new HttpProblem(400, 'invalid-body', `Not a valid email: ${one}`);
    }
    const m = testBody();
    const out = await notify('test', m.subject, m.body, {
      to: one === '' ? undefined : [one],
      ignoreToggles: true,
    });
    await recordAudit({
      action: 'admin.notify.test', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email,
      outcome: out.status === 'sent' ? 'success' : 'failure',
      detail: { status: out.status, reason: out.reason, recipients: out.recipients }, ip: req.ip,
    });
    res.json(out);
  }));

  // ── SAP Data Sync: the scheduled share-folder ingest ─────────────────────
  //
  // The env vars for this existed from the start but nothing read them, so the
  // "auto sync" never ran. Settings now live in rule_config and the poller
  // re-reads them every tick, so a change takes effect without a restart.

  /**
   * The full panel payload. Shared by the GET and the PUT deliberately: when the
   * PUT answered with only the stored config, a client that used the response as
   * its new state silently lost `storage` — and the panel, which reads
   * storage.basePath while rendering, threw and blanked the page on Save.
   */
  const ingestConfigPayload = async () => {
    const cfg = await loadShareConfig();
    return {
      ...cfg,
      // The mount itself is environment-level: the container must be able to
      // see the path, which an admin cannot arrange from a web form.
      envPath: shareEnvPath(),
      // Where that path comes from and whether it is really the NAS. Probing
      // here rather than trusting the configuration is the point: a missing
      // bind mount leaves a folder that looks fine and is empty.
      storage: await storageHealth(),
      nowInZone: nowInZone().hhmm,
      lastResult: shareLastResult(),
      lastArchive: shareLastArchive(),
      recentRuns: await recentSlotRuns(12),
    };
  };

  r.get('/api/v1/admin/ingest/config', role('steward', async (_req, res) => {
    res.json(await ingestConfigPayload());
  }));

  r.put('/api/v1/admin/ingest/config', role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const enabled = b['enabled'] === true;
    const incoming = Array.isArray(b['feeds']) ? (b['feeds'] as Record<string, unknown>[]) : [];

    const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
    const feeds: Record<string, unknown> = {};
    for (const meta of FEED_META) {
      const row = incoming.find((x) => String(x['feed']) === meta.feed);
      if (!row) continue;
      const path = String(row['path'] ?? '').trim();
      if (path === '') {
        throw new HttpProblem(400, 'invalid-body', `A folder is required for ${meta.label}`);
      }
      // Reject a Windows-shaped path here rather than at pickup time. The API
      // reads a LOCAL filesystem path; it never speaks SMB itself — the host
      // mounts the NAS and Docker binds it in, so this value must be the path AS
      // THE CONTAINER SEES IT. A UNC address or a drive letter used to save
      // cleanly and then fail hours later as an unexplained "not readable",
      // which is exactly how this reached us.
      //
      // The backslash is built with a char code on purpose: a literal one here
      // is a hazard every time this file is edited by a tool.
      const BACKSLASH = String.fromCharCode(92);
      const unc = path.startsWith('//') || path.startsWith(BACKSLASH);
      // A colon in second position is a drive letter; no POSIX folder starts so.
      const drive = /^[A-Za-z]:/.test(path);
      if (unc || drive) {
        throw new HttpProblem(
          400, 'invalid-body',
          `${meta.label}: "${path}" is a ${unc ? 'network (UNC)' : 'Windows'} path. `
          + 'Enter the folder as this server sees it, not the address you use from File '
          + `Explorer — the share is already mounted here, so use ${shareEnvPath()} `
          + '(the resolved folder shown on this page).',
        );
      }
      if (!path.startsWith('/')) {
        throw new HttpProblem(
          400, 'invalid-body',
          `${meta.label}: "${path}" is not an absolute folder — it must start with "/".`,
        );
      }
      if (!insideStorage(path)) {
        throw new HttpProblem(
          400, 'invalid-body',
          `${meta.label}: "${path}" is outside the storage folder. Use a folder inside `
          + `${storageRoots().join(' or ')} (the mounted NAS folder).`,
        );
      }
      const rawSlots = Array.isArray(row['slots']) ? (row['slots'] as unknown[]) : [];
      const slots: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const v = String(rawSlots[i] ?? '').trim();
        if (v !== '' && !HHMM.test(v)) {
          throw new HttpProblem(400, 'invalid-body', `${meta.label}: "${v}" is not a HH:MM time`);
        }
        slots.push(v);
      }
      feeds[meta.feed] = {
        path,
        pattern: String(row['pattern'] ?? meta.defaultPattern).trim(),
        slots,
      };
    }

    /**
     * Archive settings. The folders are validated exactly like a feed folder —
     * same reasoning, same failure to avoid: a UNC address saved here would look
     * fine and then fail at move time, long after anyone was watching.
     */
    const ab = (b['archive'] ?? {}) as Record<string, unknown>;
    const archiveEnabled = ab['enabled'] === true;
    const archiveDir = (raw: unknown, label: string, fallback: string): string => {
      const v = String(raw ?? '').trim();
      if (v === '') return fallback;
      const BACKSLASH = String.fromCharCode(92);
      if (v.startsWith('//') || v.startsWith(BACKSLASH) || /^[A-Za-z]:/.test(v)) {
        throw new HttpProblem(
          400, 'invalid-body',
          `${label}: "${v}" is a network or Windows path. Use the folder as this server sees it, `
          + `for example ${shareEnvPath()}/succeed.`,
        );
      }
      if (!v.startsWith('/')) {
        throw new HttpProblem(400, 'invalid-body', `${label}: "${v}" must start with "/".`);
      }
      if (!insideStorage(v)) {
        throw new HttpProblem(400, 'invalid-body',
          `${label}: "${v}" is outside the storage folder. Use a folder inside ${storageRoots().join(' or ')}.`);
      }
      return v;
    };
    const current = await loadShareConfig();
    const archive = {
      enabled: archiveEnabled,
      succeedDir: archiveDir(ab['succeedDir'], 'Succeeded folder', current.archive.succeedDir),
      failedDir: archiveDir(ab['failedDir'], 'Failed folder', current.archive.failedDir),
    };
    if (archive.succeedDir === archive.failedDir) {
      throw new HttpProblem(
        400, 'invalid-body',
        'The succeeded and failed folders must differ, otherwise a failed run is '
        + 'indistinguishable from a good one.',
      );
    }

    const today = new Date().toISOString().slice(0, 10);
    for (const [key, value] of [
      ['ingest.autopoll_enabled', enabled],
      ['ingest.feeds', feeds],
      ['ingest.archive_enabled', archive.enabled],
      ['ingest.archive_succeed_dir', archive.succeedDir],
      ['ingest.archive_failed_dir', archive.failedDir],
    ] as const) {
      await query(
        `INSERT INTO app.rule_config (rule_key, rule_value, effective_from, note, created_by)
         VALUES ($1, $2::jsonb, $3, 'SAP Data Sync panel', $4)
         ON CONFLICT (rule_key, effective_from)
           DO UPDATE SET rule_value = EXCLUDED.rule_value, note = EXCLUDED.note,
                         created_by = EXCLUDED.created_by`,
        [key, JSON.stringify(value), today, ctx.principal.userId],
      );
    }
    await recordAudit({
      action: 'admin.ingest.config', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: { enabled, feeds, archive }, ip: req.ip,
    });
    res.json(await ingestConfigPayload());
  }));

  // Preview only — reads directory metadata, never ingests. This is how an
  // admin confirms each folder, pattern and schedule before switching the
  // poller on. Scans the values in the FORM, so nothing must be saved first.
  r.post('/api/v1/admin/ingest/scan', role('steward', async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const cfg = await loadShareConfig();
    if (Array.isArray(b['feeds'])) {
      const incoming = b['feeds'] as Record<string, unknown>[];
      cfg.feeds = cfg.feeds.map((f) => {
        const row = incoming.find((x) => String(x['feed']) === f.feed);
        if (!row) return f;
        return {
          ...f,
          path: String(row['path'] ?? f.path).trim() || f.path,
          pattern: String(row['pattern'] ?? f.pattern),
        };
      });
    }
    const out = await scanShare(cfg);
    res.json({ ...out, timezone: cfg.timezone, nowInZone: nowInZone(cfg.timezone).hhmm });
  }));

  // ── User Access (011): users, departments, and the page matrix ───────────
  //
  // Admin-only. Every mutation is audited. A user's capability tier comes from
  // their job role (app.job_role.base_role) so the existing route guards keep
  // enforcing the four-tier model; the matrix adds per-page view/edit.

  r.get('/api/v1/admin/users', role('admin', async (_req, res) => {
    const users = await query(
      `SELECT u.id, u.email, u.display_name AS "displayName", u.department, u.job_role AS "jobRole",
              u.auth_method AS "authMethod", u.is_active AS "isActive",
              -- Whether a PASSWORD sign-in is possible, which is not implied by
              -- auth_method: a Hub-provisioned account gains one the moment an
              -- admin issues it, and an admin needs to see that state.
              EXISTS (SELECT 1 FROM app.local_credential lc WHERE lc.user_id = u.id) AS "hasPassword",
              u.must_change_password AS "mustChangePassword",
              u.last_login_at AS "lastLoginAt",
              (SELECT array_agg(ur.role_code ORDER BY ur.role_code)
                 FROM app.user_role ur WHERE ur.user_id = u.id) AS roles,
              (SELECT count(*)::int FROM app.data_scope ds WHERE ds.user_id = u.id) AS "scopeCount",
              (SELECT count(*)::int FROM app.data_scope ds
                WHERE ds.user_id = u.id AND ds.company_code = '*'
                  AND ds.plant = '*' AND ds.purch_org = '*') AS "scopeAll" 
         FROM app.app_user u ORDER BY u.display_name`,
    );
    const departments = await query(
      `SELECT code, name FROM app.department WHERE is_active ORDER BY name`,
    );
    const jobRoles = await query(
      `SELECT code, name, rank, base_role AS "baseRole" FROM app.job_role ORDER BY rank`,
    );
    const matrix = await query(
      `SELECT subject_kind AS "subjectKind", subject_code AS "subjectCode",
              page_key AS "pageKey", access
         FROM app.page_permission`,
    );
    res.json({ users, departments, jobRoles, matrix });
  }));

  r.post('/api/v1/admin/users', role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = String(b['email'] ?? '').trim().toLowerCase();
    const displayName = String(b['displayName'] ?? '').trim();
    const password = String(b['password'] ?? '');
    const department = b['department'] === undefined || b['department'] === null || b['department'] === ''
      ? null : String(b['department']);
    const jobRole = String(b['jobRole'] ?? '');

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new HttpProblem(400, 'invalid-body', 'A valid email is required');
    }
    if (displayName.length < 2) throw new HttpProblem(400, 'invalid-body', 'A name is required');
    if (password.length < 12) {
      throw new HttpProblem(400, 'invalid-body', 'The default password must be at least 12 characters');
    }
    const jr = await queryOne<{ code: string; base_role: string }>(
      `SELECT code, base_role FROM app.job_role WHERE code = $1`, [jobRole],
    );
    if (!jr) throw new HttpProblem(400, 'invalid-body', 'Unknown job role');
    if (department !== null) {
      const d = await queryOne(`SELECT code FROM app.department WHERE code = $1`, [department]);
      if (!d) throw new HttpProblem(400, 'invalid-body', 'Unknown department');
    }
    const dupe = await queryOne(`SELECT id FROM app.app_user WHERE email = $1`, [email]);
    if (dupe) throw new HttpProblem(409, 'conflict', 'A user with that email already exists');

    // must_change_password: the admin-issued default is single-use by design.
    const ins = await queryOne<{ id: string }>(
      `INSERT INTO app.app_user
         (email, display_name, auth_method, is_active, department, job_role, must_change_password)
       VALUES ($1, $2, 'local', true, $3, $4, true) RETURNING id`,
      [email, displayName, department, jr.code],
    );
    const userId = ins!.id;
    await query(
      `INSERT INTO app.local_credential (user_id, password_hash, approval_note)
       VALUES ($1, $2, 'User Access: admin-issued default, rotation forced')`,
      [userId, await hashPassword(password)],
    );
    await query(
      `INSERT INTO app.user_role (user_id, role_code) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [userId, jr.base_role],
    );
    await recordAudit({
      action: 'admin.user.create', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: { userId, email, jobRole: jr.code, department, baseRole: jr.base_role },
      ip: req.ip,
    });
    // Never echo the password back.
    res.status(201).json({ id: userId, email, displayName, department, jobRole: jr.code });
  }));

  r.put('/api/v1/admin/users/:id', role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const id = req.params.id;
    const target = await queryOne<{ id: string; email: string; auth_method: string }>(
      `SELECT id, email, auth_method FROM app.app_user WHERE id = $1`, [id],
    );
    if (!target) throw new HttpProblem(404, 'not-found', 'No such user');

    const detail: Record<string, unknown> = {};
    if (b['displayName'] !== undefined) {
      await query(`UPDATE app.app_user SET display_name = $2 WHERE id = $1`,
        [id, String(b['displayName']).trim()]);
      detail['displayName'] = b['displayName'];
    }
    if (b['department'] !== undefined) {
      const dep = b['department'] === null || b['department'] === '' ? null : String(b['department']);
      await query(`UPDATE app.app_user SET department = $2 WHERE id = $1`, [id, dep]);
      detail['department'] = dep;
    }
    if (b['jobRole'] !== undefined) {
      const jr = await queryOne<{ code: string; base_role: string }>(
        `SELECT code, base_role FROM app.job_role WHERE code = $1`, [String(b['jobRole'])],
      );
      if (!jr) throw new HttpProblem(400, 'invalid-body', 'Unknown job role');
      await query(`UPDATE app.app_user SET job_role = $2 WHERE id = $1`, [id, jr.code]);
      // Keep the capability tier in step with the job role.
      await query(`DELETE FROM app.user_role WHERE user_id = $1`, [id]);
      await query(`INSERT INTO app.user_role (user_id, role_code) VALUES ($1, $2)`, [id, jr.base_role]);
      detail['jobRole'] = jr.code;
      detail['baseRole'] = jr.base_role;
    }
    if (b['isActive'] !== undefined) {
      const active = b['isActive'] === true;
      // Guard: never deactivate the last active administrator.
      if (!active) {
        const admins = await queryOne<{ n: number }>(
          `SELECT count(*)::int AS n FROM app.app_user u
             JOIN app.user_role ur ON ur.user_id = u.id AND ur.role_code = 'admin'
            WHERE u.is_active AND u.id <> $1`, [id],
        );
        if ((admins?.n ?? 0) === 0) {
          throw new HttpProblem(409, 'conflict', 'This is the last active administrator');
        }
      }
      await query(`UPDATE app.app_user SET is_active = $2 WHERE id = $1`, [id, active]);
      detail['isActive'] = active;
      // Every request re-checks is_active, but ending the sessions also clears
      // them out of the store instead of leaving them to expire.
      if (!active) detail['sessionsEnded'] = await revokeAllSessions(id);
    }
    if (typeof b['resetPassword'] === 'string' && b['resetPassword'] !== '') {
      const pw = String(b['resetPassword']);
      if (pw.length < 12) {
        throw new HttpProblem(400, 'invalid-body', 'The default password must be at least 12 characters');
      }
      await query(
        `INSERT INTO app.local_credential (user_id, password_hash, approval_note)
         VALUES ($1, $2, 'User Access: admin reset, rotation forced')
         ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash,
           password_set_at = now(), failed_attempts = 0, locked_until = NULL`,
        [id, await hashPassword(pw)],
      );
      await query(`UPDATE app.app_user SET must_change_password = true WHERE id = $1`, [id]);
      detail['passwordReset'] = true;
      // Whoever held the old password - or a session from it - is out now
      // (security review SEC-S-16).
      detail['sessionsEnded'] = await revokeAllSessions(id);
      // Worth recording explicitly: for a Hub-provisioned account this does not
      // just rotate a password, it ADDS password sign-in to an account that had
      // only SSO. The audit trail should show that decision rather than leave it
      // to be inferred.
      detail['passwordLoginEnabledFor'] = target.auth_method;
    }

    await recordAudit({
      action: 'admin.user.update', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: { userId: id, email: target.email, ...detail }, ip: req.ip,
    });
    res.json({ ok: true });
  }));

  // Data scope: a new user has NONE by design (deny by default), so the
  // registration screen must be able to grant it or the account is useless.
  // '*' means every value of that dimension.
  r.put('/api/v1/admin/users/:id/scope', role('admin', async (req, res, ctx) => {
    const id = req.params.id;
    const entries = ((req.body ?? {}) as { entries?: unknown[] }).entries ?? [];
    if (!Array.isArray(entries)) throw new HttpProblem(400, 'invalid-body', 'entries[] required');
    const target = await queryOne<{ email: string }>(
      `SELECT email FROM app.app_user WHERE id = $1`, [id],
    );
    if (!target) throw new HttpProblem(404, 'not-found', 'No such user');

    // Replace the whole set: the UI always sends the intended final state.
    await query(`DELETE FROM app.data_scope WHERE user_id = $1`, [id]);
    for (const raw of entries) {
      const e = raw as Record<string, unknown>;
      await query(
        `INSERT INTO app.data_scope (user_id, company_code, plant, purch_org)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [
          id,
          String(e['companyCode'] ?? '*').trim() || '*',
          String(e['plant'] ?? '*').trim() || '*',
          String(e['purchOrg'] ?? '*').trim() || '*',
        ],
      );
    }
    await recordAudit({
      action: 'admin.user.scope', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: { userId: id, email: target.email, entries: entries.length }, ip: req.ip,
    });
    res.json({ ok: true, entries: entries.length });
  }));

  r.put('/api/v1/admin/page-permissions', role('admin', async (req, res, ctx) => {
    const entries = ((req.body ?? {}) as { entries?: unknown[] }).entries ?? [];
    if (!Array.isArray(entries)) throw new HttpProblem(400, 'invalid-body', 'entries[] required');

    let written = 0;
    for (const raw of entries) {
      const e = raw as Record<string, unknown>;
      const kind = String(e['subjectKind'] ?? '');
      const code = String(e['subjectCode'] ?? '');
      const page = String(e['pageKey'] ?? '');
      const access = String(e['access'] ?? '');
      if (kind !== 'job_role' && kind !== 'department') {
        throw new HttpProblem(400, 'invalid-body', `bad subjectKind: ${kind}`);
      }
      if (!(PAGE_KEYS as readonly string[]).includes(page)) {
        throw new HttpProblem(400, 'invalid-body', `unknown page: ${page}`);
      }
      if (!(PAGE_ACCESS as readonly string[]).includes(access)) {
        throw new HttpProblem(400, 'invalid-body', `bad access: ${access}`);
      }
      // The Admin page must stay reachable by the Admin job role, or the next
      // save could lock every administrator out of this very screen.
      if (kind === 'job_role' && code === 'admin' && page === 'admin' && access !== 'edit') {
        throw new HttpProblem(409, 'conflict', "The Admin role must keep 'edit' on the Admin page");
      }
      await query(
        `INSERT INTO app.page_permission (subject_kind, subject_code, page_key, access, updated_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (subject_kind, subject_code, page_key)
           DO UPDATE SET access = EXCLUDED.access, updated_at = now(),
                         updated_by = EXCLUDED.updated_by`,
        [kind, code, page, access, ctx.principal.userId],
      );
      written += 1;
    }
    await recordAudit({
      action: 'admin.page_permissions.update', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: { entries: written }, ip: req.ip,
    });
    res.json({ ok: true, written });
  }));

  r.post('/api/v1/admin/departments', role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const code = String(b['code'] ?? '').trim().toLowerCase().replace(/\s+/g, '_');
    const name = String(b['name'] ?? '').trim();
    if (!code || !name) throw new HttpProblem(400, 'invalid-body', 'code and name are required');
    await query(
      `INSERT INTO app.department (code, name) VALUES ($1, $2)
       ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, is_active = true`,
      [code, name],
    );
    await recordAudit({
      action: 'admin.department.upsert', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success', detail: { code, name }, ip: req.ip,
    });
    res.status(201).json({ code, name });
  }));

  // ── v1's PO-page top-spend tables (aggregates only, so viewer role) ──
  r.get('/api/v1/entity/top-vendors-spend', role('viewer', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    const tvLimit = qint(req.query.limit, 10, 1, 50);
    const out = await memo(v.id, ['topvendors', ctx.scope, tvLimit], () => vendorList(v.id, ctx.scope, '', tvLimit));
    res.json({ datasetVersionId: v.id, totalVendors: out.totalVendors, rows: out.rows });
  }));

  r.get('/api/v1/entity/top-materials-spend', role('viewer', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    const tmLimit = qint(req.query.limit, 10, 1, 500);
    const out = await memo(v.id, ['topmaterials', ctx.scope, tmLimit], () => topMaterialsSpend(v.id, ctx.scope, tmLimit));
    res.json({ datasetVersionId: v.id, ...out });
  }));

  // ── v1's PR Analysis tables: approval bottlenecks + requisitioner demand ──
  r.get('/api/v1/entity/approver-bottlenecks', role('viewer', async (_req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    const out = await approverBottlenecks(v.id, ctx.scope);
    const fp = sessionFingerprint(ctx.sid);
    // v1's row click: the PIC's pending release steps.
    const rows = out.rows.map((b) => ({
      ...b,
      drillPending: issueDrillToken(
        { grain: 'pr_release', filters: { picRelease: b.pic, pending: true },
          label: `Pending PR approval · ${b.pic}` } as DrillPredicate,
        v.id, ctx.scope, fp,
      ),
    }));
    res.json({ datasetVersionId: v.id, rows });
  }));

  r.get('/api/v1/entity/requisitioner-demand', role('viewer', async (_req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    const out = await requisitionerDemand(v.id, ctx.scope);
    const fp = sessionFingerprint(ctx.sid);
    const rows = out.rows.map((q) => ({
      ...q,
      drill: issueDrillToken(
        { grain: 'pr_item', filters: { requisitioner: q.requisitioner },
          label: `Requisitioner: ${q.requisitioner}` } as DrillPredicate,
        v.id, ctx.scope, fp,
      ),
    }));
    res.json({ datasetVersionId: v.id, rows });
  }));

  r.get('/api/v1/entity/material-groups', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    const gf = parseGlobalFilter(req.query as Record<string, unknown>);
    const mgArgs = [
      req.query.category === undefined ? null : String(req.query.category),
      String(req.query.q ?? ''),
      req.query.materialGroup === undefined ? null : String(req.query.materialGroup),
      qint(req.query.limit, 150, 1, 500),
      qint(req.query.offset, 0, 0, 1_000_000_000),
      gf,
    ] as const;
    const out = await memo(v.id, ['materialgroups', ctx.scope, mgArgs], () => materialGroupPage(v.id, ctx.scope, ...mgArgs));
    // v1's mgx drill: each category's counts open as rows (G3.4).
    const fp = sessionFingerprint(ctx.sid);
    // The mgt summary counts PR items (v1's grain), so its drills do too.
    //
    // ownSpendCategory, not matCat: the summary has grouped by SPEND category
    // since 15 Sep 2026 but these tokens still filtered material_category, so
    // every row opened an empty drill — the bucket label ('CHEMICAL REFINERY')
    // simply does not exist in that column. "own" because the table derives the
    // category from the requisition's own material (PRI_SPEND_CAT in
    // entity.ts); reaching through linked orders instead would drop every
    // requisition that has no order yet, which on this page is the point.
    const categories = (out['categories'] as Record<string, unknown>[]).map((c) => ({
      ...c,
      // The summary follows the filter bar (19 Oct 2026), so its drills do.
      drillAll: issueDrillToken(
        mergeIntoPredicate({ grain: 'pr_item', filters: { notDeleted: true, ownSpendCategory: c['category'] }, label: `${c['category']} — all PR items` }, gf) as unknown as DrillPredicate,
        v.id, ctx.scope, fp,
      ),
      drillOpen: issueDrillToken(
        mergeIntoPredicate({ grain: 'pr_item', filters: { notDeleted: true, ownSpendCategory: c['category'], scopeOpen: true }, label: `${c['category']} — open items` }, gf) as unknown as DrillPredicate,
        v.id, ctx.scope, fp,
      ),
    }));
    res.json({ datasetVersionId: v.id, asOfDate: v.asOfDate, ...out, categories });
  }));

  // ── G3.1/G3.2: vendor pivot and the all-vendors OTD chart ──
  r.get('/api/v1/entity/vendor-pivot', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    const out = await vendorPivot(
      v.id, ctx.scope, String(req.query.q ?? ''),
      qint(req.query.limit, 40, 1, 200),
      qint(req.query.offset, 0, 0, 1_000_000_000),
      parseGlobalFilter(req.query as Record<string, unknown>),
      sortOf(req.query as Record<string, unknown>),
    );
    res.json({ datasetVersionId: v.id, asOfDate: v.asOfDate, ...out });
  }));

  r.get('/api/v1/entity/vendor-pivot/:code', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    res.json({
      datasetVersionId: v.id,
      materials: await vendorPivotMaterials(
        v.id, ctx.scope, String(req.params.code), parseGlobalFilter(req.query as Record<string, unknown>),
      ),
    });
  }));

  r.get('/api/v1/entity/vendor-otd', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    const tol = await lateToleranceDays();
    res.json({
      datasetVersionId: v.id,
      toleranceDays: tol,
      note: `On-time = receipt within ${tol} day${tol === 1 ? '' : 's'} of the PO delivery date (EINDT; the tolerance is set in Admin → Rules). EINDT equals the document date on 37.4% of lines — treat as indicative.`,
      vendors: await vendorOtdChart(
        v.id, ctx.scope, qint(req.query.limit, 40, 1, 100),
        parseGlobalFilter(req.query as Record<string, unknown>), String(req.query.sort ?? 'lines'),
      ),
    });
  }));

  // ── W6: steward tooling ──────────────────────────────────────────────────

  r.get('/api/v1/admin/fx', role('analyst', async (_req, res) => {
    const v = await version();
    res.json({ datasetVersionId: v.id, ...(await fxTable(v.id)) });
  }));

  r.get('/api/v1/admin/exclusions', role('steward', async (_req, res) => {
    // No dataset is NOT an error here: a new installation sets its exclusions
    // BEFORE the first load (they are applied while loading). The options are
    // only the values found in the data, so they are empty until then and the
    // editor takes typed codes instead (hasDataset false).
    const v = await currentVersion();
    res.json({
      hasDataset: v !== null,
      current: await loadExclusions(),
      options: v ? await exclusionOptions(v.id) : { docTypes: [], purchGroups: [], purchOrgs: [] },
      coupaOptions: await coupaExclusionOptions(),
      coupaPlantOptions: await coupaPlantOptions(),
      note: 'Changes apply on the next recompute (Admin > Recompute), not instantly.',
      // The Coupa list is the exception and the UI says so: it is enforced by
      // views over a continuously-polled store, not by the transform, so it
      // needs no rebuild.
      coupaNote: 'Coupa purchasing-group and plant exclusions apply immediately on save — no recompute needed.',
    });
  }));

  r.put('/api/v1/admin/exclusions', role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as {
      docTypes?: unknown; purchGroups?: unknown; purchOrgs?: unknown; coupaPurchGroups?: unknown;
      coupaPlants?: unknown; holdPos?: unknown; intercoVendorPrefixes?: unknown; poNoContains?: unknown;
    };
    const list = (x: unknown, cap = 50): string[] =>
      Array.isArray(x) ? x.map(String).map((v2) => v2.trim()).filter((v2) => v2 !== '').slice(0, cap) : [];
    const next = {
      docTypes: list(b.docTypes),
      purchGroups: list(b.purchGroups),
      purchOrgs: list(b.purchOrgs),
      // A larger cap: Coupa carries far more purchasing groups than the SAP
      // facts do, and the first real request named 16 at once.
      coupaPurchGroups: list(b.coupaPurchGroups, 300),
      coupaPlants: normalisePlantPrefixes(list(b.coupaPlants, 300)),
      holdPos: b.holdPos === true || b.holdPos === 'true',
      intercoVendorPrefixes: list(b.intercoVendorPrefixes),
      poNoContains: list(b.poNoContains),
    };

    const before = await loadExclusions();
    // An older client that does not know the plant list must not wipe it.
    if (b.coupaPlants === undefined) next.coupaPlants = before.coupaPlants;
    if (b.poNoContains === undefined) next.poNoContains = before.poNoContains;
    await saveExclusions(next, ctx.principal.userId);
    // The Coupa lists are live in the views, but memoised pages (Open Items'
    // Coupa invoice note) hold the old answer until the next publish - drop them.
    if (JSON.stringify([before.coupaPurchGroups, before.coupaPlants])
        !== JSON.stringify([next.coupaPurchGroups, next.coupaPlants])) clearResultCache();
    await recordAudit({
      action: 'admin.exclusions.update', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: { before, after: next }, ip: req.ip,
    });
    // Whether a rebuild is actually needed, so the UI does not spend a minute
    // recomputing every fact when only the Coupa list moved (that list is
    // enforced by views and is live the moment it is committed).
    const sapChanged =
      JSON.stringify([before.docTypes, before.purchGroups, before.purchOrgs,
        before.holdPos, before.intercoVendorPrefixes, before.poNoContains])
      !== JSON.stringify([next.docTypes, next.purchGroups, next.purchOrgs,
        next.holdPos, next.intercoVendorPrefixes, next.poNoContains]);
    res.json({ saved: next, appliesFromNextRecompute: sapChanged, recomputeRequired: sapChanged });
  }));

  r.get('/api/v1/admin/mappings/:feed', role('steward', async (req, res) => {
    const feed = String(req.params.feed) as Feed;
    if (!FEEDS.includes(feed)) throw new HttpProblem(400, 'invalid-parameter', 'Unknown feed');
    res.json(await mappingStatus(feed));
  }));

  r.put('/api/v1/admin/mappings/:feed', role('steward', async (req, res, ctx) => {
    const feed = String(req.params.feed) as Feed;
    if (!FEEDS.includes(feed)) throw new HttpProblem(400, 'invalid-parameter', 'Unknown feed');
    const { field, sourceHeader } = (req.body ?? {}) as { field?: string; sourceHeader?: string | null };
    if (!field) throw new HttpProblem(400, 'invalid-body', 'field is required');

    await saveMapping(feed, field, sourceHeader ?? null, ctx.principal.userId);
    await recordAudit({
      action: 'admin.mapping.update', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      objectType: 'column_mapping', objectId: `${feed}.${field}`,
      detail: { sourceHeader: sourceHeader ?? null }, ip: req.ip,
    });
    res.json({ feed, field, sourceHeader: sourceHeader ?? null, appliesFromNextIngest: true });
  }));

  // ── Coupa integration (TECH_04) ──────────────────────────────────────────

  r.get('/api/v1/admin/coupa', role('steward', async (_req, res) => {
    const rules = await loadRuleSnapshot();
    const status = await query(
      `SELECT object, last_updated_at, last_run_at, last_status, last_error, last_trigger,
              rows_upserted, runs
         FROM ops.coupa_watermark ORDER BY object`,
    );
    const counts = await queryOne<Record<string, number>>(
      // RAW tables on purpose, unlike the analytics endpoints below: this is the
      // sync diagnostic. It answers "did the poller store what Coupa has", so it
      // must report everything fetched — applying data exclusions here would
      // make a working sync look like it had lost rows.
      `SELECT (SELECT count(*) FROM ops.coupa_sourcing_event)::int AS sourcing_events,
              (SELECT count(*) FROM ops.coupa_supplier_response)::int AS supplier_responses,
              (SELECT count(*) FROM ops.coupa_po_line)::int AS po_lines,
              (SELECT count(*) FROM ops.coupa_receipt)::int AS receipts,
              (SELECT count(*) FROM ops.coupa_invoice)::int AS invoices,
              (SELECT count(*) FROM ops.coupa_payment)::int AS payments`,
    );
    res.json({
      configured: coupaConfigured(),
      host: coupaHost(),
      objects: COUPA_OBJECTS,
      config: {
        enabled: rules['coupa.sync_enabled'] === true || rules['coupa.sync_enabled'] === 'true',
        intervalMinutes: Number(rules['coupa.sync_interval_minutes'] ?? 10),
        lookbackMinutes: Number(rules['coupa.lookback_minutes'] ?? 15),
      },
      status,
      counts,
    });
  }));

  r.put('/api/v1/admin/coupa/config', role('admin', async (req, res, ctx) => {
    const bdy = (req.body ?? {}) as { enabled?: unknown; intervalMinutes?: unknown };
    const enabled = bdy.enabled === true;
    // The backend owns the clamp: the PRD requirement is 5-10 minutes, the
    // panel offers 5-60; anything outside is corrected, not rejected.
    const interval = Math.min(Math.max(Number(bdy.intervalMinutes ?? 10) || 10, 5), 60);
    const today = new Date().toISOString().slice(0, 10);
    for (const [key, value] of [
      ['coupa.sync_enabled', enabled],
      ['coupa.sync_interval_minutes', interval],
    ] as const) {
      await query(
        `INSERT INTO app.rule_config (rule_key, rule_value, effective_from, note, created_by)
         VALUES ($1, $2::jsonb, $3, 'Coupa panel', $4)
         ON CONFLICT (rule_key, effective_from)
           DO UPDATE SET rule_value = EXCLUDED.rule_value, note = EXCLUDED.note, created_by = EXCLUDED.created_by`,
        [key, JSON.stringify(value), today, ctx.principal.userId],
      );
    }
    await recordAudit({
      action: 'admin.coupa.config', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: { enabled, intervalMinutes: interval }, ip: req.ip,
    });
    res.json({ enabled, intervalMinutes: interval });
  }));

  // Data Hub exchange rates (040, 23 Oct 2026): what the last run did, and a
  // manual run. Fire-and-forget like Coupa's: a first snapshot pages the whole
  // master; the page polls the status for the outcome.
  r.get('/api/v1/admin/dhm/fx', role('steward', async (_req, res) => {
    res.json(await dhmFxStatus());
  }));

  r.post('/api/v1/admin/dhm/fx/sync', role('steward', async (req, res, ctx) => {
    if (dhmFxSyncInFlight()) {
      res.json({ outcome: 'locked' });
      return;
    }
    void runDhmFxSync('manual')
      .then((out) => recordAudit({
        action: 'dhm.fx.sync', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
        outcome: out.outcome === 'error' ? 'failure' : 'success',
        detail: { ...out },
        ip: req.ip,
      }))
      .catch(() => undefined);
    res.json({ outcome: 'started' });
  }));

  // The Data Hub plant master (26 Nov 2026): status and Sync now.
  // ── PR follow-up (11 Dec 2026) ─────────────────────────────────────────
  //
  // Open Items at 'edit' is the procurement team: status, blanket mark and
  // comments. At 'view' a requester (BUH, Store) may read and comment. The PR
  // must be within the reader's data scope.
  const followupRights = async (ctx: { principal: { userId: string; roles: Role[] } }) => {
    const pages = await resolvePages(ctx.principal.userId, ctx.principal.roles);
    return { view: allows(pages, 'openitems', 'view'), edit: allows(pages, 'openitems', 'edit') };
  };
  const prNoOf = (v: unknown): string => {
    const x = String(v ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,30}$/.test(x)) throw new HttpProblem(400, 'invalid-parameter', 'PR number is not valid');
    return x;
  };

  r.get('/api/v1/pr/:prNo/followup', role('viewer', async (req, res, ctx) => {
    requireScope(ctx);
    const rights = await followupRights(ctx);
    if (!rights.view) throw new HttpProblem(403, 'forbidden', 'Open Items access is needed to see a PR follow-up');
    const v = await version();
    const f = await getFollowup(v.id, ctx.scope, prNoOf(req.params.prNo));
    if (!f) throw new HttpProblem(404, 'not-found', 'This PR is not in the current data, or not in your data scope');
    res.json({ ...f, canEdit: rights.edit, canComment: rights.view, labels: FOLLOWUP_LABEL });
  }));

  r.post('/api/v1/pr/:prNo/followup', role('viewer', async (req, res, ctx) => {
    requireScope(ctx);
    const rights = await followupRights(ctx);
    if (!rights.view) throw new HttpProblem(403, 'forbidden', 'Open Items access is needed to comment on a PR');
    const prNo = prNoOf(req.params.prNo);
    const b = (req.body ?? {}) as { status?: unknown; blanket?: unknown; comment?: unknown };
    const status = parseFollowupStatus(b.status);
    if (b.status !== undefined && status === undefined) throw new HttpProblem(400, 'invalid-parameter', 'status must be need_info, on_hold, proceed or null');
    const blanket = b.blanket === undefined ? undefined : b.blanket === true || b.blanket === 'true';
    const comment = b.comment === undefined ? undefined : String(b.comment).slice(0, 4000);
    if ((status !== undefined || blanket !== undefined) && !rights.edit) {
      throw new HttpProblem(403, 'forbidden', 'Only the procurement team (Open Items: edit) can set a status or mark a blanket PR');
    }
    if (status === undefined && blanket === undefined && (comment ?? '').trim() === '') {
      throw new HttpProblem(400, 'invalid-body', 'Nothing to change');
    }
    const v = await version();
    if (!(await getFollowup(v.id, ctx.scope, prNo))) {
      throw new HttpProblem(404, 'not-found', 'This PR is not in the current data, or not in your data scope');
    }
    const out = await setFollowup(v.id, prNo, { status, blanket, comment }, {
      email: ctx.principal.email, side: rights.edit ? 'procurement' : 'requester',
    });
    await recordAudit({
      action: 'pr.followup', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      objectType: 'pr', objectId: prNo, outcome: 'success',
      detail: { status, blanket, commented: Boolean(comment && comment.trim()), emailed: out.emailed }, ip: req.ip,
    });
    res.json({ ...(await getFollowup(v.id, ctx.scope, prNo)), canEdit: rights.edit, canComment: true, labels: FOLLOWUP_LABEL, emailed: out.emailed });
  }));

  // ── Vendor delivery reminders (11 Dec 2026) ─────────────────────────────
  r.get('/api/v1/admin/vendor-reminders', role('steward', async (_req, res) => {
    const st = await reminderSettings();
    const c = await reminderCandidates(st.daysBefore);
    // The groups that handle open PO lines, and any with a sender already set:
    // the full list of purchasing groups is ~300 rows, most never on an open PO.
    const cv = await currentVersion();
    const contacts = await query(
      `WITH open_pg AS (
         SELECT pol.purch_group AS code, count(DISTINCT pol.po_no)::int AS open_pos
           FROM core.fact_po_line pol
          WHERE pol.dataset_version_id = $1 AND pol.status IN ('PO-No GR', 'Partially Delivered')
            AND NOT pol.is_sto AND NOT pol.is_deleted AND pol.purch_group IS NOT NULL
          GROUP BY 1
       )
       SELECT k.code,
              (SELECT max(g.description) FROM core.dim_purch_group g WHERE g.code = k.code) AS description,
              c.email, c.name, c.updated_by AS "updatedBy", c.updated_at AS "updatedAt",
              COALESCE(o.open_pos, 0) AS "openPos"
         FROM (SELECT code FROM open_pg UNION SELECT code FROM app.purch_group_contact) k
         LEFT JOIN app.purch_group_contact c ON c.code = k.code
         LEFT JOIN open_pg o ON o.code = k.code
        ORDER BY COALESCE(o.open_pos, 0) DESC, k.code`,
      [cv?.id ?? 0],
    );
    const runs = await query(
      `SELECT id, run_at AS "runAt", trigger, candidates, sent, failed, skipped, note
         FROM ops.vendor_reminder_run ORDER BY run_at DESC LIMIT 15`,
    );
    const recent = await query(
      `SELECT po_no AS "poNo", po_item AS "poItem", delivery_date AS "deliveryDate", vendor_code AS "vendorCode",
              to_email AS "to", from_email AS "from", status, reason, created_at AS "at"
         FROM ops.vendor_reminder ORDER BY created_at DESC LIMIT 50`,
    );
    res.json({
      settings: st, notifyEnabled: (await loadNotifyConfig()).enabled,
      asOf: c.asOf, dataAgeDays: c.ageDays, today: c.today,
      preview: c.pos.slice(0, 300), previewTotal: c.pos.length,
      previewSendable: c.pos.filter((p2) => p2.skip === null).length,
      contacts, runs, recent,
    });
  }));

  r.put('/api/v1/admin/vendor-reminders/settings', role('admin', async (req, res, ctx) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const today = new Date().toISOString().slice(0, 10);
    const set = async (key: string, value: unknown) => {
      await setRule(key, value, today, 'Admin → Notifications → Vendor reminders', ctx.principal.userId);
    };
    if (b['enabled'] !== undefined) await set('notify.vendor_reminder_enabled', b['enabled'] === true);
    const n = (k: string, lo: number, hi: number) => {
      const x = Number(b[k]);
      if (!Number.isInteger(x) || x < lo || x > hi) throw new HttpProblem(400, 'invalid-parameter', `${k} must be a whole number ${lo}-${hi}`);
      return x;
    };
    if (b['daysBefore'] !== undefined) await set('notify.vendor_reminder_days', n('daysBefore', 1, 60));
    if (b['hour'] !== undefined) await set('notify.vendor_reminder_hour', n('hour', 0, 23));
    if (b['maxPerRun'] !== undefined) await set('notify.vendor_reminder_max_per_run', n('maxPerRun', 1, 2000));
    if (b['prFollowupEmails'] !== undefined) await set('notify.pr_followup_emails', b['prFollowupEmails'] === true);
    await recordAudit({
      action: 'admin.vendor_reminders.settings', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      outcome: 'success', detail: b, ip: req.ip,
    });
    res.json({ settings: await reminderSettings() });
  }));

  r.put('/api/v1/admin/purch-group-contacts/:code', role('steward', async (req, res, ctx) => {
    const code = String(req.params.code ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,10}$/.test(code)) throw new HttpProblem(400, 'invalid-parameter', 'Purchasing group code is not valid');
    const b = (req.body ?? {}) as { email?: unknown; name?: unknown };
    const email = String(b.email ?? '').trim();
    if (email === '') {
      await query(`DELETE FROM app.purch_group_contact WHERE code = $1`, [code]);
    } else {
      if (!isEmail(email)) throw new HttpProblem(400, 'invalid-parameter', 'That is not an email address');
      await query(
        `INSERT INTO app.purch_group_contact (code, email, name, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (code) DO UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [code, email.toLowerCase(), b.name === undefined || b.name === '' ? null : String(b.name).slice(0, 120), ctx.principal.email],
      );
    }
    await recordAudit({
      action: 'admin.purch_group_contact', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      objectType: 'purch_group', objectId: code, outcome: 'success', detail: { email: email || null }, ip: req.ip,
    });
    res.json({ ok: true });
  }));

  r.post('/api/v1/admin/vendor-reminders/run', role('admin', async (req, res, ctx) => {
    const out = await runVendorReminders('manual');
    await recordAudit({
      action: 'admin.vendor_reminders.run', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
      outcome: out.outcome === 'ran' ? 'success' : 'failure', detail: { ...out }, ip: req.ip,
    });
    res.json(out);
  }));

  r.get('/api/v1/admin/dhm/plant', role('steward', async (_req, res) => {
    res.json(await dhmPlantStatus());
  }));

  r.post('/api/v1/admin/dhm/plant/sync', role('steward', async (req, res, ctx) => {
    if (dhmPlantSyncInFlight()) {
      res.json({ outcome: 'locked' });
      return;
    }
    void runDhmPlantSync('manual')
      .then((out) => recordAudit({
        action: 'dhm.plant.sync', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
        outcome: out.outcome === 'error' ? 'failure' : 'success',
        detail: { ...out },
        ip: req.ip,
      }))
      .catch(() => undefined);
    res.json({ outcome: 'started' });
  }));

  r.post('/api/v1/admin/coupa/sync', role('steward', async (req, res, ctx) => {
    // Fire-and-forget: a COLD run pages every object and can exceed any HTTP
    // timeout (nginx cuts at 300s), which made a healthy sync look failed.
    // The advisory lock inside runCoupaSync still prevents overlap, and the
    // per-object 'running' watermark lets the panel poll for progress.
    if (coupaSyncInFlight()) {
      res.json({ outcome: 'locked', trigger: 'manual', objects: [] });
      return;
    }
    void runCoupaSync('manual')
      .then(async (out) => {
        await notifyCoupaErrors('manual', out);
        await recordAudit({
          action: 'coupa.sync', actorUserId: ctx.principal.userId, actorEmail: ctx.principal.email,
          outcome: out.outcome === 'error' ? 'failure' : 'success',
          detail: {
            outcome: out.outcome,
            objects: out.objects.map((o) => ({ object: o.object, status: o.status, rows: o.rowsUpserted })),
          },
          ip: req.ip,
        });
      })
      .catch(() => undefined);
    res.status(202).json({ outcome: 'started', trigger: 'manual', objects: [] });
  }));

  // The Coupa tab's data: sourcing + invoice/payment aggregates WITH the rows
  // behind them in one payload. Figures and their rows travel together until
  // Coupa grains join the drill-token machinery (C4b).
  // ── Coupa Sourcing page (modelled on Coupa Analytics 1013/1012) ──────────
  /*
   * Coupa sourcing. Vendor Type filter (19 Nov 2026): Local / Import, resolved
   * per supplier response (046 - Coupa's quote supplier has no supplier number,
   * so it is matched to the supplier master by name or email). With a type
   * chosen, bids are that type's and events are those that drew at least one
   * bid of that type.
   */
  /*
   * An event's SAP requisition (21 Nov 2026), shown as "PR No".
   *
   * The column the page showed was Coupa's custom field sourcing-ref, which is
   * free text: on the local copy of production 0 of its values was an SAP PR
   * (036 found the same). The PR is resolved instead, first match wins:
   *   1. the event's Coupa requisition -> that requisition's Coupa PO lines ->
   *      the SAP PR they carry (structured, 036);
   *   2. a 10-digit number in the event description from an SAP PR SERIES -
   *      its first four digits are those of PRs in the current SAP dataset.
   *      PR and PO series never share four digits here (PR 1000/1010/1580...,
   *      PO 1002/1012/1582...), so a PO number never passes, while a PR raised
   *      after the last SAP load (newer than the dataset) still does.
   * Events whose requisition has no Coupa PO yet and no PR in the description
   * stay blank - the requisition itself would say, but the integration user may
   * not read Coupa requisitions (HTTP 403).
   */
  // The SAP PR series (first four digits) of the current dataset, looked up
  // once per published version: checking each event against the PR table made
  // the page 2x slower. Digits only, so the list is safe to inline.
  let prSeriesCache: { v: number | null; sql: string } | null = null;
  const prSeriesSql = async (): Promise<string> => {
    const cur = await queryOne<{ id: number | null }>(
      `SELECT current_version_id AS id FROM core.dataset_pointer WHERE id = 1`,
    );
    const v = cur?.id ?? null;
    if (prSeriesCache && prSeriesCache.v === v) return prSeriesCache.sql;
    const rows = v === null ? [] : await query<{ p: string }>(
      `SELECT DISTINCT left(pr_no, 4) AS p FROM core.fact_pr_item WHERE dataset_version_id = $1`, [v],
    );
    const list = rows.map((r2) => r2.p).filter((p2) => /^[0-9]{4}$/.test(p2));
    const sql = list.length === 0 ? `ARRAY[]::text[]` : `ARRAY[${list.map((p2) => `'${p2}'`).join(',')}]::text[]`;
    prSeriesCache = { v, sql };
    return sql;
  };
  const EVENT_PR_SQL = (e: string, series: string): string => `COALESCE(
      (SELECT min(_pl.sap_pr_no) FROM ops.coupa_po_line _pl
        WHERE _pl.requisition_id = ${e}.requisition_id AND _pl.sap_pr_no ~ '^[0-9]{10}$'),
      (SELECT min(_m[1]) FROM regexp_matches(COALESCE(${e}.description, ''), '(1[0-9]{9})', 'g') AS _m
        WHERE left(_m[1], 4) = ANY(${series})))`;

  /*
   * Two competition checks (27 Nov 2026), one definition each, shared by the
   * Sourcing cards and the rows they open.
   *
   * Few bidders: an event that went out to suppliers (not a template, test or
   * draft) with fewer than three DIFFERENT suppliers submitting a bid.
   * Not lowest: an awarded bid when another bid on the same event, in the same
   * currency, was cheaper (positive amounts only).
   * Both read the response TABLE: the event or bid has already passed the
   * exclusions through the views (see the note on the joins below).
   */
  const SENT_TO_SUPPLIERS = `e.state NOT IN ('template','test_complete','new','draft')`;
  const BIDDERS_SQL = `(SELECT count(DISTINCT _b.supplier_name) FROM ops.coupa_supplier_response _b
                         WHERE _b.quote_request_id = e.id AND _b.state = 'submitted')`;
  const CHEAPER_BID = (r: string): string => `EXISTS (SELECT 1 FROM ops.coupa_supplier_response _c
      WHERE _c.quote_request_id = ${r}.quote_request_id AND _c.state = 'submitted' AND _c.total_amount > 0
        AND COALESCE(NULLIF(_c.currency,''), '-') = COALESCE(NULLIF(${r}.currency,''), '-')
        AND _c.total_amount < ${r}.total_amount)`;

  r.get('/api/v1/coupa/sourcing', role('analyst', async (req, res) => {
    const series = await prSeriesSql();
    const vt = parseVendorType((req.query as Record<string, unknown>)['vendorType']);
    const vtLabel = vt === null ? null : vt === 'local' ? 'Local' : 'Import';
    const p: unknown[] = vtLabel === null ? [] : [vtLabel];
    const evType = vtLabel === null ? ''
      : ` AND EXISTS (SELECT 1 FROM ops.v_coupa_supplier_response vr
                       WHERE vr.quote_request_id = e.id AND vr.vendor_type = $1)`;
    const rType = vtLabel === null ? '' : ' AND r.vendor_type = $1';

    // Cached until the Coupa data or the dataset version changes, and its
    // queries run together (24 Nov 2026, performance pass): 2.5-3 s per visit
    // before, every one re-checking the exclusions through the views.
    const ver = await currentVersion();
    const page = await memo(ver?.id ?? 0, ['coupa-sourcing', vt, await coupaFingerprint(false)], async () => {
      const kpisQ = query<Record<string, unknown>>(
        `SELECT count(*)::int AS events,
                count(*) FILTER (WHERE e.state NOT IN ('complete','canceled','template','test_complete'))::int AS open_events,
                count(*) FILTER (WHERE e.state = 'complete')::int AS completed,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (e.end_time - e.submit_time))/86400.0)
                  FILTER (WHERE e.submit_time IS NOT NULL AND e.end_time IS NOT NULL) AS median_cycle_days,
                sum(e.planned_savings) FILTER (WHERE e.currency = 'IDR') AS planned_savings_idr,
                count(*) FILTER (WHERE e.planned_savings IS NOT NULL AND e.currency <> 'IDR')::int AS savings_other_ccy,
                count(*) FILTER (WHERE ${SENT_TO_SUPPLIERS})::int AS sent_events,
                count(*) FILTER (WHERE ${SENT_TO_SUPPLIERS} AND ${BIDDERS_SQL} < 3)::int AS few_bidders
           FROM ops.v_coupa_sourcing_event e WHERE e.state <> 'template'${evType}`,
        p,
      );
      const bidsQ = query<Record<string, unknown>>(
        `SELECT count(*)::int AS responses,
                count(DISTINCT r.quote_request_id)::int AS events_with_bids,
                count(DISTINCT r.supplier_name)::int AS suppliers,
                round(count(*)::numeric / NULLIF(count(DISTINCT r.quote_request_id), 0), 1) AS avg_bids_per_event,
                count(*) FILTER (WHERE r.awarded)::int AS awarded,
                count(*) FILTER (WHERE r.awarded AND r.total_amount > 0 AND ${CHEAPER_BID('r')})::int AS not_lowest
           FROM ops.v_coupa_supplier_response r WHERE r.state = 'submitted'${rType}`,
        p,
      );
      /*
       * The event pipeline (19 Nov 2026). It used to be one sentence of totals in
       * an otherwise empty panel. Now: every event by the stage its Coupa state
       * puts it in, in pipeline order, then the bid funnel. Templates and test
       * events are not events anyone is running and stay out.
       */
      const pipelineQ = query<{ stage: string; events: number; with_bids: number; awarded: number }>(
        `WITH ev AS (
           SELECT e.id,
                  CASE WHEN e.state IN ('new','draft') THEN 'draft'
                       WHEN e.state = 'prod' THEN 'live'
                       WHEN e.state = 'pause' THEN 'paused'
                       WHEN e.state = 'closed_for_edit' THEN 'evaluation'
                       WHEN e.state = 'complete' THEN 'complete'
                       WHEN e.state = 'canceled' THEN 'canceled'
                       ELSE 'other' END AS stage
             FROM ops.v_coupa_sourcing_event e
            WHERE e.state NOT IN ('template','test_complete')${evType}
         )
         SELECT ev.stage, count(*)::int AS events,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM ops.v_coupa_supplier_response r
                                                WHERE r.quote_request_id = ev.id AND r.state = 'submitted'${rType}))::int AS with_bids,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM ops.v_coupa_supplier_response r
                                                WHERE r.quote_request_id = ev.id AND r.awarded${rType}))::int AS awarded
           FROM ev GROUP BY 1`,
        p,
      );
      const eventsByMonthQ = query(
        `SELECT to_char(e.created_at,'YYYY-MM') AS mk, count(*)::int AS events,
                count(*) FILTER (WHERE e.state = 'complete')::int AS completed
           FROM ops.v_coupa_sourcing_event e
          WHERE e.state <> 'template' AND e.created_at IS NOT NULL${evType}
          GROUP BY 1 ORDER BY 1`,
        p,
      );
      // The response VIEW already keeps only bids whose event passes the exclusions,
      // so the joins below use the event TABLE: joining the event view as well made
      // Postgres re-check the exclusions per row - 20-26 s per query on 44k bids,
      // 0.2 s this way, same rows (19 Nov 2026).
      // Coupa's 'Spend by Commodity / Supplier and Event Type': awarded bid
      // amounts, IDR documents only (strict - other currencies are counted, not
      // converted, because the ops store has no per-line FX equivalents).
      const byCommodityQ = query(
        `SELECT COALESCE(e.commodity,'(none)') AS commodity,
                count(*)::int AS awarded_bids,
                sum(r.total_amount) FILTER (WHERE COALESCE(NULLIF(r.currency,''), e.currency, 'IDR') = 'IDR') AS amount_idr,
                count(*) FILTER (WHERE COALESCE(NULLIF(r.currency,''), e.currency, 'IDR') <> 'IDR')::int AS other_ccy
           FROM ops.v_coupa_supplier_response r
           JOIN ops.coupa_sourcing_event e ON e.id = r.quote_request_id
          WHERE r.awarded${rType}
          GROUP BY 1 ORDER BY 3 DESC NULLS LAST LIMIT 12`,
        p,
      );
      const bySupplierQ = query(
        `SELECT r.supplier_name, max(r.vendor_type) AS vendor_type,
                count(*)::int AS awarded_bids,
                sum(r.total_amount) FILTER (WHERE COALESCE(NULLIF(r.currency,''), e.currency, 'IDR') = 'IDR') AS amount_idr,
                count(*) FILTER (WHERE COALESCE(NULLIF(r.currency,''), e.currency, 'IDR') <> 'IDR')::int AS other_ccy
           FROM ops.v_coupa_supplier_response r
           JOIN ops.coupa_sourcing_event e ON e.id = r.quote_request_id
          WHERE r.awarded AND r.supplier_name IS NOT NULL${rType}
          GROUP BY 1 ORDER BY 4 DESC NULLS LAST LIMIT 12`,
        p,
      );
      // Coupa's Sourcing Data Table (1012), response grain.
      const dataTableQ = query(
        `SELECT r.quote_request_id AS event_id, e.event_type, e.state AS event_state,
                e.commodity, left(e.description, 60) AS description, ${EVENT_PR_SQL('e', series)} AS pr_no,
                r.supplier_name, r.vendor_type, r.awarded, r.submitted_at, r.total_amount,
                COALESCE(NULLIF(r.currency,''), e.currency) AS currency,
                (SELECT count(*) FROM ops.v_coupa_supplier_response r2
                  WHERE r2.quote_request_id = r.quote_request_id AND r2.state = 'submitted')::int AS bids_on_event
           FROM ops.v_coupa_supplier_response r
           JOIN ops.coupa_sourcing_event e ON e.id = r.quote_request_id
          WHERE TRUE${rType}
          ORDER BY r.submitted_at DESC NULLS LAST, r.quote_request_id DESC
          LIMIT 200`,
        p,
      );
      const typeCoverageQ = query<Record<string, unknown>>(
        `SELECT count(*) FILTER (WHERE vendor_type = 'Local')::int AS local,
                count(*) FILTER (WHERE vendor_type = 'Import')::int AS import,
                count(*) FILTER (WHERE vendor_type IS NULL)::int AS unknown
           FROM ops.v_coupa_supplier_response WHERE state = 'submitted'`,
      );
      const [[kpis], [bids], pipeline, eventsByMonth, byCommodity, bySupplier, dataTable, [typeCoverage]] =
        await Promise.all([kpisQ, bidsQ, pipelineQ, eventsByMonthQ, byCommodityQ, bySupplierQ, dataTableQ, typeCoverageQ]);
      return { kpis, bids, pipeline, eventsByMonth, byCommodity, bySupplier, dataTable, typeCoverage };
    });
    const wm = await query(
      `SELECT object, last_updated_at, last_run_at, last_status FROM ops.coupa_watermark
        WHERE object IN ('quote_requests') ORDER BY object`,
    );
    res.json({ configured: coupaConfigured(), vendorType: vt, ...page, watermarks: wm });
  }));

  /*
   * The rows behind a Sourcing figure (21 Nov 2026): every card, chart bar,
   * table row, pipeline stage and funnel step opens the events or bids it
   * counts, in the Sourcing data table's columns.
   *
   * `what` names the figure; each entry is the SAME predicate the figure is
   * computed with in /api/v1/coupa/sourcing above, so the popup's count is the
   * figure's count. Only these keys exist - nothing from the request reaches
   * SQL except bound values (stage, month, commodity, supplier).
   */
  r.get('/api/v1/coupa/sourcing/rows', role('analyst', async (req, res) => {
    const series = await prSeriesSql();
    const q = req.query as Record<string, unknown>;
    const what = String(q['what'] ?? '');
    const vt = parseVendorType(q['vendorType']);
    const vtLabel = vt === null ? null : vt === 'local' ? 'Local' : 'Import';
    const limit = qint(q['limit'], 200, 1, 1000);
    const offset = qint(q['offset'], 0, 0, 1_000_000);
    const params: unknown[] = [];
    const bind = (v: unknown): string => { params.push(v); return `$${params.length}`; };
    const evType = (): string => (vtLabel === null ? '' : ` AND EXISTS (SELECT 1 FROM ops.v_coupa_supplier_response vr
                       WHERE vr.quote_request_id = e.id AND vr.vendor_type = ${bind(vtLabel)})`);
    const rType = (): string => (vtLabel === null ? '' : ` AND r.vendor_type = ${bind(vtLabel)}`);
    const STAGE_SQL = `CASE WHEN e.state IN ('new','draft') THEN 'draft'
                            WHEN e.state = 'prod' THEN 'live'
                            WHEN e.state = 'pause' THEN 'paused'
                            WHEN e.state = 'closed_for_edit' THEN 'evaluation'
                            WHEN e.state = 'complete' THEN 'complete'
                            WHEN e.state = 'canceled' THEN 'canceled'
                            ELSE 'other' END`;
    const str = (k: string): string => {
      const v = String(q[k] ?? '').trim();
      if (v === '') throw new HttpProblem(400, 'bad-request', `${k} is required for ${what}`);
      return v;
    };

    // Event-grain figures: the WHERE over ops.v_coupa_sourcing_event e.
    const EVENT: Record<string, () => { where: string; label: string }> = {
      events: () => ({ where: `e.state <> 'template'${evType()}`, label: 'Sourcing events' }),
      open: () => ({
        where: `e.state NOT IN ('complete','canceled','template','test_complete')${evType()}`,
        label: 'Open events',
      }),
      completed: () => ({ where: `e.state = 'complete'${evType()}`, label: 'Completed events' }),
      few_bidders: () => ({
        where: `e.state <> 'template' AND ${SENT_TO_SUPPLIERS} AND ${BIDDERS_SQL} < 3${evType()}`,
        label: 'Events with fewer than 3 participating suppliers',
      }),
      cycle: () => ({
        where: `e.state <> 'template' AND e.submit_time IS NOT NULL AND e.end_time IS NOT NULL${evType()}`,
        label: 'Events with a cycle (submit → end)',
      }),
      with_bids: () => ({
        where: `e.state <> 'template' AND EXISTS (SELECT 1 FROM ops.v_coupa_supplier_response r
                  WHERE r.quote_request_id = e.id AND r.state = 'submitted'${rType()})${evType()}`,
        label: 'Events with a bid',
      }),
      stage: () => {
        const st = str('stage');
        return {
          where: `e.state NOT IN ('template','test_complete') AND ${STAGE_SQL} = ${bind(st)}${evType()}`,
          label: `Events at stage ${st}`,
        };
      },
      month_events: () => {
        const mk = str('month');
        return {
          where: `e.state <> 'template' AND to_char(e.created_at,'YYYY-MM') = ${bind(mk)}${evType()}`,
          label: `Events created in ${mk}`,
        };
      },
      month_completed: () => {
        const mk = str('month');
        return {
          where: `e.state = 'complete' AND to_char(e.created_at,'YYYY-MM') = ${bind(mk)}${evType()}`,
          label: `Events created in ${mk}, completed`,
        };
      },
    };
    // Bid-grain figures: the WHERE over v_coupa_supplier_response r JOIN the event table e.
    const BID: Record<string, () => { where: string; label: string }> = {
      bids: () => ({ where: `r.state = 'submitted'${rType()}`, label: 'Submitted bids' }),
      awarded_bids: () => ({ where: `r.state = 'submitted' AND r.awarded${rType()}`, label: 'Awarded bids' }),
      award_not_lowest: () => ({
        where: `r.state = 'submitted' AND r.awarded AND r.total_amount > 0 AND ${CHEAPER_BID('r')}${rType()}`,
        label: 'Awards not given to the lowest bid',
      }),
      commodity: () => {
        const c = str('commodity');
        return {
          where: `r.awarded AND COALESCE(e.commodity,'(none)') = ${bind(c)}${rType()}`,
          label: `Awarded bids — ${c}`,
        };
      },
      supplier: () => {
        const sp = str('supplier');
        return { where: `r.awarded AND r.supplier_name = ${bind(sp)}${rType()}`, label: `Awarded bids — ${sp}` };
      },
    };

    if (EVENT[what]) {
      const { where, label } = EVENT[what]!();
      const [tot] = await query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ops.v_coupa_sourcing_event e WHERE ${where}`, params,
      );
      const pp = [...params, limit, offset];
      // Per-event detail reads the response TABLE: the event already passed the
      // exclusions, and the view would re-check them per row (see /sourcing).
      const rows = await query(
        `SELECT e.id AS event_id, e.event_type, e.state AS event_state, e.commodity,
                left(e.description, 60) AS description, ${EVENT_PR_SQL('e', series)} AS pr_no,
                (SELECT string_agg(DISTINCT r.supplier_name, ', ') FROM ops.coupa_supplier_response r
                  WHERE r.quote_request_id = e.id AND r.awarded) AS supplier_name,
                (SELECT string_agg(DISTINCT r.vendor_type, ', ') FROM ops.coupa_supplier_response r
                  WHERE r.quote_request_id = e.id AND r.awarded) AS vendor_type,
                (SELECT count(*) FROM ops.coupa_supplier_response r
                  WHERE r.quote_request_id = e.id AND r.state = 'submitted')::int AS bids_on_event,
                ${BIDDERS_SQL}::int AS bidders,
                EXISTS (SELECT 1 FROM ops.coupa_supplier_response r
                         WHERE r.quote_request_id = e.id AND r.awarded) AS awarded,
                e.submit_time AS submitted_at,
                (SELECT sum(r.total_amount) FROM ops.coupa_supplier_response r
                  WHERE r.quote_request_id = e.id AND r.awarded) AS total_amount,
                e.currency,
                round((EXTRACT(EPOCH FROM (e.end_time - e.submit_time)) / 86400.0)::numeric, 4) AS cycle_days
           FROM ops.v_coupa_sourcing_event e
          WHERE ${where}
          ORDER BY e.created_at DESC NULLS LAST, e.id DESC
          LIMIT $${pp.length - 1} OFFSET $${pp.length}`,
        pp,
      );
      res.json({ what, grain: 'event', label, total: tot?.n ?? 0, rows });
      return;
    }
    if (BID[what]) {
      const { where, label } = BID[what]!();
      const [tot] = await query<{ n: number; suppliers: number; events: number }>(
        `SELECT count(*)::int AS n, count(DISTINCT r.supplier_name)::int AS suppliers,
                count(DISTINCT r.quote_request_id)::int AS events
           FROM ops.v_coupa_supplier_response r
           JOIN ops.coupa_sourcing_event e ON e.id = r.quote_request_id
          WHERE ${where}`,
        params,
      );
      const pp = [...params, limit, offset];
      const rows = await query(
        `SELECT r.quote_request_id AS event_id, e.event_type, e.state AS event_state,
                e.commodity, left(e.description, 60) AS description, ${EVENT_PR_SQL('e', series)} AS pr_no,
                r.supplier_name, r.vendor_type, r.awarded, r.submitted_at, r.total_amount,
                COALESCE(NULLIF(r.currency,''), e.currency) AS currency,
                (SELECT count(*) FROM ops.coupa_supplier_response r2
                  WHERE r2.quote_request_id = r.quote_request_id AND r2.state = 'submitted')::int AS bids_on_event,
                lo.amount AS lowest_amount, lo.supplier AS lowest_supplier
           FROM ops.v_coupa_supplier_response r
           JOIN ops.coupa_sourcing_event e ON e.id = r.quote_request_id
           -- The cheapest bid on the same event in the same currency (27 Nov 2026).
           LEFT JOIN LATERAL (
             SELECT _l.total_amount AS amount, _l.supplier_name AS supplier
               FROM ops.coupa_supplier_response _l
              WHERE _l.quote_request_id = r.quote_request_id AND _l.state = 'submitted' AND _l.total_amount > 0
                AND COALESCE(NULLIF(_l.currency,''), '-') = COALESCE(NULLIF(r.currency,''), '-')
              ORDER BY _l.total_amount LIMIT 1) lo ON true
          WHERE ${where}
          ORDER BY r.submitted_at DESC NULLS LAST, r.quote_request_id DESC
          LIMIT $${pp.length - 1} OFFSET $${pp.length}`,
        pp,
      );
      res.json({
        what, grain: 'bid', label, total: tot?.n ?? 0,
        suppliers: tot?.suppliers ?? 0, events: tot?.events ?? 0, rows,
      });
      return;
    }
    throw new HttpProblem(400, 'bad-request', `unknown sourcing figure: ${what}`);
  }));

  /*
   * One sourcing event, side by side (19 Nov 2026): what was asked for, line by
   * line, and what each supplier quoted against each line - price, quantity,
   * lead time, the item offered, shipping term - with the award marked.
   *
   * Lines arrive with the sync since 046. An event whose responses were stored
   * before that has none; the first time someone opens it the responses are
   * fetched from Coupa once and stored, so later opens are local. When Coupa is
   * unreachable the comparison still shows the per-supplier totals it has.
   */
  r.get('/api/v1/coupa/sourcing/event/:id', role('analyst', async (req, res) => {
    const series = await prSeriesSql();
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpProblem(400, 'bad-request', 'event id must be a positive integer');
    const event = await queryOne<Record<string, unknown>>(
      `SELECT e.id, e.event_type, e.state, e.description, e.commodity,
              e.plant, e.purch_org, e.purch_group, ${EVENT_PR_SQL('e', series)} AS pr_no, e.currency,
              e.created_at, e.submit_time, e.start_time, e.end_time, e.supplier_count, e.line_count
         FROM ops.v_coupa_sourcing_event e WHERE e.id = $1`,
      [id],
    );
    if (!event) throw new HttpProblem(404, 'not-found', 'Sourcing event not found or excluded');

    let fetchNote: string | null = null;
    const missing = await queryOne<{ n: number }>(
      `SELECT count(*)::int AS n FROM ops.coupa_supplier_response
        WHERE quote_request_id = $1 AND lines_fetched_at IS NULL`,
      [id],
    );
    if ((missing?.n ?? 0) > 0) {
      if (coupaConfigured()) {
        try {
          const resp = await coupaGet(`/api/quote_requests/${id}/quote_responses`);
          await storeQuoteResponses(id, Array.isArray(resp) ? (resp as Record<string, unknown>[]) : []);
        } catch (e) {
          fetchNote = `Line detail could not be fetched from Coupa just now (${e instanceof Error ? e.message : String(e)}); `
            + 'showing the supplier totals stored at the last sync.';
        }
      } else {
        fetchNote = 'Coupa is not configured here, so line detail for this older event is not available.';
      }
    }

    const requestLines = await query<Record<string, unknown>>(
      `SELECT (l->>'id')::bigint AS id, ord::int AS line_no,
              l->>'description' AS description, l->>'extended-description' AS spec,
              NULLIF(l->>'quantity','')::numeric AS quantity,
              left(l->>'need-by-date', 10) AS need_by,
              l->>'manufacturer-name' AS manufacturer, l->>'manufacturer-part-number' AS part_number,
              NULLIF(l->>'price-amount','')::numeric AS base_price
         FROM ops.coupa_raw r, jsonb_array_elements(r.payload->'lines') WITH ORDINALITY AS t(l, ord)
        WHERE r.object = 'quote_requests' AND r.coupa_id = $1
        ORDER BY ord`,
      [id],
    );
    const suppliers = await query<Record<string, unknown>>(
      `SELECT r.id, r.supplier_name, r.supplier_email, r.vendor_type, r.state, r.awarded,
              r.submitted_at, r.total_amount, COALESCE(NULLIF(r.currency,''), $2) AS currency,
              r.line_count, r.comments, r.lines_fetched_at IS NOT NULL AS has_lines
         FROM ops.v_coupa_supplier_response r
        WHERE r.quote_request_id = $1
        ORDER BY r.awarded DESC NULLS LAST, r.total_amount ASC NULLS LAST, r.supplier_name`,
      [id, event['currency'] ?? null],
    );
    const quoteLines = await query<Record<string, unknown>>(
      `SELECT ql.response_id, ql.request_line_id, ql.price, ql.adjusted_price, ql.currency, ql.quantity,
              ql.awarded, ql.awarded_quantity, ql.lead_time_days, ql.supplier_item_name,
              ql.item_description, ql.part_number, ql.shipping_term, ql.attachment_count
         FROM ops.coupa_quote_response_line ql
        WHERE ql.quote_request_id = $1`,
      [id],
    );
    res.json({ event, requestLines, suppliers, quoteLines, fetchNote });
  }));

  // ── Coupa Invoices & Payment page (modelled on Coupa Analytics 3148) ─────

  /*
   * An invoice's purchase orders (21 Nov 2026): the SAP PO number(s) its lines
   * were posted against - through the Coupa order line, which carries the SAP
   * PO (006) - and Coupa's own PO number(s) beside them. Reads the line TABLES:
   * the invoice already passed the exclusions (v_coupa_invoice).
   */
  const INV_PO_SQL = (i: string): string => `
      (SELECT string_agg(DISTINCT _pl.sap_po_no, ', ' ORDER BY _pl.sap_po_no)
         FROM ops.coupa_invoice_line _il JOIN ops.coupa_po_line _pl ON _pl.order_line_id = _il.order_line_id
        WHERE _il.invoice_id = ${i}.id AND _pl.sap_po_no ~ '^[0-9]{10}$') AS sap_po_no,
      (SELECT string_agg(DISTINCT _il.po_number, ', ' ORDER BY _il.po_number)
         FROM ops.coupa_invoice_line _il WHERE _il.invoice_id = ${i}.id AND _il.po_number IS NOT NULL) AS coupa_po_no`;

  /*
   * Payment aging (23 Nov 2026). Coupa's terms are a letter and a number of
   * days (I30, D30, D60, I90...) and the invoice carries no due date, so the
   * due date is the invoice date plus the term's days - the only date on the
   * invoice to count from. Age is days since the invoice (to the payment once
   * paid); overdue is days past that due date, today for an open invoice.
   */
  /*
   * Amounts in the reader's currency (23 Nov 2026). Each invoice converts at
   * ITS month's rate from the shared FX store (core.fx_rate - SAP file + Data
   * Hub, the rates every other page uses); a payment at its payment month. An
   * amount with no rate for its month stays NULL and is counted as unrated,
   * never guessed. Both currencies are returned; the page shows one.
   */
  const FX_RATE = (ccy: string, d: string): string => `(SELECT _fx.usd_per_unit FROM core.fx_rate _fx
      WHERE _fx.dataset_version_id = (SELECT current_version_id FROM core.dataset_pointer WHERE id = 1)
        AND _fx.currency_code = ${ccy}
        AND _fx.period_year = EXTRACT(YEAR FROM ${d})::int AND _fx.period_month = EXTRACT(MONTH FROM ${d})::int)`;
  const TO_USD = (amt: string, ccy: string, d: string): string =>
    `(CASE WHEN ${ccy} = 'USD' THEN ${amt} ELSE ${amt} * ${FX_RATE(ccy, d)} END)`;
  const TO_IDR = (amt: string, ccy: string, d: string): string =>
    `(CASE WHEN ${ccy} = 'IDR' THEN ${amt} ELSE ${TO_USD(amt, ccy, d)} / NULLIF(${FX_RATE(`'IDR'`, d)}, 0) END)`;
  const INV_D = (i: string): string => `COALESCE(${i}.invoice_date, ${i}.created_at::date)`;
  const INV_USD = (i: string, col = 'gross_total'): string => TO_USD(`${i}.${col}`, `${i}.currency`, INV_D(i));
  const INV_IDR = (i: string, col = 'gross_total'): string => TO_IDR(`${i}.${col}`, `${i}.currency`, INV_D(i));
  const PAY_D = `COALESCE(p.payment_date::date, ${INV_D('i')})`;
  const PAY_USD = TO_USD('p.amount_paid', 'i.currency', PAY_D);
  const PAY_IDR = TO_IDR('p.amount_paid', 'i.currency', PAY_D);

  const TERM_DAYS = (i: string): string => `NULLIF(substring(${i}.payment_term from '([0-9]+)$'), '')::int`;
  const DUE_SQL = (i: string): string => `(${i}.invoice_date + ${TERM_DAYS(i)})`;
  const AGING_BUCKETS = ['Not yet due', '1-30', '31-60', '61-90', '91-180', '>180', 'No term'] as const;
  const BUCKET_SQL = (i: string): string => `CASE
      WHEN ${DUE_SQL(i)} IS NULL THEN 'No term'
      WHEN CURRENT_DATE <= ${DUE_SQL(i)} THEN 'Not yet due'
      WHEN CURRENT_DATE - ${DUE_SQL(i)} <= 30 THEN '1-30'
      WHEN CURRENT_DATE - ${DUE_SQL(i)} <= 60 THEN '31-60'
      WHEN CURRENT_DATE - ${DUE_SQL(i)} <= 90 THEN '61-90'
      WHEN CURRENT_DATE - ${DUE_SQL(i)} <= 180 THEN '91-180'
      ELSE '>180' END`;
  const AGING_COLS = (i: string): string => `
      ${DUE_SQL(i)} AS due_date,
      CASE WHEN ${i}.invoice_date IS NULL THEN NULL
           WHEN ${i}.paid AND ${i}.payment_date IS NOT NULL THEN ${i}.payment_date::date - ${i}.invoice_date
           WHEN NOT ${i}.paid THEN CURRENT_DATE - ${i}.invoice_date END AS age_days,
      CASE WHEN ${DUE_SQL(i)} IS NULL THEN NULL
           WHEN NOT ${i}.paid THEN GREATEST(CURRENT_DATE - ${DUE_SQL(i)}, 0) END AS overdue_days,
      CASE WHEN ${i}.paid AND ${i}.payment_date IS NOT NULL AND ${DUE_SQL(i)} IS NOT NULL
           THEN GREATEST(${i}.payment_date::date - ${DUE_SQL(i)}, 0) END AS paid_late_days,
      CASE WHEN NOT ${i}.paid AND ${i}.status NOT IN ('voided','draft') THEN ${BUCKET_SQL(i)} END AS aging_bucket`;

  /*
   * The rows behind an Invoicing & Payment figure (21 Nov 2026), invoices or
   * payments with their PO numbers. Each key is the figure's own predicate in
   * /api/v1/coupa/invoices below, so the popup's count is the figure's count;
   * only bound values (month, status, supplier) reach SQL.
   */
  r.get('/api/v1/coupa/invoices/rows', role('analyst', async (req, res) => {
    const q = req.query as Record<string, unknown>;
    const what = String(q['what'] ?? '');
    const limit = qint(q['limit'], 200, 1, 1000);
    const offset = qint(q['offset'], 0, 0, 1_000_000);
    const params: unknown[] = [];
    const bind = (v: unknown): string => { params.push(v); return `$${params.length}`; };
    const str = (k: string): string => {
      const v = String(q[k] ?? '').trim();
      if (v === '') throw new HttpProblem(400, 'bad-request', `${k} is required for ${what}`);
      return v;
    };
    const LIVE = `i.status NOT IN ('voided','draft')`;
    const INVOICE: Record<string, () => { where: string; label: string }> = {
      invoices: () => ({ where: 'TRUE', label: 'All invoices' }),
      paid: () => ({ where: 'i.paid', label: 'Paid invoices' }),
      open: () => ({ where: `NOT i.paid AND ${LIVE}`, label: 'Open (unpaid) invoices' }),
      // The amount cards cover every currency, converted (23 Nov 2026).
      open_idr: () => ({ where: `NOT i.paid AND ${LIVE}`, label: 'Open payables' }),
      gross_idr: () => ({ where: `${LIVE}`, label: 'Gross invoiced' }),
      days_to_pay: () => ({
        where: 'i.paid AND i.payment_date IS NOT NULL AND i.invoice_date IS NOT NULL',
        label: 'Paid invoices with a payment date',
      }),
      month_invoices: () => {
        const mk = str('month');
        return { where: `to_char(i.invoice_date,'YYYY-MM') = ${bind(mk)}`, label: `Invoices dated ${mk}` };
      },
      month_paid: () => {
        const mk = str('month');
        return { where: `i.paid AND to_char(i.invoice_date,'YYYY-MM') = ${bind(mk)}`, label: `Invoices dated ${mk}, paid` };
      },
      status: () => {
        const st = str('status');
        return { where: `i.status = ${bind(st)}`, label: `Invoices — status ${st}` };
      },
      supplier: () => {
        const sp = str('supplier');
        return { where: `i.supplier_name = ${bind(sp)}`, label: `Invoices — ${sp}` };
      },
      supplier_paid: () => {
        const sp = str('supplier');
        return { where: `i.paid AND i.supplier_name = ${bind(sp)}`, label: `Paid invoices — ${sp}` };
      },
      supplier_gross: () => {
        const sp = str('supplier');
        return {
          where: `i.supplier_name = ${bind(sp)} AND ${LIVE}`,
          label: `Invoiced — ${sp}`,
        };
      },
      // The aging panel: open invoices in one bucket of days past due.
      aging: () => {
        const b = str('bucket');
        if (!(AGING_BUCKETS as readonly string[]).includes(b)) throw new HttpProblem(400, 'bad-request', 'unknown aging bucket');
        return {
          where: `NOT i.paid AND ${LIVE} AND ${BUCKET_SQL('i')} = ${bind(b)}`,
          label: b === 'Not yet due' || b === 'No term' ? `Open invoices — ${b.toLowerCase()}` : `Open invoices — ${b} days overdue`,
        };
      },
    };
    const PAYMENT: Record<string, () => { where: string; label: string }> = {
      payments: () => ({ where: 'TRUE', label: 'Payments recorded' }),
      payments_idr: () => ({ where: 'TRUE', label: 'Paid amount' }),
      month_payments: () => {
        const mk = str('month');
        return {
          where: `p.payment_date IS NOT NULL AND to_char(p.payment_date,'YYYY-MM') = ${bind(mk)}`,
          label: `Payments in ${mk}`,
        };
      },
    };

    if (INVOICE[what]) {
      const { where, label } = INVOICE[what]!();
      const [tot] = await query<{ n: number; gross_usd: number | null; gross_idr: number | null; unrated: number }>(
        `SELECT count(*)::int AS n, sum(${INV_USD('i')}) AS gross_usd, sum(${INV_IDR('i')}) AS gross_idr,
                count(*) FILTER (WHERE i.gross_total IS NOT NULL AND ${INV_USD('i')} IS NULL)::int AS unrated
           FROM ops.v_coupa_invoice i WHERE ${where}`,
        params,
      );
      const pp = [...params, limit, offset];
      const rows = await query(
        `SELECT i.id, i.invoice_number, i.invoice_date, i.status, i.paid, i.payment_date,
                i.gross_total, i.tax_amount, i.currency, i.supplier_name, i.payment_term,
                ${INV_USD('i')} AS gross_usd, ${INV_IDR('i')} AS gross_idr,
                ${INV_PO_SQL('i')}, ${AGING_COLS('i')},
                CASE WHEN i.paid AND i.payment_date IS NOT NULL AND i.invoice_date IS NOT NULL
                     THEN (i.payment_date::date - i.invoice_date) END AS days_to_pay,
                (SELECT count(*) FROM ops.coupa_invoice_line l WHERE l.invoice_id = i.id)::int AS lines
           FROM ops.v_coupa_invoice i
          WHERE ${where}
          ORDER BY i.invoice_date DESC NULLS LAST, i.id DESC
          LIMIT $${pp.length - 1} OFFSET $${pp.length}`,
        pp,
      );
      res.json({
        what, grain: 'invoice', label, total: tot?.n ?? 0,
        grossUsd: tot?.gross_usd ?? null, grossIdr: tot?.gross_idr ?? null, unrated: tot?.unrated ?? 0, rows,
      });
      return;
    }
    if (PAYMENT[what]) {
      const { where, label } = PAYMENT[what]!();
      const [tot] = await query<{ n: number; paid_usd: number | null; paid_idr: number | null; unrated: number }>(
        `SELECT count(*)::int AS n, sum(${PAY_USD}) AS paid_usd, sum(${PAY_IDR}) AS paid_idr,
                count(*) FILTER (WHERE p.amount_paid IS NOT NULL AND ${PAY_USD} IS NULL)::int AS unrated
           FROM ops.coupa_payment p JOIN ops.v_coupa_invoice i ON i.id = p.invoice_id WHERE ${where}`,
        params,
      );
      const pp = [...params, limit, offset];
      const rows = await query(
        `SELECT p.id AS payment_id, p.payment_date, p.amount_paid, p.sap_payment_doc,
                ${PAY_USD} AS amount_usd, ${PAY_IDR} AS amount_idr,
                i.id, i.invoice_number, i.invoice_date, i.supplier_name, i.currency, i.status, i.payment_term,
                ${INV_PO_SQL('i')}, ${DUE_SQL('i')} AS due_date,
                (p.payment_date::date - i.invoice_date) AS days_to_pay,
                CASE WHEN ${DUE_SQL('i')} IS NOT NULL AND p.payment_date IS NOT NULL
                     THEN GREATEST(p.payment_date::date - ${DUE_SQL('i')}, 0) END AS paid_late_days
           FROM ops.coupa_payment p JOIN ops.v_coupa_invoice i ON i.id = p.invoice_id
          WHERE ${where}
          ORDER BY p.payment_date DESC NULLS LAST, p.id DESC
          LIMIT $${pp.length - 1} OFFSET $${pp.length}`,
        pp,
      );
      res.json({
        what, grain: 'payment', label, total: tot?.n ?? 0,
        paidUsd: tot?.paid_usd ?? null, paidIdr: tot?.paid_idr ?? null, unrated: tot?.unrated ?? 0, rows,
      });
      return;
    }
    throw new HttpProblem(400, 'bad-request', `unknown invoicing figure: ${what}`);
  }));

  /*
   * One invoice, line by line (21 Nov 2026): what each line billed, against
   * which SAP PO line and Coupa PO, and the payments recorded on it.
   */
  r.get('/api/v1/coupa/invoices/:id/lines', role('analyst', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpProblem(400, 'bad-request', 'invoice id must be a positive integer');
    const invoice = await queryOne<Record<string, unknown>>(
      `SELECT i.id, i.invoice_number, i.invoice_date, i.status, i.paid, i.payment_date,
              i.gross_total, i.tax_amount, i.currency, i.supplier_name, i.supplier_number, i.payment_term,
              ${INV_PO_SQL('i')}, ${AGING_COLS('i')}
         FROM ops.v_coupa_invoice i WHERE i.id = $1`,
      [id],
    );
    if (!invoice) throw new HttpProblem(404, 'not-found', 'Invoice not found or excluded');
    const lines = await query(
      `SELECT l.id, l.item_number, l.po_number AS coupa_po_no, pl.sap_po_no, pl.sap_po_item,
              pl.description, l.quantity, pl.uom, l.price, l.total, l.tax_amount, l.status
         FROM ops.coupa_invoice_line l
         LEFT JOIN ops.coupa_po_line pl ON pl.order_line_id = l.order_line_id
        WHERE l.invoice_id = $1
        ORDER BY l.id`,
      [id],
    );
    const payments = await query(
      `SELECT p.payment_date, p.amount_paid, p.sap_payment_doc, p.notes
         FROM ops.coupa_payment p WHERE p.invoice_id = $1 ORDER BY p.payment_date NULLS LAST`,
      [id],
    );
    res.json({ invoice, lines, payments });
  }));

  r.get('/api/v1/coupa/invoices', role('analyst', async (_req, res) => {
    // Cached until the Coupa data, the FX rates or the dataset version change,
    // and its queries run together (24 Nov 2026, performance pass): 5-6 s per
    // visit before - every query re-reads the invoice view and its exclusions,
    // and every amount looks up its month's rate.
    const ver = await currentVersion();
    const page = await memo(ver?.id ?? 0, ['coupa-invoices', await coupaFingerprint(true)], async () => {
      const kpisQ = query<Record<string, unknown>>(
        `SELECT count(*)::int AS invoices,
                count(*) FILTER (WHERE i.paid)::int AS paid_count,
                count(*) FILTER (WHERE NOT i.paid AND i.status NOT IN ('voided','draft'))::int AS open_count,
                sum(${INV_USD('i')}) FILTER (WHERE NOT i.paid AND i.status NOT IN ('voided','draft')) AS open_usd,
                sum(${INV_IDR('i')}) FILTER (WHERE NOT i.paid AND i.status NOT IN ('voided','draft')) AS open_idr,
                sum(${INV_USD('i')}) FILTER (WHERE i.status NOT IN ('voided','draft')) AS gross_usd,
                sum(${INV_IDR('i')}) FILTER (WHERE i.status NOT IN ('voided','draft')) AS gross_idr,
                sum(${INV_USD('i', 'tax_amount')}) FILTER (WHERE i.status NOT IN ('voided','draft')) AS tax_usd,
                sum(${INV_IDR('i', 'tax_amount')}) FILTER (WHERE i.status NOT IN ('voided','draft')) AS tax_idr,
                count(*) FILTER (WHERE i.status NOT IN ('voided','draft') AND i.gross_total IS NOT NULL
                                   AND ${INV_USD('i')} IS NULL)::int AS unrated,
                count(DISTINCT i.currency)::int AS currencies,
                avg((i.payment_date::date - i.invoice_date)::numeric)
                  FILTER (WHERE i.paid AND i.payment_date IS NOT NULL AND i.invoice_date IS NOT NULL) AS avg_days_to_pay
           FROM ops.v_coupa_invoice i`,
      );
      const payQ = query<Record<string, unknown>>(
        `SELECT count(*)::int AS payments,
                sum(${PAY_USD}) AS paid_usd, sum(${PAY_IDR}) AS paid_idr,
                count(*) FILTER (WHERE p.sap_payment_doc IS NOT NULL)::int AS with_sap_doc
           FROM ops.coupa_payment p
           JOIN ops.v_coupa_invoice i ON i.id = p.invoice_id`,
      );
      const invoicesByMonthQ = query(
        `SELECT to_char(i.invoice_date,'YYYY-MM') AS mk, count(*)::int AS invoices,
                count(*) FILTER (WHERE i.paid)::int AS paid,
                sum(${INV_USD('i')}) FILTER (WHERE i.status NOT IN ('voided','draft')) AS gross_usd,
                sum(${INV_IDR('i')}) FILTER (WHERE i.status NOT IN ('voided','draft')) AS gross_idr
           FROM ops.v_coupa_invoice i WHERE i.invoice_date IS NOT NULL
          GROUP BY 1 ORDER BY 1`,
      );
      const paymentsByMonthQ = query(
        `SELECT to_char(p.payment_date,'YYYY-MM') AS mk, count(*)::int AS payments,
                sum(${PAY_USD}) AS paid_usd, sum(${PAY_IDR}) AS paid_idr
           FROM ops.coupa_payment p
           JOIN ops.v_coupa_invoice i ON i.id = p.invoice_id
          WHERE p.payment_date IS NOT NULL
          GROUP BY 1 ORDER BY 1`,
      );
      const statusMixQ = query(
        `SELECT status, count(*)::int AS n FROM ops.v_coupa_invoice GROUP BY 1 ORDER BY 2 DESC`,
      );
      // Open payables by days past due (23 Nov 2026); each bucket opens its invoices.
      const agingRowsQ = query<{ bucket: string; invoices: number; gross_usd: number | null; gross_idr: number | null; unrated: number }>(
        `SELECT ${BUCKET_SQL('i')} AS bucket, count(*)::int AS invoices,
                sum(${INV_USD('i')}) AS gross_usd, sum(${INV_IDR('i')}) AS gross_idr,
                count(*) FILTER (WHERE i.gross_total IS NOT NULL AND ${INV_USD('i')} IS NULL)::int AS unrated
           FROM ops.v_coupa_invoice i
          WHERE NOT i.paid AND i.status NOT IN ('voided','draft')
          GROUP BY 1`,
      );
      const topSuppliersQ = query(
        `SELECT i.supplier_name, count(*)::int AS invoices,
                sum(${INV_USD('i')}) FILTER (WHERE i.status NOT IN ('voided','draft')) AS gross_usd,
                sum(${INV_IDR('i')}) FILTER (WHERE i.status NOT IN ('voided','draft')) AS gross_idr,
                count(*) FILTER (WHERE i.paid)::int AS paid,
                count(*) FILTER (WHERE i.status NOT IN ('voided','draft') AND i.gross_total IS NOT NULL
                                   AND ${INV_USD('i')} IS NULL)::int AS unrated
           FROM ops.v_coupa_invoice i
          WHERE i.supplier_name IS NOT NULL
          GROUP BY 1 ORDER BY 4 DESC NULLS LAST LIMIT 12`,
      );
      const recentInvoicesQ = query(
        `SELECT i.id, i.invoice_number, i.invoice_date, i.status, i.paid, i.payment_date,
                i.gross_total, i.tax_amount, i.currency, i.supplier_name, i.payment_term,
                ${INV_USD('i')} AS gross_usd, ${INV_IDR('i')} AS gross_idr,
                ${INV_PO_SQL('i')}, ${AGING_COLS('i')},
                (SELECT count(*) FROM ops.v_coupa_invoice_line l WHERE l.invoice_id = i.id)::int AS lines
           FROM ops.v_coupa_invoice i
          ORDER BY i.invoice_date DESC NULLS LAST, i.id DESC LIMIT 50`,
      );
      const recentPaymentsQ = query(
        `SELECT p.payment_date, p.amount_paid, p.sap_payment_doc, ${PAY_USD} AS amount_usd, ${PAY_IDR} AS amount_idr,
                i.id AS invoice_id, i.invoice_number, i.supplier_name, i.currency, ${INV_PO_SQL('i')}
           FROM ops.coupa_payment p
           JOIN ops.v_coupa_invoice i ON i.id = p.invoice_id
          ORDER BY p.payment_date DESC NULLS LAST LIMIT 50`,
      );
      const [[kpis], [pay], invoicesByMonth, paymentsByMonth, statusMix, agingRows, topSuppliers, recentInvoices, recentPayments] =
        await Promise.all([kpisQ, payQ, invoicesByMonthQ, paymentsByMonthQ, statusMixQ, agingRowsQ, topSuppliersQ, recentInvoicesQ, recentPaymentsQ]);
      const aging = AGING_BUCKETS
        .map((b) => agingRows.find((r2) => r2.bucket === b) ?? { bucket: b, invoices: 0, gross_usd: null, gross_idr: null, unrated: 0 })
        .filter((r2) => r2.invoices > 0);
      return { kpis, pay, invoicesByMonth, paymentsByMonth, statusMix, aging, topSuppliers, recentInvoices, recentPayments };
    });
    const wm = await query(
      `SELECT object, last_updated_at, last_run_at, last_status FROM ops.coupa_watermark
        WHERE object IN ('invoices') ORDER BY object`,
    );
    res.json({ configured: coupaConfigured(), ...page, watermarks: wm });
  }));

  /*
   * SAP down payments (25 Nov 2026, ops.v_sap_dp_line - see 051).
   *
   * The Invoicing & Payment page's SAP section: what is still advanced
   * (Clearing Date empty), what was settled (PO fully paid), and how old the
   * outstanding advances are. Amounts in both currencies: IDR is the document
   * amount (every row on the reference file is IDR; another currency converts
   * at its posting month's rate), USD is SAP's own second local currency when
   * the export carries it.
   *
   * Figures, per PO (a DP is consumed over several payments):
   *  - outstanding = each PO's NET open amount - its DP less the deductions
   *    ("POT DP") taken so far - for the POs where that is positive. Aged from
   *    the posting of the PO's first open DP, not row by row: a deduction posted
   *    in August belongs to the advance paid in February.
   *  - "deductions only" = POs whose open rows net to zero or less: their DP
   *    was posted before the range the file covers (the 23 Nov 2026 export
   *    starts 2 Jan 2026), so the file holds the deductions without the DP.
   *    Counted apart, never netted into the outstanding figure.
   *  - settled = the DP amounts (positive rows) whose clearing date is filled.
   *  - a PO is "fully paid" when it has DP rows and none is open.
   */
  const DP_IDR = (d: string): string =>
    `(CASE WHEN ${d}.currency = 'IDR' THEN ${d}.amount ELSE ${TO_IDR(`${d}.amount`, `${d}.currency`, `${d}.posting_date`)} END)`;
  const DP_USD = (d: string): string =>
    `(CASE WHEN ${d}.lc2_currency IN ('US$', 'USD') AND ${d}.amount_lc2 IS NOT NULL THEN ${d}.amount_lc2
           ELSE ${TO_USD(`${d}.amount`, `${d}.currency`, `${d}.posting_date`)} END)`;
  const DP_AGE = (d: string): string => `(CURRENT_DATE - ${d}.posting_date)`;
  const DP_BUCKETS = ['0-30', '31-90', '91-180', '>180'] as const;
  /** Per PO: net open amount (IDR) and when its first open DP was posted. */
  const DP_OPEN_PO = `(SELECT _o.po_no, sum(${DP_IDR('_o')}) AS net_idr, sum(${DP_USD('_o')}) AS net_usd,
          COALESCE(min(_o.posting_date) FILTER (WHERE _o.amount > 0), min(_o.posting_date)) AS since
     FROM ops.v_sap_dp_line _o WHERE _o.is_open GROUP BY _o.po_no)`;
  const DP_PO_AGE = '(CURRENT_DATE - op.since)';
  const DP_PO_BUCKET = `CASE WHEN ${DP_PO_AGE} <= 30 THEN '0-30' WHEN ${DP_PO_AGE} <= 90 THEN '31-90'
      WHEN ${DP_PO_AGE} <= 180 THEN '91-180' ELSE '>180' END`;
  /** The PO's statuses in the current SAP data (null: the PO is not in it). */
  const DP_PO_STATUS = (d: string): string => `(SELECT string_agg(DISTINCT _f.status, ', ' ORDER BY _f.status)
      FROM core.fact_po_line _f
     WHERE _f.dataset_version_id = (SELECT current_version_id FROM core.dataset_pointer WHERE id = 1)
       AND _f.po_no = ${d}.po_no)`;

  r.get('/api/v1/sap-dp', role('analyst', async (_req, res) => {
    const ver = await currentVersion();
    const page = await memo(ver?.id ?? 0, ['sap-dp'], async () => {
      const kpisQ = queryOne<Record<string, unknown>>(
        `WITH po AS (
           SELECT po_no, bool_or(is_open) AS any_open, bool_or(in_pct_po) AS in_pct
             FROM ops.v_sap_dp_line d GROUP BY po_no
         )
         SELECT (SELECT sum(op.net_idr) FROM ${DP_OPEN_PO} op WHERE op.net_idr > 0) AS open_idr,
                (SELECT sum(op.net_usd) FROM ${DP_OPEN_PO} op WHERE op.net_idr > 0) AS open_usd,
                (SELECT count(*) FROM ops.v_sap_dp_line d
                  WHERE d.is_open AND d.po_no IN (SELECT op.po_no FROM ${DP_OPEN_PO} op WHERE op.net_idr > 0))::int AS open_rows,
                (SELECT count(*) FROM ${DP_OPEN_PO} op WHERE op.net_idr > 0)::int AS open_pos,
                (SELECT count(*) FROM ${DP_OPEN_PO} op WHERE op.net_idr <= 0)::int AS deduction_only_pos,
                (SELECT sum(op.net_idr) FROM ${DP_OPEN_PO} op WHERE op.net_idr <= 0) AS deduction_only_idr,
                (SELECT sum(op.net_usd) FROM ${DP_OPEN_PO} op WHERE op.net_idr <= 0) AS deduction_only_usd,
                (SELECT sum(${DP_IDR('d')}) FROM ops.v_sap_dp_line d WHERE NOT d.is_open AND d.amount > 0) AS settled_idr,
                (SELECT sum(${DP_USD('d')}) FROM ops.v_sap_dp_line d WHERE NOT d.is_open AND d.amount > 0) AS settled_usd,
                (SELECT count(*) FROM ops.v_sap_dp_line d WHERE NOT d.is_open AND d.amount > 0)::int AS settled_rows,
                (SELECT count(*) FROM po WHERE NOT any_open)::int AS paid_pos,
                (SELECT count(*) FROM po)::int AS pos,
                (SELECT count(*) FROM po WHERE NOT in_pct)::int AS pos_not_in_pct,
                (SELECT count(*) FROM ops.v_sap_dp_line d WHERE ${DP_USD('d')} IS NULL)::int AS unrated`,
      );
      const agingQ = query<{ bucket: string; rows: number; pos: number; idr: number | null; usd: number | null }>(
        `SELECT ${DP_PO_BUCKET} AS bucket,
                sum((SELECT count(*) FROM ops.v_sap_dp_line d WHERE d.is_open AND d.po_no = op.po_no))::int AS rows,
                count(*)::int AS pos, sum(op.net_idr) AS idr, sum(op.net_usd) AS usd
           FROM ${DP_OPEN_PO} op WHERE op.net_idr > 0 GROUP BY 1`,
      );
      const byMonthQ = query(
        `SELECT to_char(d.posting_date, 'YYYY-MM') AS mk, count(*)::int AS rows,
                sum(${DP_IDR('d')}) AS dp_idr, sum(${DP_USD('d')}) AS dp_usd,
                count(*) FILTER (WHERE d.is_open)::int AS still_open
           FROM ops.v_sap_dp_line d WHERE d.amount > 0
          GROUP BY 1 ORDER BY 1`,
      );
      const topOpenQ = query(
        `SELECT op.po_no, d.company_code, d.vendor_name, op.net_idr AS open_idr, op.net_usd AS open_usd,
                d.rows, op.since AS first_posting, ${DP_PO_AGE} AS age_days, d.in_pct_po,
                (SELECT string_agg(DISTINCT _f.status, ', ' ORDER BY _f.status) FROM core.fact_po_line _f
                  WHERE _f.dataset_version_id = (SELECT current_version_id FROM core.dataset_pointer WHERE id = 1)
                    AND _f.po_no = op.po_no) AS po_status
           FROM ${DP_OPEN_PO} op
           JOIN LATERAL (SELECT min(x.company_code) AS company_code, min(x.vendor_name) AS vendor_name,
                                count(*)::int AS rows, bool_or(x.in_pct_po) AS in_pct_po
                           FROM ops.v_sap_dp_line x WHERE x.is_open AND x.po_no = op.po_no) d ON true
          WHERE op.net_idr > 0
          ORDER BY op.net_idr DESC LIMIT 30`,
      );
      // What the file carried that PCT leaves out, so the note can say it.
      const outQ = queryOne<Record<string, unknown>>(
        `SELECT count(*) FILTER (WHERE d.po_no IS NULL)::int AS no_po_rows,
                sum(d.amount) FILTER (WHERE d.po_no IS NULL) AS no_po_amount,
                count(*) FILTER (WHERE d.po_no IS NOT NULL
                                   AND NOT EXISTS (SELECT 1 FROM ops.v_sap_dp_line v WHERE v.id = d.id))::int AS excluded_rows,
                count(*)::int AS stored_rows, max(d.posting_date) AS latest_posting, max(d.loaded_at) AS loaded_at
           FROM ops.sap_dp_line d
          WHERE d.dataset_version_id = (SELECT current_version_id FROM core.dataset_pointer WHERE id = 1)`,
      );
      const [kpis, agingRows, byMonth, topOpen, out] = await Promise.all([kpisQ, agingQ, byMonthQ, topOpenQ, outQ]);
      const aging = DP_BUCKETS.map((b) => agingRows.find((x) => x.bucket === b) ?? { bucket: b, rows: 0, pos: 0, idr: null, usd: null });
      return { kpis, aging, byMonth, topOpen, out };
    });
    res.json({ loaded: Number((page.out as Record<string, unknown> | null)?.['stored_rows'] ?? 0) > 0, ...page });
  }));

  /*
   * The line items behind a down-payment figure (25 Nov 2026), 200 a page. Every
   * row carries its status, age, PO status in the SAP data, and both currencies.
   */
  r.get('/api/v1/sap-dp/rows', role('analyst', async (req, res) => {
    const q = req.query as Record<string, unknown>;
    const what = String(q['what'] ?? '');
    const limit = qint(q['limit'], 200, 1, 1000);
    const offset = qint(q['offset'], 0, 0, 1_000_000);
    const params: unknown[] = [];
    const bind = (v: unknown): string => { params.push(v); return `$${params.length}`; };
    const str = (k: string): string => {
      const v = String(q[k] ?? '').trim();
      if (v === '') throw new HttpProblem(400, 'bad-request', `${k} is required for ${what}`);
      return v;
    };
    const FIG: Record<string, () => { where: string; label: string }> = {
      all: () => ({ where: 'TRUE', label: 'All down-payment line items' }),
      open: () => ({
        where: `d.is_open AND d.po_no IN (SELECT op.po_no FROM ${DP_OPEN_PO} op WHERE op.net_idr > 0)`,
        label: 'Down payments outstanding',
      }),
      open_pos: () => ({
        where: `d.is_open AND d.po_no IN (SELECT op.po_no FROM ${DP_OPEN_PO} op WHERE op.net_idr > 0)`,
        label: 'Down payments outstanding',
      }),
      deduction_only: () => ({
        where: `d.is_open AND d.po_no IN (SELECT op.po_no FROM ${DP_OPEN_PO} op WHERE op.net_idr <= 0)`,
        label: 'Open deductions whose DP was posted before the file',
      }),
      settled: () => ({ where: 'NOT d.is_open AND d.amount > 0', label: 'Down payments settled (PO fully paid)' }),
      paid_pos: () => ({
        where: 'NOT EXISTS (SELECT 1 FROM ops.v_sap_dp_line o WHERE o.po_no = d.po_no AND o.is_open)',
        label: 'POs fully paid (every DP settled)',
      }),
      not_in_pct: () => ({ where: 'NOT d.in_pct_po', label: 'Down payments on POs not in the SAP PO data' }),
      aging: () => {
        const b = str('bucket');
        if (!(DP_BUCKETS as readonly string[]).includes(b)) throw new HttpProblem(400, 'bad-request', 'unknown aging bucket');
        return {
          where: `d.is_open AND d.po_no IN (SELECT op.po_no FROM ${DP_OPEN_PO} op
                                             WHERE op.net_idr > 0 AND ${DP_PO_BUCKET} = ${bind(b)})`,
          label: `Outstanding for ${b} days`,
        };
      },
      month: () => {
        const mk = str('month');
        if (!/^[0-9]{4}-[0-9]{2}$/.test(mk)) throw new HttpProblem(400, 'bad-request', 'month must be YYYY-MM');
        return { where: `d.amount > 0 AND to_char(d.posting_date, 'YYYY-MM') = ${bind(mk)}`, label: `Down payments posted ${mk}` };
      },
      po: () => {
        const po = str('po');
        return { where: `d.po_no = ${bind(po)}`, label: `Down payments on PO ${po}` };
      },
    };
    const fig = FIG[what];
    if (!fig) throw new HttpProblem(400, 'bad-request', `unknown down-payment figure: ${what}`);
    const { where, label } = fig();
    const tot = await queryOne<{ n: number; pos: number; idr: number | null; usd: number | null; unrated: number }>(
      `SELECT count(*)::int AS n, count(DISTINCT d.po_no)::int AS pos, sum(${DP_IDR('d')}) AS idr, sum(${DP_USD('d')}) AS usd,
              count(*) FILTER (WHERE ${DP_USD('d')} IS NULL)::int AS unrated
         FROM ops.v_sap_dp_line d WHERE ${where}`,
      params,
    );
    const pp = [...params, limit, offset];
    const rows = await query(
      `SELECT d.id, d.company_code, d.po_no, d.purchasing_doc, d.in_pct_po, d.vendor_code, d.vendor_name,
              d.doc_no, d.doc_type, d.posting_date, d.clearing_date, d.is_open,
              d.amount, d.currency, ${DP_IDR('d')} AS amount_idr, ${DP_USD('d')} AS amount_usd,
              CASE WHEN d.is_open THEN ${DP_AGE('d')} END AS age_days,
              d.gl_account, d.item_text, ${DP_PO_STATUS('d')} AS po_status
         FROM ops.v_sap_dp_line d
        WHERE ${where}
        ORDER BY d.posting_date DESC, d.po_no, d.id
        LIMIT $${pp.length - 1} OFFSET $${pp.length}`,
      pp,
    );
    res.json({
      what, label, total: tot?.n ?? 0, pos: tot?.pos ?? 0,
      idr: tot?.idr ?? null, usd: tot?.usd ?? null, unrated: tot?.unrated ?? 0, rows,
    });
  }));

  r.get('/api/v1/coupa/summary', role('analyst', async (_req, res) => {
    const [sourcing] = await query<Record<string, unknown>>(
      `SELECT count(*)::int AS events,
              count(*) FILTER (WHERE state NOT IN ('complete','canceled','template'))::int AS open_events,
              count(*) FILTER (WHERE state = 'complete')::int AS completed,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (end_time - submit_time))/86400.0)
                FILTER (WHERE submit_time IS NOT NULL AND end_time IS NOT NULL) AS median_cycle_days
         FROM ops.v_coupa_sourcing_event WHERE state <> 'template'`,
    );
    const [responses] = await query<Record<string, unknown>>(
      `SELECT count(*)::int AS responses,
              count(DISTINCT quote_request_id)::int AS events_with_bids,
              round(count(*)::numeric / NULLIF(count(DISTINCT quote_request_id), 0), 1) AS avg_bids_per_event
         FROM ops.v_coupa_supplier_response WHERE state = 'submitted'`,
    );
    const [invoice] = await query<Record<string, unknown>>(
      `SELECT count(*)::int AS invoices,
              count(*) FILTER (WHERE paid)::int AS paid_count,
              count(*) FILTER (WHERE NOT paid AND status NOT IN ('voided','draft'))::int AS open_count,
              sum(gross_total) FILTER (WHERE NOT paid AND status NOT IN ('voided','draft') AND currency = 'IDR') AS open_idr,
              count(DISTINCT currency)::int AS currencies
         FROM ops.v_coupa_invoice`,
    );
    const [linkage] = await query<Record<string, unknown>>(
      `SELECT count(*)::int AS coupa_po_lines,
              count(*) FILTER (WHERE sap_po_no IS NOT NULL)::int AS with_sap_po,
              count(*) FILTER (WHERE need_by_date IS NOT NULL)::int AS with_need_by
         FROM ops.v_coupa_po_line`,
    );
    const recentEvents = await query(
      `SELECT id, event_type, state, description, submit_time, end_time, plant, purch_org, sap_pr_no,
              supplier_count, line_count
         FROM ops.v_coupa_sourcing_event WHERE state <> 'template'
        ORDER BY updated_at DESC NULLS LAST LIMIT 25`,
    );
    const recentInvoices = await query(
      `SELECT i.id, i.invoice_number, i.invoice_date, i.status, i.paid, i.payment_date,
              i.gross_total, i.currency, i.supplier_name, i.payment_term,
              (SELECT count(*) FROM ops.v_coupa_invoice_line l WHERE l.invoice_id = i.id)::int AS lines
         FROM ops.v_coupa_invoice i
        ORDER BY i.updated_at DESC NULLS LAST LIMIT 25`,
    );
    const wm = await query(
      `SELECT object, last_updated_at, last_run_at, last_status FROM ops.coupa_watermark ORDER BY object`,
    );
    res.json({
      configured: coupaConfigured(),
      sourcing, responses, invoice, linkage, recentEvents, recentInvoices, watermarks: wm,
    });
  }));

  // ── G5.1: static HTML snapshot (v1's Save & Share) ───────────────────────
  //
  // Server-rendered from the published mart under the CALLER's data scope, so
  // a forwarded file can never show more than its creator was allowed to see.
  // Static by design: no drills, no tokens, a visible "snapshot" stamp.

  r.get('/api/v1/snapshot', role('analyst', async (_req, res, ctx) => {
    const v = await version();
    const esc = (x: unknown) =>
      String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const kpis = await query<Record<string, unknown>>(
      `SELECT kpi_id, status, value_num AS value, numerator, denominator, sample_size, unit, status_reason
         FROM mart.kpi_value WHERE dataset_version_id = $1 AND company_code = '*' ORDER BY kpi_id`,
      [v.id],
    );
    const charts = await query<Record<string, unknown>>(
      `SELECT chart_id, bucket_label, value_num, row_count
         FROM mart.chart_series WHERE dataset_version_id = $1 AND company_code = '*'
        ORDER BY chart_id, bucket_ordinal`,
      [v.id],
    );

    const byChart = new Map<string, Record<string, unknown>[]>();
    for (const c of charts) {
      const id = String(c['chart_id']);
      if (!byChart.has(id)) byChart.set(id, []);
      byChart.get(id)!.push(c);
    }

    const fmt = (val: unknown, unit: unknown): string => {
      if (val === null || val === undefined) return '&mdash;';
      const n2 = Number(val);
      if (unit === 'percent') return `${n2.toFixed(1)}%`;
      if (unit === 'usd') return `$${Math.round(n2).toLocaleString('en-US')}`;
      if (unit === 'idr') return `${(n2 / 1e9).toFixed(2)} B IDR`;
      if (unit === 'days') return `${n2.toFixed(0)} d`;
      if (unit === 'ratio') return n2.toFixed(2);
      return Math.round(n2).toLocaleString('en-US');
    };

    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Procurement Control Tower — snapshot v${v.id}</title>
<style>
 body{font:14px/1.5 "Segoe UI",Arial,sans-serif;color:#1c2126;background:#fafaf8;margin:2rem auto;max-width:1100px;padding:0 1rem}
 h1{font-size:1.3rem}h2{font-size:1rem;margin-top:1.6rem;border-top:1px solid #ddd;padding-top:.8rem}
 .stamp{background:#f7efdd;border:1px solid #e2d9c2;border-radius:6px;padding:.5rem .8rem;font-size:.85rem;margin:.8rem 0}
 .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:.6rem}
 .kpi{background:#fff;border:1px solid #e2e2dc;border-radius:8px;padding:.5rem .7rem}
 .kpi .v{font-size:1.2rem;font-weight:650}.kpi .l{font-size:.78rem;color:#5d6570}
 table{border-collapse:collapse;font-size:.8rem;width:100%;background:#fff}
 td,th{border:1px solid #e2e2dc;padding:.25rem .5rem;text-align:left}
 td.n{text-align:right;font-variant-numeric:tabular-nums}
</style></head><body>
<h1>Procurement Control Tower &mdash; static snapshot</h1>
<div class="stamp"><strong>Snapshot</strong> of dataset v${v.id} (as of ${esc(v.asOfDate)}), generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC
 for ${esc(ctx.principal.email)} under their data scope. Figures are frozen; nothing here drills or refreshes.
 Disabled figures render as &mdash; with their reason, never as 0.</div>
<h2>KPIs (${kpis.length})</h2>
<div class="grid">
${kpis.map((k) => `<div class="kpi"><div class="v">${k['status'] === 'ok' ? fmt(k['value'], k['unit']) : '&mdash;'}</div>
<div class="l">${esc(k['kpi_id'])}${k['status'] !== 'ok' ? ` &middot; ${esc(k['status_reason'] ?? k['status'])}` : ''}</div></div>`).join('\n')}
</div>
${[...byChart.entries()].map(([id, rows]) => `<h2>${esc(id)}</h2>
<table><tr><th>Bucket</th><th>Value</th><th>Rows</th></tr>
${rows.map((r2) => `<tr><td>${esc(r2['bucket_label'])}</td><td class="n">${r2['value_num'] === null ? '&mdash;' : Number(r2['value_num']).toLocaleString('en-US')}</td><td class="n">${Number(r2['row_count']).toLocaleString('en-US')}</td></tr>`).join('\n')}
</table>`).join('\n')}
</body></html>`;

    await recordAudit({
      action: 'snapshot.export', actorUserId: ctx.principal.userId,
      actorEmail: ctx.principal.email, outcome: 'success',
      detail: { datasetVersionId: v.id }, ip: _req.ip,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="pct-snapshot-v${v.id}.html"`);
    res.send(html);
  }));

  // ── W7: custom KPIs and charts ───────────────────────────────────────────

  r.get('/api/v1/custom/vocabulary', role('analyst', async (_req, res) => {
    res.json(customVocabulary());
  }));

  // Preview computes without saving; the same endpoint powers saved cards.
  r.post('/api/v1/custom/kpi', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    let spec: CustomKpiSpec;
    try {
      spec = validateSpec(req.body, false) as CustomKpiSpec;
    } catch (e) {
      throw new HttpProblem(400, 'invalid-body', e instanceof Error ? e.message : 'invalid spec');
    }
    const out = await computeCustomKpi(spec, v.id, ctx.scope);
    res.json({
      datasetVersionId: v.id,
      asOfDate: v.asOfDate,
      title: spec.title,
      value: out.value,
      sampleSize: out.sampleSize,
      // User-defined: outside packages/rules, no golden-number guarantee.
      // The UI is required to show this.
      userDefined: true,
      drillToken: issueDrillToken(
        { ...(out.predicate as unknown as DrillPredicate), label: `Custom KPI: ${spec.title}` },
        v.id, ctx.scope, sessionFingerprint(ctx.sid),
      ),
    });
  }));

  r.post('/api/v1/custom/chart', role('analyst', async (req, res, ctx) => {
    requireScope(ctx);
    const v = await version();
    let spec: CustomChartSpec;
    try {
      spec = validateSpec(req.body, true) as CustomChartSpec;
    } catch (e) {
      throw new HttpProblem(400, 'invalid-body', e instanceof Error ? e.message : 'invalid spec');
    }
    const out = await computeCustomChart(spec, v.id, ctx.scope);
    const fp = sessionFingerprint(ctx.sid);
    res.json({
      datasetVersionId: v.id,
      asOfDate: v.asOfDate,
      title: spec.title,
      userDefined: true,
      points: out.points.map((pt) => ({
        bucket: pt.bucket,
        value: pt.value,
        rowCount: pt.rowCount,
        drillToken: issueDrillToken(
          { ...(pt.predicate as unknown as DrillPredicate), label: `${spec.title} — ${pt.bucket}` },
          v.id, ctx.scope, fp,
        ),
      })),
    });
  }));

  // Saved specs live in user preferences, per user, like the table layout.
  r.get('/api/v1/custom/saved', role('analyst', async (_req, res, ctx) => {
    const row = await queryOne<{ pref_value: unknown }>(
      `SELECT pref_value FROM app.user_preference WHERE user_id = $1 AND pref_key = 'custom_specs'`,
      [ctx.principal.userId],
    );
    res.json({ specs: row?.pref_value ?? { kpis: [], charts: [] } });
  }));

  r.put('/api/v1/custom/saved', role('analyst', async (req, res, ctx) => {
    const b = (req.body ?? {}) as { kpis?: unknown[]; charts?: unknown[] };
    // Every saved spec is re-validated: a stale or hand-edited spec must fail
    // loudly here, not at render time.
    const kpis = (b.kpis ?? []).slice(0, 20).map((x) => validateSpec(x, false));
    const charts = (b.charts ?? []).slice(0, 20).map((x) => validateSpec(x, true));
    await query(
      `INSERT INTO app.user_preference (user_id, pref_key, pref_value)
       VALUES ($1, 'custom_specs', $2::jsonb)
       ON CONFLICT (user_id, pref_key)
         DO UPDATE SET pref_value = EXCLUDED.pref_value, updated_at = now()`,
      [ctx.principal.userId, JSON.stringify({ kpis, charts })],
    );
    res.json({ saved: { kpis: kpis.length, charts: charts.length } });
  }));
}
