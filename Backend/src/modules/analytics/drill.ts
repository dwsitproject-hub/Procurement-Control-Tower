/**
 * Drill tokens — TECH 01 §6.4, PRD §13.8.
 *
 * The mechanism that makes "drill count equals aggregate count" true by
 * construction: the aggregate stores the predicate it was computed from, and the
 * drill re-executes that same predicate against the same immutable version.
 *
 * Tokens are ENCRYPTED, not merely signed: the predicate reveals filter internals
 * and the issuing scope, neither of which belongs in a client-visible string.
 * They are session-bound and scope-intersected on open, so a token cannot be
 * replayed by another session, cannot widen access, and cannot outlive a scope
 * revocation.
 */

import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { plantLabelSql } from './plant_label.js';
import { detailCatalog, detailLateral, detailMatch, type DetailCatalogColumn } from './detail.js';
import { loadEnv } from '../../config/env.js';
import { query, queryOne } from '../../db/client.js';
import {
  intersectScopes, mintScopedQuery, scopeSql, type ScopeEntry,
} from '../authz/scope.js';
import {
  ageBandPredicateSql, prSpendCategoryMatchSql, spendCategoryWithPlantSql,
} from '@pct/rules';
import { compileCustomFilter } from './custom.js';
import { datePredicate, dimPredicate, managedBySql } from './globalfilter.js';
import { parseVendorType, vendorTypePredicate } from './vendortype.js';
import { parseSegment, segmentSql } from './segment.js';

const env = loadEnv();

// Derived from SESSION_SECRET, so rotating that also invalidates every token.
const KEY = createHash('sha256').update(`drill:${env.SESSION_SECRET}`).digest();

const TOKEN_TTL_SECONDS = 900; // 15 minutes

export type Grain = 'pr_item' | 'po_line' | 'gr_posting' | 'pr_release' | 'po_release';

/**
 * How the drill presents its rows. Absent = one row per record of the grain.
 *
 * 'by_purch_group' (20 Nov 2026, Executive Summary "purchasing desks"): the
 * SAME population, one row per purchasing group with its name, PO count and
 * PO amount. The desk figures count desks, so a list of thousands of PO lines
 * answered a question nobody asked; a list of desks is the figure itself.
 */
export type DrillView = 'by_purch_group';

export interface DrillPredicate {
  grain: Grain;
  filters: Record<string, unknown>;
  label?: string;
  view?: DrillView;
  /**
   * With view 'by_purch_group': keep only the desks that, ranked by IDR value,
   * reach this share of the total (0.8 = "desks holding 80% of value"). The
   * same rule as desks_for_80pct_value: every desk whose PRECEDING cumulative
   * share is below the cut, i.e. the desks before 80% plus the one crossing it.
   */
  topShare?: number;
  /**
   * Keep only the rows AT the maximum of a measure (21 Nov 2026): Max PR
   * Approval and Oldest Unreleased show one number, and their drills listed
   * every row the max was taken over. The max is computed inside the drill's
   * own WHERE (same filters, same scope), so it is the card's max under any
   * filter bar - see AT_MAX.
   */
  atMax?: AtMaxMeasure;
  /**
   * Extra columns for the figure's subject (21 Nov 2026). 'delivery': the
   * Delivery page's drills show the vendor type and the lead times the figures
   * are made of - GR against the planned date, PO release to GR, PR to GR - so
   * a "9.3 d" card opens rows that show their days, not a generic order list.
   */
  columns?: 'delivery' | 'pr_approval' | 'approval_queue';
}

/** Measures a drill can be narrowed to the maximum of, with their grain. */
export type AtMaxMeasure = 'pr_approval_days' | 'pr_unreleased_age';
const AT_MAX: Record<AtMaxMeasure, { grain: Grain; expr: (a: string) => string; label: string }> = {
  // max_pr_approval: max(release_final_date - requisition_date)
  pr_approval_days: {
    grain: 'pr_item', label: 'PR approval (days)',
    expr: (a) => `(${a}.release_final_date - ${a}.requisition_date)`,
  },
  // oldest_unreleased: max(aging_days) over unreleased items
  pr_unreleased_age: { grain: 'pr_item', label: 'Unreleased age (days)', expr: (a) => `${a}.aging_days` },
};

interface TokenPayload extends DrillPredicate {
  v: number; // dataset version — the drill reads the SAME version as the aggregate
  scope: ScopeEntry[];
  sid: string;
  exp: number;
}

export function issueDrillToken(
  predicate: DrillPredicate,
  datasetVersionId: number,
  scope: readonly ScopeEntry[],
  sessionFingerprint: string,
): string {
  const payload: TokenPayload = {
    ...predicate,
    v: datasetVersionId,
    scope: [...scope],
    sid: sessionFingerprint,
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
  };
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString('base64url');
}

export class DrillTokenError extends Error {
  constructor(public readonly code: 'expired' | 'invalid' | 'foreign', message: string) {
    super(message);
  }
}

export function openDrillToken(
  token: string,
  sessionFingerprint: string,
  currentScope: readonly ScopeEntry[],
): TokenPayload {
  let payload: TokenPayload;
  try {
    const buf = Buffer.from(token, 'base64url');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', KEY, iv);
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    payload = JSON.parse(pt) as TokenPayload;
  } catch {
    throw new DrillTokenError('invalid', 'invalid drill token');
  }

  if (payload.exp < Math.floor(Date.now() / 1000)) {
    throw new DrillTokenError('expired', 'drill token expired');
  }
  if (payload.sid !== sessionFingerprint) {
    throw new DrillTokenError('foreign', 'drill token does not belong to this session');
  }

  // Defence in depth: intersect, never union.
  return { ...payload, scope: intersectScopes(payload.scope, currentScope) };
}

// ─────────────────────────────────────────────────────── predicate compiler

const TABLES: Record<Grain, { table: string; alias: string; order: string; id: string }> = {
  pr_item: { table: 'core.fact_pr_item', alias: 'f', order: 'f.pr_no, f.pr_item', id: "f.pr_no || '|' || f.pr_item" },
  po_line: { table: 'core.fact_po_line', alias: 'f', order: 'f.po_no, f.po_item', id: "f.po_no || '|' || f.po_item" },
  // The year is part of a receipt's identity (034): SAP restarts material
  // document numbers every fiscal year, so document + item alone names two
  // different receipts once an extract spans years.
  gr_posting: { table: 'core.fact_gr_posting', alias: 'f', order: 'f.material_doc_year, f.material_doc, f.material_doc_item', id: "f.material_doc_year || '|' || f.material_doc || '|' || f.material_doc_item" },
  pr_release: { table: 'core.fact_pr_release', alias: 'f', order: 'f.pr_no, f.pr_item, f.rel_seq', id: "f.pr_no || '|' || f.pr_item || '|' || f.rel_seq" },
  po_release: { table: 'core.fact_po_release', alias: 'f', order: 'f.po_no, f.rel_seq', id: "f.po_no || '|' || f.rel_seq" },
};

/**
 * Whitelisted filter compilers. An unknown key throws — fail closed. A predicate
 * never becomes a SQL string fragment; every value is a bound parameter.
 */
type Compiler = (v: unknown, alias: string, params: unknown[], grain: Grain) => string;

const asInt = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isInteger(n)) throw new Error(`expected an integer, got ${String(v)}`);
  return n;
};

const p = (params: unknown[], v: unknown): string => {
  params.push(v);
  return `$${params.length}`;
};

/**
 * The primary date column differs per grain. Hardcoding `document_date` here
 * produced a missing-column error the moment a PR-grain chart drilled by month,
 * so the mapping is explicit and a grain without a primary date fails loudly.
 */
const PRIMARY_DATE: Record<Grain, string | null> = {
  pr_item: 'requisition_date',
  po_line: 'document_date',
  gr_posting: 'posting_date',
  pr_release: 'approve_date',
  po_release: 'po_date',
};

function monthExpr(alias: string, grain: Grain): string {
  const col = PRIMARY_DATE[grain];
  if (col === null) throw new Error(`grain ${grain} has no primary date column to bucket by month`);
  return `to_char(${alias}.${col}, 'YYYY-MM')`;
}

/**
 * Apply a PO-line predicate at whatever grain the drill is running on.
 *
 * The PO-line grain applies it directly; the PR grain reaches its linked PO
 * lines. This is the drill-side twin of buildFilterClause's `poScoped`, and the
 * two must stay identical: the chart aggregates with one and the drill filters
 * with the other, and the sweep asserts they agree.
 */
function poLineScoped(grain: Grain | undefined, a: string, predicate: string): string {
  if (grain === 'pr_item') {
    return `EXISTS (SELECT 1 FROM core.fact_po_line _xs
                     WHERE _xs.dataset_version_id = ${a}.dataset_version_id
                       AND _xs.pr_no = ${a}.pr_no AND _xs.pr_item = ${a}.pr_item
                       AND _xs.${predicate})`;
  }
  // A goods receipt reaches its PO line (21 Nov 2026: Vendor Type on the
  // Delivery page's GR figures - reversal rate, movement mix).
  if (grain === 'gr_posting') {
    return `EXISTS (SELECT 1 FROM core.fact_po_line _xs
                     WHERE _xs.dataset_version_id = ${a}.dataset_version_id
                       AND _xs.po_no = ${a}.po_no AND _xs.po_item = ${a}.po_item
                       AND _xs.${predicate})`;
  }
  return `${a}.${predicate}`;
}

/**
 * The month a requisition CONVERTED in: its earliest linked PO line, but never
 * earlier than the month it was raised.
 *
 * Earliest, not any: a requisition split across three orders converted once, on
 * the first of them, and counting it three times would make the outflow larger
 * than the population it drains.
 *
 * Never earlier than the raise month because of RETRO POs - 57 of this
 * dataset's 10,228 converted requisitions carry an order dated before the
 * requisition itself. Taken literally they leave the pipeline in a month they
 * had not yet entered, and the flow stops balancing: measured before this
 * floor, six months were out by between 1 and 28 requisitions. Flooring says
 * the requisition was born already converted, which is what a retro PO IS.
 *
 * The CASE is not decoration. GREATEST ignores NULLs in Postgres, so
 * GREATEST(NULL, raised) returns the raise month - and every requisition that
 * never converted would have counted as converted on the day it arrived.
 */
const PR_CONVERTED_MONTH = (a: string): string =>
  `(SELECT CASE WHEN min(_pf.document_date) IS NULL THEN NULL
                ELSE GREATEST(to_char(min(_pf.document_date), 'YYYY-MM'),
                              to_char(${a}.requisition_date, 'YYYY-MM')) END
      FROM core.fact_po_line _pf
     WHERE _pf.dataset_version_id = ${a}.dataset_version_id
       AND _pf.pr_no = ${a}.pr_no AND _pf.pr_item = ${a}.pr_item)`;

const FILTERS: Record<string, Compiler> = {
  /**
   * One phase of the requisition flow chart, for one month.
   *
   * The four phases are written here ONCE and the chart's aggregate calls the
   * same expressions, so a bar and the rows it opens cannot disagree about what
   * "still outstanding in March" means.
   *
   *   new        raised in the month, whatever became of it afterwards
   *   cancelled  raised in the month and since deleted
   *   to_po      converted in the month, and not cancelled
   *   carried_in raised BEFORE the month, not cancelled, and not yet converted
   *              when the month opened
   *
   * Those four make the month balance exactly:
   *
   *   carried_in(M+1) = carried_in(M) + new(M) - to_po(M) - cancelled(M)
   *
   * which is why `new` deliberately includes rows that were later cancelled -
   * excluding them would subtract the same requisition twice.
   *
   * carried_in is a STOCK, not a flow: one requisition appears in every month
   * it spent waiting. Its bars therefore do not sum to anything meaningful
   * across months, and the chart says so.
   */
  prFlow: (v, a, ps) => {
    const o = v as { phase?: string; month?: string; band?: string };
    const month = String(o.month ?? '');
    if (!/^[0-9]{4}-[0-9]{2}$/.test(month)) {
      throw new Error(`prFlow needs a YYYY-MM month, got: ${month}`);
    }
    const m = p(ps, month);
    const raised = `to_char(${a}.requisition_date, 'YYYY-MM')`;
    // '9999-99' for "never converted": the comparison is on 'YYYY-MM' text, so
    // a sentinel that sorts after every real month keeps unconverted rows in
    // the outstanding stock without a second IS NULL branch.
    const conv = `COALESCE(${PR_CONVERTED_MONTH(a)}, '9999-99')`;
    switch (o.phase) {
      case 'new':
        return `${raised} = ${m}`;
      case 'cancelled':
        return `${a}.is_deleted AND ${raised} = ${m}`;
      case 'to_po':
        return `NOT ${a}.is_deleted AND ${PR_CONVERTED_MONTH(a)} = ${m}`;
      case 'carried_in': {
        const stock = `NOT ${a}.is_deleted AND ${raised} < ${m} AND ${conv} >= ${m}`;
        // One age band of the stock: age on the 1st of the month (the
        // waterfall's segments, mart_parity CARRIED_IN_BAND_SERIES).
        if (o.band === undefined) return stock;
        return `${stock} AND ${ageBandPredicateSql(`(to_date(${m}, 'YYYY-MM') - ${a}.requisition_date)`, String(o.band))}`;
      }
      default:
        throw new Error(`unknown prFlow phase: ${String(o.phase)}`);
    }
  },
  // Filters the mart aggregates apply. Every predicate must carry the SAME
  // filters as the query that produced its number — the omission of these two is
  // what made 29 chart points drill to a higher count than they displayed.
  notSto: (_v, a) => `NOT ${a}.is_sto`,
  notDeleted: (_v, a) => `NOT ${a}.is_deleted`,
  deletedOnly: (_v, a) => `${a}.is_deleted`,
  hasOpenCommitment: (_v, a) => `COALESCE(${a}.still_deliver_val, 0) > 0`,
  grirOpen: (_v, a) =>
    `COALESCE(${a}.still_deliver_qty, 0) = 0 AND COALESCE(${a}.still_invoice_val, 0) > 0`,
  urgencyLte: (v, a, ps) => `${a}.urgency <= ${p(ps, asInt(v))}`,
  priorityLabel: (v, a, ps) =>
    v === null ? `${a}.priority_label IS NULL` : `${a}.priority_label = ${p(ps, String(v))}`,
  matCat: (v, a, ps) =>
    v === null ? `${a}.material_category IS NULL` : `${a}.material_category = ${p(ps, String(v))}`,
  prNoPo: (_v, a) => `${a}.po_line_count = 0`,
  hasPo: (_v, a) => `${a}.po_line_count > 0`,
  /**
   * "This PO line has a requisition **in this version's facts**" — an EXISTS,
   * not `pr_no IS NOT NULL`.
   *
   * Every chart using this filter reaches the PR item by an inner join (E2E
   * needs the requisition date), so a reference alone is not what the aggregate
   * counted. The two agreed on the reference data by luck — the PO lines whose
   * requisition is missing from the PR export (V-R03) happen to have no receipt,
   * so they fell out of the E2E population anyway.
   *
   * A data exclusion breaks that luck: excluding a purchasing org drops PR items
   * whose PO lines belong to a different org and survive, and those lines then
   * carry a pr_no that resolves to nothing. The chart dropped them, the drill
   * kept them, and e2e_by_category reported 18 buckets where the drill returned
   * more rows than the bar counted. Testing existence makes the predicate mean
   * what the SQL means, under exclusions and without them.
   */
  /** The receipt against the PR's delivery date, in pr_plan_vs_gr's bands (10 Dec 2026). */
  prPlanBand: (v, a, ps) => `EXISTS (SELECT 1 FROM core.fact_pr_item _pb
                              WHERE _pb.dataset_version_id = ${a}.dataset_version_id
                                AND _pb.pr_no = ${a}.pr_no AND _pb.pr_item = ${a}.pr_item
                                AND _pb.deliv_date_raw IS NOT NULL AND ${a}.receipt_date IS NOT NULL
                                AND CASE WHEN (${a}.receipt_date - _pb.deliv_date_raw) <= 0 THEN 'On time or early' WHEN (${a}.receipt_date - _pb.deliv_date_raw) <= 7 THEN '1-7 d late'
                       WHEN (${a}.receipt_date - _pb.deliv_date_raw) <= 30 THEN '8-30 d late' WHEN (${a}.receipt_date - _pb.deliv_date_raw) <= 90 THEN '31-90 d late' ELSE '> 90 d late' END = ${p(ps, String(v))})`,
  hasPr: (_v, a) => `EXISTS (SELECT 1 FROM core.fact_pr_item _hp
                              WHERE _hp.dataset_version_id = ${a}.dataset_version_id
                                AND _hp.pr_no = ${a}.pr_no AND _hp.pr_item = ${a}.pr_item)`,
  /**
   * pr_po_price_variance's population: PR price above 1, PO price above 0,
   * IDR lines, and PO price within 10x of the estimate either way (21 Nov 2026,
   * see the KPI in mart_parity.ts).
   */
  priceVarianceEvaluable: (_v, a) => `${a}.unit_price > 0 AND ${a}.currency_code = 'IDR' AND EXISTS (
                              SELECT 1 FROM core.fact_pr_item _pv
                               WHERE _pv.dataset_version_id = ${a}.dataset_version_id
                                 AND _pv.pr_no = ${a}.pr_no AND _pv.pr_item = ${a}.pr_item
                                 AND _pv.valuation_price > 1
                                 AND ${a}.unit_price / _pv.valuation_price > 0.1
                                 AND ${a}.unit_price / _pv.valuation_price < 10)`,
  unreleased: (_v, a) => `${a}.release_final_date IS NULL`,
  released: (_v, a) => `${a}.release_final_date IS NOT NULL`,
  purchOrg: (v, a, ps) => `${a}.purch_org = ${p(ps, String(v))}`,
  /**
   * Histogram bucket. Without this every bar in a distribution chart drilled to
   * the whole population, because the bucket range was in the aggregate's CASE
   * expression but not in the stored predicate.
   *
   * Boundaries mirror the aggregate's CASE exactly, including that '0-3' catches
   * negative values the way v1's buckets do.
   */
  distBucket: (v, a, ps) => {
    const o = v as { measure?: string; bucket?: string };
    const COL: Record<string, string> = {
      pr_approval: `(${a}.release_final_date - ${a}.requisition_date)`,
      po_approval: `${a}.po_approval_days`,
      delivery: `${a}.delivery_days`,
      aging: `${a}.aging_days`,
    };
    const col = COL[o.measure ?? ''];
    if (!col) throw new Error(`unknown distribution measure: ${String(o.measure)}`);

    const UPPER: Record<string, [number | null, number | null]> = {
      '0-3': [null, 3],
      '4-7': [3, 7],
      '8-14': [7, 14],
      '15-30': [14, 30],
      '31-60': [30, 60],
      '60+': [60, null],
      // Six PO-approval bands (4 Aug 2026); same-day gets its own bucket.
      '0d': [null, 0],
      '1-3d': [0, 3],
      '4-7d': [3, 7],
      '8-14d': [7, 14],
      '15-30d': [14, 30],
      '>30d': [30, null],
    };
    const r = UPPER[o.bucket ?? ''];
    if (!r) throw new Error(`unknown distribution bucket: ${String(o.bucket)}`);

    const parts: string[] = [`${col} IS NOT NULL`];
    if (r[0] !== null) parts.push(`${col} > ${p(ps, r[0])}`);
    if (r[1] !== null) parts.push(`${col} <= ${p(ps, r[1])}`);
    return `(${parts.join(' AND ')})`;
  },
  // ── global filters (W2) ──
  // Merged into every predicate issued from a filtered figure, so a card and its
  // drill can never disagree once a filter is applied.
  // The figure's own expression (globalfilter.dimPredicate): a table that does
  // not carry the column reaches its order line, on both sides.
  companyCodeIn: (v, a, ps, grain) =>
    dimPredicate(grain, 'company', `${a}.`, p(ps, (v as unknown[]).map(String))),
  plantIn: (v, a, ps, grain) =>
    dimPredicate(grain, 'plant', `${a}.`, p(ps, (v as unknown[]).map(String))),
  purchOrgIn: (v, a, ps, grain) =>
    dimPredicate(grain, 'purchOrg', `${a}.`, p(ps, (v as unknown[]).map(String))),
  // The global Month and Year filters: the figure's own date rule
  // (globalfilter.datePredicate) - which for a PR release step is its
  // requisition's raise date, not the step's approval date. The chart-bucket
  // `monthKey` below keeps PRIMARY_DATE: a bar of approvals by month IS by
  // approval month.
  monthKeyIn: (v, a, ps, grain) =>
    datePredicate(grain, `${a}.`, 'YYYY-MM', p(ps, (v as unknown[]).map(String))),
  /** The global Year filter: 'YYYY', on the same date as monthKeyIn. */
  yearIn: (v, a, ps, grain) =>
    datePredicate(grain, `${a}.`, 'YYYY', p(ps, (v as unknown[]).map(String))),

  /**
   * A lead-time chart only aggregates rows where its measure exists (a sourcing
   * time needs a PR release; an approval time needs a release record). The
   * predicate must say so too, or the drill returns every line and over-counts.
   */
  measureNotNull: (v, a) => {
    const COL: Record<string, string> = {
      sourcing: 'sourcing_days',
      po_approval: 'po_approval_days',
      delivery: 'delivery_days',
    };
    const col = COL[String(v)];
    if (!col) throw new Error(`unknown measure: ${String(v)}`);
    return `${a}.${col} IS NOT NULL`;
  },
  /**
   * The cycle cards drop negative spans (a GR before the PO date is a data
   * artefact, not a lead time), so their drills must too - 3,260 delivery
   * and 639 sourcing spans are negative in the current extract.
   */
  measureNonNeg: (v, a) => {
    const COL: Record<string, string> = {
      sourcing: 'sourcing_days',
      po_approval: 'po_approval_days',
      delivery: 'delivery_days',
    };
    const col = COL[String(v)];
    if (!col) throw new Error(`unknown measure: ${String(v)}`);
    return `(${a}.${col} IS NOT NULL AND ${a}.${col} >= 0)`;
  },
  /**
   * cycle_delivery's population since 7 Oct 2026: received lines with a PO
   * delivery date. Early receipts count (negative days) - see cycleKpis.
   */
  deliveryVsPlanEvaluable: (_v, a) => `${a}.delivery_vs_promise_days IS NOT NULL`,
  // cycle_e2e's population: received lines whose linked PR gives a
  // non-negative requisition->receipt span.
  e2eEvaluable: (_v, a) =>
    `(${a}.receipt_date IS NOT NULL
      AND EXISTS (SELECT 1 FROM core.fact_pr_item _pi
                   WHERE _pi.dataset_version_id = ${a}.dataset_version_id
                     AND _pi.pr_no = ${a}.pr_no AND _pi.pr_item = ${a}.pr_item
                     AND ${a}.receipt_date - _pi.requisition_date >= 0))`,
  // pr_approval_lead_time's population: approved release steps with a positive
  // SAP lead, whose PR exists in the item feed.
  apprLeadEvaluable: (_v, a) =>
    `(${a}.approve_date IS NOT NULL AND ${a}.lead_days > 0
      AND EXISTS (SELECT 1 FROM core.fact_pr_item _pi
                   WHERE _pi.dataset_version_id = ${a}.dataset_version_id
                     AND _pi.pr_no = ${a}.pr_no AND _pi.pr_item = ${a}.pr_item))`,
  // worst_approver_gap's population: approved steps whose PR has a
  // requisition date - the rows every PIC's gap is measured from.
  gapEvaluable: (_v, a) =>
    `(${a}.approve_date IS NOT NULL
      AND EXISTS (SELECT 1 FROM core.fact_pr_item _pi
                   WHERE _pi.dataset_version_id = ${a}.dataset_version_id
                     AND _pi.pr_no = ${a}.pr_no AND _pi.pr_item = ${a}.pr_item
                     AND _pi.requisition_date IS NOT NULL))`,
  status: (v, a, ps) => `${a}.status = ${p(ps, String(v))}`,
  statusIn: (v, a, ps) => `${a}.status = ANY(${p(ps, (v as unknown[]).map(String))})`,
  plant: (v, a, ps) => `${a}.plant = ${p(ps, String(v))}`,
  companyCode: (v, a, ps) => `${a}.company_code = ${p(ps, String(v))}`,
  purchGroup: (v, a, ps) =>
    v === null ? `${a}.purch_group IS NULL` : `${a}.purch_group = ${p(ps, String(v))}`,
  /** The SAP user who created the PO (10 Dec 2026, "# of PO per Purchasing PIC"). */
  createdBy: (v, a, ps) =>
    v === null || v === '' ? `(${a}.created_by IS NULL OR ${a}.created_by = '')` : `${a}.created_by = ${p(ps, String(v))}`,
  /**
   * The PO's CURRENT approver (23 Nov 2026): the first unapproved step of its
   * SAP release strategy. null = a pending PO with no open step recorded.
   */
  poCurrentApprover: (v, a, ps) => `(SELECT _r.pic_release FROM core.fact_po_release _r
      WHERE _r.dataset_version_id = ${a}.dataset_version_id AND _r.po_no = ${a}.po_no AND _r.approve_date IS NULL
      ORDER BY _r.rel_seq LIMIT 1) ${v === null || v === undefined ? 'IS NULL' : `= ${p(ps, String(v))}`}`,
  /** The SAP PO also exists in Coupa (created there and integrated to SAP). */
  /** The approver a PR item's first open release step waits on (23 Nov 2026). */
  prCurrentApprover: (v, a, ps) => `(SELECT _r.pic_release FROM core.fact_pr_release _r
        WHERE _r.dataset_version_id = ${a}.dataset_version_id AND _r.pr_no = ${a}.pr_no
          AND _r.pr_item = ${a}.pr_item AND _r.approve_date IS NULL
        ORDER BY _r.rel_seq LIMIT 1) ${v === null || v === undefined ? 'IS NULL' : `= ${p(ps, String(v))}`}`,
  poInCoupa: (v, a) => `${v ? '' : 'NOT '}EXISTS (SELECT 1 FROM ops.coupa_po_line _cp WHERE _cp.sap_po_no = ${a}.po_no)`,
  /** Requisition approved within N days of being raised (approved_within_3d). */
  prApprovalLte: (v, a, ps) => `(${a}.release_final_date - ${a}.requisition_date) <= ${p(ps, Number(v))}`,
  /** A purchasing group is present - the desk KPIs count only these. */
  hasPurchGroup: (_v, a) => `(${a}.purch_group IS NOT NULL AND btrim(${a}.purch_group) <> '')`,
  /**
   * Raised by a Head Office purchasing ORGANISATION (dim_purch_org.is_ho) -
   * the numerator of ho_share_value_pct / ho_share_lines_pct. An organisation
   * missing from the master is non-HQ, as in those KPIs.
   */
  purchOrgIsHo: (_v, a) =>
    `EXISTS (SELECT 1 FROM core.dim_purch_org _ho WHERE _ho.code = ${a}.purch_org AND _ho.is_ho)`,
  vendorCode: (v, a, ps) => `${a}.vendor_code = ${p(ps, String(v))}`,
  /** Local (LN…) / Import (IN…) - vendortype.ts. A PR reaches it through its PO lines. */
  vendorType: (v, a, _ps, grain) => {
    const vt = parseVendorType(v);
    if (vt === null) return 'FALSE';
    return poLineScoped(grain, a, vendorTypePredicate('vendor_code', vt));
  },
  /** All / Procurement / Project (segment.ts, 10 Dec 2026). */
  segment: (v, a, _ps, grain) => {
    const sg = parseSegment(v);
    return sg === null || grain === undefined ? 'TRUE' : segmentSql(grain, `${a}.`, sg);
  },
  materialCode: (v, a, ps) => `${a}.material_code = ${p(ps, String(v))}`,
  materialGroup: (v, a, ps) => `${a}.material_group = ${p(ps, String(v))}`,
  monthKey: (v, a, ps, grain) => `${monthExpr(a, grain)} = ${p(ps, String(v))}`,
  isSto: (v, a, ps) => `${a}.is_sto = ${p(ps, Boolean(v))}`,
  isTokenPrice: (v, a, ps) => `${a}.is_token_price = ${p(ps, Boolean(v))}`,
  isZeroPrice: (v, a, ps) => `${a}.is_zero_price = ${p(ps, Boolean(v))}`,
  isRetroPo: (v, a, ps) => `${a}.is_retro_po = ${p(ps, Boolean(v))}`,
  releaseExempt: (v, a, ps) => `${a}.release_exempt = ${p(ps, Boolean(v))}`,
  // A direct PO carries no requisition reference at all; a dangling line carries
  // one that does not resolve. Deliberately separate filters.
  directPo: () => `f.link_status IS NULL`,
  linkStatus: (v, a, ps) => `${a}.link_status = ${p(ps, String(v))}`,
  splitSourced: () =>
    `EXISTS (SELECT 1 FROM core.bridge_pr_po b WHERE b.dataset_version_id = f.dataset_version_id
              AND b.po_no = f.po_no AND b.po_item = f.po_item AND b.split_total > 1)`,
  poReleaseState: (v, a, ps) => `${a}.po_release_state = ${p(ps, String(v))}`,
  wbsStatus: (v, a, ps) => `${a}.wbs_status = ${p(ps, String(v))}`,
  urgencyIn: (v, a, ps) => `${a}.urgency = ANY(${p(ps, (v as unknown[]).map(Number))})`,
  agingGt: (v, a, ps) => `${a}.aging_days > ${p(ps, Number(v))}`,
  /**
   * Whether the person who RAISED the order sits at Head Office or a site.
   *
   * Looked up from the business file by created_by. min() because a buyer can
   * act for several purchasing orgs; none in the file disagrees with themselves
   * about HO/Unit, so this picks the single value rather than inventing a
   * tie-break.
   *
   * '(unmapped)' is a real band, not an absence: the panel shows creators who
   * are not in the file rather than dropping them, so the drill has to be able
   * to select them too. Without this the month filter alone returned every band
   * and the parity sweep reported 54 mismatches.
   */
  /** The global managedBy filter, merged into a drill (mergeIntoPredicate). */
  createdByHoUnitIn: (v, a, ps, grain) => {
    const ph = p(ps, (v as unknown[]).map(String));
    if (grain === 'pr_item') {
      return `EXISTS (SELECT 1 FROM core.fact_po_line _xs
                       WHERE _xs.dataset_version_id = ${a}.dataset_version_id
                         AND _xs.pr_no = ${a}.pr_no AND _xs.pr_item = ${a}.pr_item
                         AND ${managedBySql('_xs.', ph)})`;
    }
    return managedBySql(`${a}.`, ph);
  },
  createdByHoUnit: (v, a, ps) => {
    const band = String(v);
    const sub = `(SELECT min(hu_.ho_unit) FROM core.dim_user_purch_org hu_
                   WHERE hu_.user_id = ${a}.created_by)`;
    return band === '(unmapped)' ? `${sub} IS NULL` : `${sub} = ${p(ps, band)}`;
  },
  /**
   * "Outstanding on a given DAY, in a given aging band on that day."
   *
   * The Outstanding-PR panel reconstructs history: it asks, for each day, which
   * requisitions had been raised but had no purchase order YET. That is not
   * `aging_days` — which is measured once, at the dataset's as-of date — so a
   * drill built from aging_days would select a different set from the bar it
   * came from and the parity sweep would say so.
   *
   * Outstanding on D means: raised on or before D, and no PO line for that
   * requisition dated on or before D. Aging on D is D minus the requisition
   * date, which is why the band has to travel with the date rather than being a
   * separate filter.
   */
  prOutstandingOn: (v, a, ps) => {
    const o = (v ?? {}) as { asOf?: unknown; band?: unknown };
    const asOf = String(o.asOf ?? '');
    const band = String(o.band ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error(`bad asOf: ${asOf}`);
    const d = p(ps, asOf);
    const age = `(${d}::date - ${a}.requisition_date::date)`;
    // Mirrors the CASE in the exec_pr_outstanding spec, band for band. The
    // sweep compares the bar against this predicate, so an off-by-one here is
    // caught rather than shipped.
    const bands: Record<string, string> = {
      '>150': `${age} > 150`,
      '91-150': `${age} BETWEEN 91 AND 150`,
      '61-90': `${age} BETWEEN 61 AND 90`,
      '31-60': `${age} BETWEEN 31 AND 60`,
      '8-30': `${age} BETWEEN 8 AND 30`,
      '<7': `${age} <= 7`,
    };
    const clause = bands[band];
    if (!clause) throw new Error(`unknown outstanding band: ${band}`);
    return `${a}.requisition_date IS NOT NULL
            AND ${a}.requisition_date::date <= ${d}::date
            AND ${clause}
            AND NOT EXISTS (
              SELECT 1 FROM core.fact_po_line o_
               WHERE o_.dataset_version_id = ${a}.dataset_version_id
                 AND o_.pr_no = ${a}.pr_no AND o_.pr_item = ${a}.pr_item
                 AND o_.document_date IS NOT NULL
                 AND o_.document_date::date <= ${d}::date)`;
  },
  agingBand: (v, a, ps) => {
    const band = String(v);
    const ranges: Record<string, string> = {
      '0-30': `${a}.aging_days <= 30`,
      '31-60': `${a}.aging_days > 30 AND ${a}.aging_days <= 60`,
      '61-90': `${a}.aging_days > 60 AND ${a}.aging_days <= 90`,
      '91-180': `${a}.aging_days > 90 AND ${a}.aging_days <= 180`,
      '180+': `${a}.aging_days > 180`,
    };
    const clause = ranges[band];
    if (!clause) throw new Error(`unknown aging band: ${band}`);
    void ps;
    return clause;
  },
  // The full open set. Listing only the PO-side statuses made every PR-grain
  // "open" drill under-count, because 'Unapproved PR' and 'PR Approved-No PO'
  // were silently excluded.
  open: (_v, a) =>
    `${a}.status IN ('Unapproved PR','PR Approved-No PO','PO-Not Approved','HOLD PO','PO-No GR','Partially Delivered')`,
  hasReceipt: (v, a) => (v ? `${a}.receipt_date IS NOT NULL` : `${a}.receipt_date IS NULL`),
  movementType: (v, a, ps) => `${a}.movement_type = ${p(ps, String(v))}`,
  postingClass: (v, a, ps) => `${a}.posting_class = ${p(ps, String(v))}`,
  picRelease: (v, a, ps) =>
    v === null ? `${a}.pic_release IS NULL` : `${a}.pic_release = ${p(ps, String(v))}`,
  pending: (v, a) => (v ? `${a}.approve_date IS NULL` : `${a}.approve_date IS NOT NULL`),
  eindtEqualsDocdate: (v, a, ps) => `${a}.eindt_equals_docdate = ${p(ps, Boolean(v))}`,
  demandUnrealistic: (_v, a) => `${a}.need_by_date IS NOT NULL`,
  hasInfoRecord: (v, a) => (v ? `${a}.info_record IS NOT NULL` : `${a}.info_record IS NULL`),
  valuedIdr: (_v, a) => `COALESCE(${a}.total_value_idr, 0) > 0`,
  // v1's four age bands (Open Items page). NULL aging never matches a band.
  /**
   * One of the six bands (23 Sep 2026), generated from the shared definition so
   * a boundary cannot move in the chart and not in the rows it opens.
   */
  ageBand: (v, a) => `(${ageBandPredicateSql(`${a}.aging_days`, String(v))})`,
  /**
   * The four bands this replaced. Kept because a drill TOKEN issued before the
   * change carries the old key, and a token outlives the page that minted it;
   * the mart stops emitting these at the next rebuild.
   */
  ageBand4: (v, a) => {
    const ranges: Record<string, string> = {
      '0-15': `${a}.aging_days <= 15`,
      '15-30': `${a}.aging_days > 15 AND ${a}.aging_days <= 30`,
      '31-90': `${a}.aging_days > 30 AND ${a}.aging_days <= 90`,
      '>90': `${a}.aging_days > 90`,
    };
    const r = ranges[String(v)];
    if (!r) throw new Error(`unknown ageBand4: ${String(v)}`);
    return `(${r})`;
  },
  // v1's 'Urgent PO (PO before PR)': the PO document predates its requisition.
  poBeforePr: (_v, a) =>
    `EXISTS (SELECT 1 FROM core.fact_pr_item _pr
              WHERE _pr.dataset_version_id = ${a}.dataset_version_id
                AND _pr.pr_no = ${a}.pr_no AND _pr.pr_item = ${a}.pr_item
                AND ${a}.document_date < _pr.requisition_date)`,
  // ── Executive Summary (020) ──
  // Both filter a column stamped on the fact at transform time, so the drill
  // and the chart aggregate read the same value by construction — which is what
  // the parity sweep asserts.
  // ── Executive Summary dimensions (022) ──
  //
  // GRAIN-AWARE, and they must mirror buildFilterClause EXACTLY — the same
  // requirement scopeOpen carries above, for the same reason. These columns live
  // on the PO line; on the PR grain the clause builder resolves them through the
  // linked PO lines, so a drill that applied them directly to fact_pr_item
  // either errored (no such column) or silently returned nothing. Both happened:
  // spendCategory= produced 25 chart errors and lifecycle=closed produced 99
  // chart/drill mismatches before this was made grain-aware.
  //
  // GR postings carry neither, and buildFilterClause throws for that grain, so
  // no drill on it can arrive here carrying one.
  // The aggregate side's twin (globalfilter.ts): a requisition matches through
  // its linked order, or through its own material when it has no order. The
  // sweep compares the two, so they move together or not at all.
  spendCategory: (v, a, ps, grain) => {
    const val = p(ps, String(v));
    return grain === 'pr_item'
      ? prSpendCategoryMatchSql(`${a}.`, `ARRAY[${val}]`)
      : `${a}.spend_category = ${val}`;
  },
  /**
   * The same spend category, applied to the row ITSELF rather than through its
   * purchase orders.
   *
   * spendCategory above reaches a PR item's linked PO lines, which is right for
   * a PO-value figure sliced by category. It is wrong for a chart that groups
   * PR ITEMS by their own material's category: a requisition with no PO belongs
   * to a bar and would be excluded by an EXISTS on PO lines, so the bar and its
   * drill would disagree — and the parity sweep would say so.
   *
   * The PR grain has no spend_category column (020 added it to fact_po_line
   * only), so the value is derived here from the same generator the transform
   * used to fill that column. One rule, two call sites, no drift.
   */
  ownSpendCategory: (v, a, ps, grain) => {
    const expr = grain === 'pr_item'
      ? spendCategoryWithPlantSql(`${a}.material_code`, `${a}.material_group`, `${a}.plant`)
      : `${a}.spend_category`;
    return `${expr} = ${p(ps, String(v))}`;
  },
  spendCategoryIn: (v, a, ps, grain) => {
    const arr = p(ps, (v as unknown[]).map(String));
    return grain === 'pr_item'
      ? prSpendCategoryMatchSql(`${a}.`, arr)
      : `${a}.spend_category = ANY(${arr})`;
  },
  sizeBand: (v, a, ps, grain) => poLineScoped(grain, a, `size_band = ${p(ps, String(v))}`),
  sizeBandIn: (v, a, ps, grain) =>
    poLineScoped(grain, a, `size_band = ANY(${p(ps, (v as unknown[]).map(String))})`),
  /**
   * The Executive Summary's Open/Closed split: true = Delivered (Closed).
   *
   * Not the same as scopeOpen, which uses the v1 open-status list and so omits
   * 'Fully Reversed'. Kept separate so a chart series and the rows behind it
   * cannot disagree — see GlobalFilter.delivered.
   */
  delivered: (v, a, _ps, grain) =>
    poLineScoped(grain, a, `status ${v === true ? '=' : '<>'} 'Delivered'`),
  /**
   * The GLOBAL filter's half of the same split, under distinct keys.
   *
   * It cannot reuse `delivered`: a chart series sets that key itself, and
   * `filters` is an object, so a global value would OVERWRITE the spec's rather
   * than AND with it. Under lifecycle=closed the Open series correctly aggregates
   * to zero, but its drill was rewritten to Closed and returned rows the bar did
   * not count — 26 mismatches. Distinct keys let both compile, and a genuine
   * contradiction (Open series, Closed filter) then yields no rows, which is what
   * the bar shows. This mirrors scopeOpen / scopeComplete for the same reason,
   * and the *In suffixes above for the list dimensions.
   */
  lifecycleOpen: (_v, a, _ps, grain) => poLineScoped(grain, a, `status <> 'Delivered'`),
  lifecycleClosed: (_v, a, _ps, grain) => poLineScoped(grain, a, `status = 'Delivered'`),

  currencyIs: (v, a, ps) => `${a}.currency_code = ${p(ps, String(v))}`,
  requisitioner: (v, a, ps) => `${a}.requisitioner = ${p(ps, String(v))}`,
  // Purchasing group, blank-aware: the charts bucket blanks as 'N/A'/'(none)'.
  purchGrp: (v, a, ps) => {
    const g = String(v);
    if (g === 'N/A' || g === '(none)') {
      return `(${a}.purch_group IS NULL OR btrim(${a}.purch_group) = '')`;
    }
    return `btrim(${a}.purch_group) = ${p(ps, g)}`;
  },
  // The pgrp-share donut's 'Others' slice: everything outside the top groups.
  purchGrpNotIn: (v, a, ps) => {
    const arr = (Array.isArray(v) ? v : [v]).map(String);
    const named = arr.filter((x) => x !== 'N/A' && x !== '(none)');
    const parts: string[] = [];
    if (named.length > 0) parts.push(`NOT (btrim(COALESCE(${a}.purch_group,'')) = ANY(${p(ps, named)}))`);
    if (arr.length !== named.length) parts.push(`NOT (${a}.purch_group IS NULL OR btrim(${a}.purch_group) = '')`);
    return parts.length > 0 ? `(${parts.join(' AND ')})` : 'TRUE';
  },
  // Area roll-up (v1's Master_Area): dim_plant.area, else the raw plant code.
  areaIs: (v, a, ps) =>
    `COALESCE((SELECT max(_dp.area) FROM core.dim_plant _dp WHERE _dp.plant = ${a}.plant), ${a}.plant) = ${p(ps, String(v))}`,
  foreignCcy: (_v, a) => `${a}.currency_code <> 'IDR'`,

  // ── v1's Outstanding-PR and PO-bracket families (7 Aug 2026) ────────────
  /**
   * v1's PR age brackets, verbatim including the Indonesian "sd" (s/d, "up to")
   * in the labels the business uses: `< 7 · 8 sd 14 · 15 sd 21 · 22 sd 30 · > 31`.
   * Boundaries are contiguous, so every whole day falls in exactly one bracket —
   * and `aging_days` is already as-of-dated by the transform, so nothing here
   * consults wall-clock time.
   */
  prAgeBracket: (v, a) => {
    const k = String(v);
    const c = a + '.aging_days';
    if (k === '< 7') return `${c} IS NOT NULL AND ${c} <= 7`;
    if (k === '8 sd 14') return `${c} BETWEEN 8 AND 14`;
    if (k === '15 sd 21') return `${c} BETWEEN 15 AND 21`;
    if (k === '22 sd 30') return `${c} BETWEEN 22 AND 30`;
    if (k === '> 31') return `${c} >= 31`;
    throw new Error(`unknown PR age bracket: ${k}`);
  },
  /** Layer-1 approval is measurable: both ends of the interval exist. */
  l1Evaluable: (_v, a) => `${a}.release_l1_date IS NOT NULL AND ${a}.requisition_date IS NOT NULL`,
  /**
   * Head Office vs site UNIT, from the purchasing-group master (017). v1 derives
   * this from the description on every render; the rule is precomputed in
   * dim_purch_group so this is a lookup rather than a string test.
   */
  issuedBy: (v, a, ps) => {
    const k = String(v);
    if (k === 'Unassigned') return `(${a}.purch_group IS NULL OR ${a}.purch_group = '')`;
    const isHo = `EXISTS (SELECT 1 FROM core.dim_purch_group _dg
                           WHERE _dg.code = ${a}.purch_group AND _dg.is_ho)`;
    if (k === 'HO') return isHo;
    // UNIT is everything else, as the chart's CASE has it - including a group
    // missing from the master (P64, P39, P63 on the 2023-2025 orders loaded
    // 25 Sep 2026), which the old `is_ho = false` match dropped from the drill.
    return `(${a}.purch_group IS NOT NULL AND ${a}.purch_group <> '' AND NOT ${isHo})`;
  },
  /**
   * The PO DOCUMENT this line belongs to totals into the given value bracket.
   *
   * Brackets are a property of the document, not the line, so the predicate has
   * to re-aggregate: v1 sums each document's IDR lines and brackets the total.
   * Same population as the chart — IDR-currency lines that are neither STO nor
   * deleted — or the drill would not match the bar.
   */
  poDocBracket: (v, a, ps) => {
    const B: Record<string, [number, number | null]> = {
      '0 - 5 JT': [0, 5e6],
      '5 - 25 JT': [5e6, 25e6],
      '25 - 100 JT': [25e6, 100e6],
      '100 - 500 JT': [100e6, 500e6],
      '>500 JT': [500e6, null],
    };
    const range = B[String(v)];
    if (!range) throw new Error(`unknown PO value bracket: ${String(v)}`);
    const [lo, hi] = range;
    const upper = hi === null ? '' : ` AND _t.total < ${p(ps, hi)}`;
    return `EXISTS (
      SELECT 1 FROM (
        SELECT sum(_pl.net_order_value) AS total
          FROM core.fact_po_line _pl
         WHERE _pl.dataset_version_id = ${a}.dataset_version_id
           AND _pl.po_no = ${a}.po_no
           AND _pl.currency_code = 'IDR' AND NOT _pl.is_sto AND NOT _pl.is_deleted
      ) _t WHERE _t.total > 0 AND _t.total >= ${p(ps, lo)}${upper})`;
  },
  // The global scope toggle (G2.2), grain-aware to mirror buildFilterClause
  // EXACTLY — a converted PR item's own status never reaches 'Delivered', so
  // the PR grain consults its PO lines. Any drift here would break the
  // card-equals-drill guarantee under scope.
  scopeOpen: (_v, a, _ps, grain) =>
    grain === 'pr_item'
      ? `(${a}.status IN ('Unapproved PR','PR Approved-No PO')
          OR EXISTS (SELECT 1 FROM core.fact_po_line _pl
                      WHERE _pl.dataset_version_id = ${a}.dataset_version_id
                        AND _pl.pr_no = ${a}.pr_no AND _pl.pr_item = ${a}.pr_item
                        AND _pl.status IN ('PO-Not Approved','HOLD PO','PO-No GR','Partially Delivered')))`
      : `${a}.status IN ('Unapproved PR','PR Approved-No PO','PO-Not Approved','HOLD PO','PO-No GR','Partially Delivered')`,
  scopeComplete: (_v, a, _ps, grain) =>
    grain === 'pr_item'
      ? `EXISTS (SELECT 1 FROM core.fact_po_line _pl
                  WHERE _pl.dataset_version_id = ${a}.dataset_version_id
                    AND _pl.pr_no = ${a}.pr_no AND _pl.pr_item = ${a}.pr_item
                    AND _pl.status = 'Delivered')`
      : `${a}.status = 'Delivered'`,
  // On-Time vs Requested (D4): a line is evaluable only when both the receipt
  // and the requested date exist. Empty until EBAN-LFDAT reaches the export.
  // otd_vs_requested's population since 7 Oct 2026: received lines with a PO
  // delivery date (EINDT), the date the card now measures against.
  otdrEvaluable: (_v, a) => `${a}.receipt_date IS NOT NULL AND ${a}.delivery_date IS NOT NULL`,
  /** PR items with an approval step still open: pending_pr_approvals' population. */
  releasePending: (_v, a) => `EXISTS (SELECT 1 FROM core.fact_pr_release _rp
                     WHERE _rp.dataset_version_id = ${a}.dataset_version_id
                       AND _rp.pr_no = ${a}.pr_no AND _rp.pr_item = ${a}.pr_item
                       AND _rp.approve_date IS NULL)`,
  // v1's open definition (OPEN_ST + "any GR means Delivered"): a PR item is
  // open while no PO exists, or while its POs are unapproved/held/awaiting GR
  // AND no linked line has received ANY goods. Differs from scopeOpen, which
  // treats partially-delivered items as still open (the v2 house definition).
  openBeforeGr: (_v, a, _ps, grain) => {
    if (grain !== 'pr_item') throw new Error('openBeforeGr is a PR-item filter');
    return `(${a}.status IN ('Unapproved PR','PR Approved-No PO')
             OR (EXISTS (SELECT 1 FROM core.fact_po_line _pl
                          WHERE _pl.dataset_version_id = ${a}.dataset_version_id
                            AND _pl.pr_no = ${a}.pr_no AND _pl.pr_item = ${a}.pr_item
                            AND _pl.status IN ('PO-Not Approved','HOLD PO','PO-No GR'))
                 AND NOT EXISTS (SELECT 1 FROM core.fact_po_line _pl2
                          WHERE _pl2.dataset_version_id = ${a}.dataset_version_id
                            AND _pl2.pr_no = ${a}.pr_no AND _pl2.pr_item = ${a}.pr_item
                            AND _pl2.status IN ('Delivered','Partially Delivered'))))`;
  },
};

export interface DrillPage {
  label: string;
  grain: Grain;
  /** Set when the rows are a summary of the grain (see DrillView). */
  view?: DrillView;
  datasetVersionId: number;
  totalCount: number;
  note: string | null;
  columns: { key: string; label: string; type: string; currency?: string }[];
  /**
   * Every Detail-table column this drill can also show (27 Nov 2026), keyed
   * `dt_<key>`; PR-item and PO-line drills only. Rows carry the ones asked for.
   */
  extraColumns?: DetailCatalogColumn[];
  rows: Record<string, unknown>[];
  nextCursor: string | null;
  /**
   * Value totals over the WHOLE drill population (not the page) — v1's dd-modal
   * header. Only for money-bearing grains. usdSum obeys the strict-FX rule:
   * null when any line's currency is unrated, with usdComplete saying so.
   */
  totals: {
    idrSum: number | null; usdSum: number | null; usdComplete: boolean;
    /**
     * What the sums add up (20 Nov 2026). 'value' = net order value; the two
     * others are the open-commitment and GR/IR measures, so the header of a
     * "still to deliver" figure adds up what is still to deliver.
     */
    basis?: 'value' | 'still_to_deliver' | 'still_to_invoice';
  } | null;
  /**
   * "Open in Detail tab" (v1's dd-modal button): the drill filters translated
   * into Detail-table query params, with any untranslatable keys named so the
   * UI can say the handoff is approximate rather than pretending.
   */
  detailHandoff: { params: Record<string, string>; unmapped: string[] } | null;
}

/** Drill-filter keys → detail-table query params. Anything absent is unmapped. */
function detailHandoffFor(filters: Record<string, unknown>): DrillPage['detailHandoff'] {
  const params: Record<string, string> = {};
  const unmapped: string[] = [];
  for (const [k, v] of Object.entries(filters)) {
    switch (k) {
      case 'status': params['status'] = String(v); break;
      case 'matCat': params['matCat'] = String(v); break;
      case 'plant': params['plant'] = String(v); break;
      case 'plantIn': params['plant'] = (v as unknown[]).map(String).join(','); break;
      case 'purchOrg': params['purchOrg'] = String(v); break;
      case 'purchOrgIn': params['purchOrg'] = (v as unknown[]).map(String).join(','); break;
      // spendCategory became mappable on 22 Sep 2026: migration 030 put
      // spend_category on core.v_detail and detail.ts gained the filter, so the
      // handoff is now exact rather than a param the query would ignore.
      case 'spendCategory': params['spendCategory'] = String(v); break;
      case 'spendCategoryIn': params['spendCategory'] = (v as unknown[]).map(String).join(','); break;
      // sizeBand and delivered ARE still deliberately absent, so they fall to
      // the default below and are reported as unmapped. The detail view carries
      // no size_band column, so a param here would be accepted by the URL and
      // then ignored by the query — the handoff would silently widen while the
      // UI claimed it was exact. Naming them unmapped makes the approximation
      // visible, which is the behaviour this switch was built for.
      case 'purchGroup': params['purchGroup'] = String(v); break;
      case 'companyCode': params['company'] = String(v); break;
      case 'companyCodeIn': params['company'] = (v as unknown[]).map(String).join(','); break;
      case 'priorityLabel': params['priority'] = String(v); break;
      case 'notSto': if (v) params['excludeSto'] = 'true'; break;
      case 'open': params['onlyOpen'] = 'true'; break;
      case 'vendorCode': case 'materialCode': params['q'] = String(v); break;
      case 'notDeleted': break; // detail excludes deleted by default
      case 'segment': params['segment'] = String(v); break;
      default: unmapped.push(k);
    }
  }
  return { params, unmapped };
}

const COLUMNS: Record<Grain, DrillPage['columns']> = {
  // v1's dd-modal column order. The PO columns come from the first linked PO
  // line (blank while unsourced), exactly like v1's act rows; WBS violations
  // surface as the § row flag rather than a column.
  pr_item: [
    { key: 'prNo', label: 'PR No', type: 'string' },
    { key: 'prItem', label: 'Item', type: 'int' },
    { key: 'shortText', label: 'Description', type: 'string' },
    { key: 'materialCode', label: 'Material', type: 'string' },
    // The vocabulary every page now speaks. 'Mat Cat' sat here showing
    // material_category, so a drill headed 'MRO GENERAL' listed rows reading
    // 'Spare Parts-Factory' — the two-vocabularies confusion this product
    // removed everywhere else. Both are kept; the legacy one is labelled as
    // such, matching detail.ts.
    { key: 'spendCategory', label: 'Category', type: 'string' },
    { key: 'materialCategory', label: 'Category (legacy)', type: 'string' },
    { key: 'plant', label: 'Plant', type: 'string' },
    { key: 'purchOrg', label: 'Purchasing Organization', type: 'string' },
    { key: 'vendorName', label: 'Supplier', type: 'string' },
    { key: 'poNo', label: 'PO No', type: 'string' },
    { key: 'status', label: 'Status', type: 'enum' },
    { key: 'documentDate', label: 'PO Date', type: 'date' },
    { key: 'receiptDate', label: 'GR Date', type: 'date' },
    { key: 'agingDays', label: 'Aging (d)', type: 'int' },
    { key: 'totalValueIdr', label: 'Value (doc ccy)', type: 'money', currency: 'IDR' },
    { key: 'totalValueUsd', label: 'Value (USD)', type: 'money', currency: 'USD' },
  ],
  po_line: [
    { key: 'poNo', label: 'PO No', type: 'string' },
    { key: 'poItem', label: 'Item', type: 'int' },
    { key: 'prNo', label: 'PR No', type: 'string' },
    { key: 'shortText', label: 'Description', type: 'string' },
    { key: 'vendorName', label: 'Vendor', type: 'string' },
    { key: 'plant', label: 'Plant', type: 'string' },
    { key: 'purchOrg', label: 'Purchasing Organization', type: 'string' },
    // The desk and the person behind it (20 Nov 2026) - the purchasing-group
    // charts drill here, and a code alone ("P04") is not reviewable.
    { key: 'purchGroup', label: 'Purchasing Group', type: 'string' },
    { key: 'purchGroupName', label: 'Purchasing Group Name', type: 'string' },
    { key: 'spendCategory', label: 'Category', type: 'string' },
    { key: 'netOrderValue', label: 'Value (doc ccy)', type: 'money' },
    { key: 'netOrderValueUsd', label: 'Value (USD)', type: 'money', currency: 'USD' },
    { key: 'status', label: 'Status', type: 'enum' },
    { key: 'documentDate', label: 'PO date', type: 'date' },
    { key: 'receiptDate', label: 'GR date', type: 'date' },
    { key: 'agingDays', label: 'Aging (d)', type: 'int' },
  ],
  gr_posting: [
    { key: 'materialDoc', label: 'Mat. doc', type: 'string' },
    { key: 'poNo', label: 'PO No', type: 'string' },
    { key: 'poItem', label: 'Item', type: 'int' },
    { key: 'movementType', label: 'Mvt', type: 'string' },
    { key: 'postingClass', label: 'Class', type: 'enum' },
    { key: 'postingDate', label: 'Posting date', type: 'date' },
    { key: 'signedQty', label: 'Signed qty', type: 'number' },
    { key: 'materialDesc', label: 'Material', type: 'string' },
  ],
  pr_release: [
    { key: 'prNo', label: 'PR No', type: 'string' },
    { key: 'prItem', label: 'Item', type: 'int' },
    { key: 'relSeq', label: 'Seq', type: 'int' },
    { key: 'picRelease', label: 'Approver', type: 'string' },
    { key: 'status', label: 'Status', type: 'enum' },
    { key: 'approveDate', label: 'Approved', type: 'date' },
    { key: 'wasContinuation', label: 'Filled', type: 'string' },
    { key: 'purchOrg', label: 'Purchasing Organization', type: 'string' },
  ],
  po_release: [
    { key: 'poNo', label: 'PO No', type: 'string' },
    { key: 'relSeq', label: 'Seq', type: 'int' },
    { key: 'picRelease', label: 'Approver', type: 'string' },
    { key: 'amount', label: 'Amount', type: 'money' },
    { key: 'currencyCode', label: 'Ccy', type: 'string' },
    { key: 'approveDate', label: 'Approved', type: 'date' },
    { key: 'purchOrg', label: 'Purchasing Organization', type: 'string' },
  ],
};

const SELECTS: Record<Grain, string> = {
  pr_item: `f.pr_no AS "prNo", f.pr_item AS "prItem", f.short_text AS "shortText",
            f.material_code AS "materialCode", f.material_category AS "materialCategory",
            f.spend_category AS "spendCategory", ${plantLabelSql('f.plant')} AS plant, f.purch_org AS "purchOrg",
            fp.vendor_name AS "vendorName", fp.po_no AS "poNo", f.status,
            fp.document_date AS "documentDate", fp.receipt_date AS "receiptDate",
            f.aging_days AS "agingDays", f.total_value_idr AS "totalValueIdr",
            f.total_value_usd AS "totalValueUsd",
            f.requisition_date AS "requisitionDate", f.wbs_status AS "_wbs"`,
  po_line: `f.po_no AS "poNo", f.po_item AS "poItem", COALESCE(f.pr_no, f.pr_ref_no) AS "prNo", f.short_text AS "shortText",
            f.vendor_name AS "vendorName", ${plantLabelSql('f.plant')} AS plant, f.purch_org AS "purchOrg",
            f.purch_group AS "purchGroup", pg.description AS "purchGroupName",
            f.spend_category AS "spendCategory",
            f.net_order_value AS "netOrderValue",
            f.currency_code AS "currencyCode", f.net_order_value_usd AS "netOrderValueUsd",
            f.status, f.document_date AS "documentDate", f.receipt_date AS "receiptDate",
            f.aging_days AS "agingDays", f.is_sto AS "_sto", f.release_exempt AS "_exempt",
            f.is_token_price AS "_token", f.link_status AS "_link"`,
  gr_posting: `f.material_doc AS "materialDoc", f.po_no AS "poNo", f.po_item AS "poItem",
               f.movement_type AS "movementType", f.posting_class AS "postingClass",
               f.posting_date AS "postingDate", f.signed_qty AS "signedQty",
               f.material_desc AS "materialDesc"`,
  pr_release: `f.pr_no AS "prNo", f.pr_item AS "prItem", f.rel_seq AS "relSeq",
               f.pic_release AS "picRelease", f.status, f.approve_date AS "approveDate",
               f.was_continuation AS "wasContinuation", f.purch_org AS "purchOrg"`,
  po_release: `f.po_no AS "poNo", f.rel_seq AS "relSeq", f.pic_release AS "picRelease",
               f.amount, f.currency_code AS "currencyCode", f.approve_date AS "approveDate",
               f.purch_org AS "purchOrg"`,
};

/**
 * Page-query joins per grain. The PR grain borrows its first linked PO line so
 * the drill shows v1's Supplier / PO No / PO Date / GR Date columns; LEFT
 * LATERAL .. LIMIT 1 keeps the row count identical, and the count query never
 * uses it.
 */
const PAGE_JOINS: Partial<Record<Grain, string>> = {
  pr_item: `LEFT JOIN LATERAL (
              SELECT _p.po_no, _p.vendor_name, _p.document_date, _p.receipt_date
                FROM core.fact_po_line _p
               WHERE _p.dataset_version_id = f.dataset_version_id
                 AND _p.pr_no = f.pr_no AND _p.pr_item = f.pr_item
               ORDER BY _p.po_no, _p.po_item LIMIT 1) fp ON true`,
  // dim_purch_group is keyed on code, so this cannot multiply rows.
  po_line: `LEFT JOIN core.dim_purch_group pg ON pg.code = f.purch_group`,
};

export async function executeDrill(
  payload: TokenPayload,
  limit: number,
  offset: number,
  /**
   * Sort by one of the grain's own columns (requested 7 Oct 2026: every popup
   * table sortable both ways). Looked up in COLUMNS - never interpolated from
   * the request - and ordered by the column's OUTPUT name, so the sort is on
   * exactly what the cell shows. The grain's stable key follows as a
   * tiebreak, so paging through a sorted drill never repeats or skips a row.
   */
  sort: { key: string; dir: 'asc' | 'desc' } | null = null,
  /** Detail columns to add (`dt_<key>`), PR-item / PO-line drills only (27 Nov 2026). */
  extraKeys: readonly string[] = [],
): Promise<DrillPage> {
  const t = TABLES[payload.grain];
  const params: unknown[] = [payload.v];
  const where: string[] = [`${t.alias}.dataset_version_id = $1`];

  const sq = mintScopedQuery('drill', payload.scope);
  where.push(scopeSql(sq, t.alias, params));

  for (const [k, v] of Object.entries(payload.filters ?? {})) {
    // User-defined specs (W7) prefix their filters `custom:` and compile against
    // their own whitelist, keeping this static one closed.
    if (k.startsWith('custom:')) {
      where.push(compileCustomFilter(k, v, t.alias, params, payload.grain));
      continue;
    }
    const compiler = FILTERS[k];
    if (!compiler) throw new Error(`unknown drill filter: ${k}`);
    where.push(compiler(v, t.alias, params, payload.grain));
  }

  let whereSql = where.join(' AND ');

  if (payload.atMax) {
    const m = AT_MAX[payload.atMax];
    if (!m || m.grain !== payload.grain) throw new Error(`atMax ${String(payload.atMax)} does not fit grain ${payload.grain}`);
    // The inner query re-uses the alias, so the same WHERE (and its bound
    // parameters) describes the same population the maximum is taken over.
    const e = m.expr(t.alias);
    whereSql = `${whereSql} AND ${e} = (SELECT max(${e}) FROM ${t.table} ${t.alias} WHERE ${whereSql})`;
  }

  if (payload.view === 'by_purch_group') {
    return executePurchGroupView(payload, whereSql, params, limit, offset, sort);
  }

  /*
   * The PO-line measure the figure behind this drill adds up (20 Nov 2026).
   * Open-commitment figures (Open PO Commitment, commitment aging) measure what
   * is STILL TO DELIVER and GR/IR figures what is STILL TO INVOICE; their
   * drills summed the full line value instead, so the header disagreed with
   * the card (USD 28.1 M card, 37.2 M header).
   */
  const f0 = payload.filters ?? {};
  const measure: 'value' | 'still_to_deliver' | 'still_to_invoice' = payload.grain !== 'po_line' ? 'value'
    : f0['hasOpenCommitment'] ? 'still_to_deliver' : f0['grirOpen'] ? 'still_to_invoice' : 'value';
  const mIdr = measure === 'still_to_deliver' ? 'still_deliver_val_idr'
    : measure === 'still_to_invoice' ? 'still_invoice_val_idr' : 'net_order_value_idr';
  const mUsd = measure === 'still_to_deliver' ? 'still_deliver_val_usd'
    : measure === 'still_to_invoice' ? 'still_invoice_val_usd' : 'net_order_value_usd';

  // Count and value totals in one pass. The IDR sum is every line in rupiah at
  // the dataset's rate (net_order_value_idr and its twins) - the basis of every
  // IDR card and chart. Until 20 Nov 2026 it counted IDR-currency lines only,
  // so any figure with MYR / USD / CNY orders opened a smaller total than it
  // showed (PO value Jan 2026: chart IDR 209 B, popup 131 B), and an import
  // vendor's drill showed none. The USD sum keeps the strict no-silent-
  // conversion rule.
  const TOTAL_EXPR: Partial<Record<Grain, string>> = {
    pr_item: `sum(${t.alias}.total_value_idr) AS idr_sum,
              sum(${t.alias}.total_value_usd) AS usd_sum,
              count(*) FILTER (WHERE ${t.alias}.total_value_idr IS NOT NULL AND ${t.alias}.total_value_idr <> 0
                                 AND ${t.alias}.total_value_usd IS NULL)::int AS unrated`,
    po_line: `sum(${t.alias}.${mIdr}) AS idr_sum,
              sum(${t.alias}.${mUsd}) AS usd_sum,
              count(*) FILTER (WHERE ${t.alias}.net_order_value IS NOT NULL AND ${t.alias}.${mUsd} IS NULL)::int AS unrated`,
  };
  const totalExpr = TOTAL_EXPR[payload.grain];
  const countRow = await queryOne<{ n: number; idr_sum: number | null; usd_sum: number | null; unrated: number }>(
    `SELECT count(*)::int AS n${totalExpr ? `, ${totalExpr}` : ''}
       FROM ${t.table} ${t.alias} WHERE ${whereSql}`,
    params,
  );
  const total = countRow?.n ?? 0;
  const totals = totalExpr && countRow
    ? {
        idrSum: countRow.idr_sum === null ? null : Number(countRow.idr_sum),
        usdSum: countRow.unrated > 0 || countRow.usd_sum === null ? null : Number(countRow.usd_sum),
        usdComplete: countRow.unrated === 0,
        basis: measure,
      }
    : null;

  // A measure drill also SHOWS the measure per row, so the rows add up to the
  // header rather than to a value column that is not what was clicked.
  const measureCols: DrillPage['columns'] = measure === 'value' ? [] : [
    { key: 'measureIdr', label: measure === 'still_to_deliver' ? 'Still to deliver (IDR)' : 'Still to invoice (IDR)', type: 'money', currency: 'IDR' },
    { key: 'measureUsd', label: measure === 'still_to_deliver' ? 'Still to deliver (USD)' : 'Still to invoice (USD)', type: 'money', currency: 'USD' },
  ];
  // An at-max drill shows the measure itself, so each row visibly equals the card.
  const atMaxCols: DrillPage['columns'] = payload.atMax
    ? [{ key: 'atMaxValue', label: AT_MAX[payload.atMax].label, type: 'int' }] : [];
  const delivery = payload.columns === 'delivery' && payload.grain === 'po_line';
  const base = delivery
    ? COLUMNS.po_line.flatMap((c) => (
      c.key === 'vendorName' ? [c, { key: 'vendorType', label: 'Vendor Type', type: 'string' }]
        : c.key === 'receiptDate' ? [
          { key: 'plannedDelivery', label: 'Planned delivery', type: 'date' }, c,
          { key: 'grVsPlanDays', label: 'GR vs plan (d)', type: 'int' },
          { key: 'releaseToGrDays', label: 'PO release → GR (d)', type: 'int' },
          { key: 'prToGrDays', label: 'PR → GR (d)', type: 'int' },
        ]
          : [c]))
    : COLUMNS[payload.grain];
  // PR approval days beside the item (approved_within_3d, 23 Nov 2026). The
  // generic "Aging (d)" - days since the PR date - goes: beside an approval
  // figure it read as "approved after 300 days".
  const prAppr = payload.columns === 'pr_approval' && payload.grain === 'pr_item';
  const base2 = prAppr
    ? base.flatMap((c) => (c.key === 'prItem' ? [c, { key: 'prApprovalDays', label: 'PR approval (days)', type: 'int' }]
      : c.key === 'agingDays' ? [] : [c]))
    : base;
  // The approval queues (23 Nov 2026): pending PR and PO lines say whom each
  // line waits on - its first open release step - and, for orders, whether the
  // PO was created in Coupa and integrated to SAP (Coupa has no PO approval
  // queue; every PO approval waits in SAP).
  const queue = payload.columns === 'approval_queue' && (payload.grain === 'pr_item' || payload.grain === 'po_line');
  const base3 = !queue ? base2 : payload.grain === 'pr_item'
    ? base2.flatMap((c) => (c.key === 'prItem' ? [c, { key: 'currentApprover', label: 'Waiting on', type: 'string' }] : [c]))
    : base2.flatMap((c) => (c.key === 'poItem' ? [c,
      { key: 'currentApprover', label: 'Waiting on', type: 'string' },
      { key: 'source', label: 'Created in', type: 'string' },
      { key: 'coupaPo', label: 'Coupa PO', type: 'string' },
    ] : [c]));
  const columns = [...atMaxCols, ...base3, ...measureCols];
  const measureSelect = (measure === 'value' ? ''
    : `, ${t.alias}.${mIdr} AS "measureIdr", ${t.alias}.${mUsd} AS "measureUsd"`)
    + (payload.atMax ? `, ${AT_MAX[payload.atMax].expr(t.alias)} AS "atMaxValue"` : '')
    + (prAppr ? `, (${t.alias}.release_final_date - ${t.alias}.requisition_date) AS "prApprovalDays"` : '')
    + (queue && payload.grain === 'pr_item'
      ? `, (SELECT _q.pic_release FROM core.fact_pr_release _q
           WHERE _q.dataset_version_id = ${t.alias}.dataset_version_id AND _q.pr_no = ${t.alias}.pr_no
             AND _q.pr_item = ${t.alias}.pr_item AND _q.approve_date IS NULL
           ORDER BY _q.rel_seq LIMIT 1) AS "currentApprover"` : '')
    + (queue && payload.grain === 'po_line'
      ? `, (SELECT _q.pic_release FROM core.fact_po_release _q
           WHERE _q.dataset_version_id = ${t.alias}.dataset_version_id AND _q.po_no = ${t.alias}.po_no
             AND _q.approve_date IS NULL
           ORDER BY _q.rel_seq LIMIT 1) AS "currentApprover",
         CASE WHEN EXISTS (SELECT 1 FROM ops.coupa_po_line _c WHERE _c.sap_po_no = ${t.alias}.po_no)
              THEN 'Coupa → SAP' ELSE 'SAP' END AS "source",
         (SELECT min(_c.po_number) FROM ops.coupa_po_line _c WHERE _c.sap_po_no = ${t.alias}.po_no) AS "coupaPo"` : '')
    + (delivery
      ? `, CASE WHEN ${t.alias}.vendor_code LIKE 'LN%' THEN 'Local'
                WHEN ${t.alias}.vendor_code LIKE 'IN%' THEN 'Import' END AS "vendorType",
         ${t.alias}.delivery_date AS "plannedDelivery",
         ${t.alias}.delivery_vs_promise_days AS "grVsPlanDays",
         ${t.alias}.delivery_days AS "releaseToGrDays",
         (${t.alias}.receipt_date - (SELECT _pr.requisition_date FROM core.fact_pr_item _pr
            WHERE _pr.dataset_version_id = ${t.alias}.dataset_version_id
              AND _pr.pr_no = ${t.alias}.pr_no AND _pr.pr_item = ${t.alias}.pr_item)) AS "prToGrDays"`
      : '');

  // Detail columns the reader added (27 Nov 2026), from the row's Detail row.
  const lineGrain = payload.grain === 'pr_item' || payload.grain === 'po_line' ? payload.grain : null;
  const extra = lineGrain ? detailLateral(extraKeys, detailMatch(lineGrain, t.alias)) : null;

  const sortCol = sort
    ? columns.find((c) => c.key === sort.key) ?? extra?.columns.find((c) => c.key === sort.key)
    : undefined;
  const orderBy = sortCol
    ? `"${sortCol.key}" ${sort!.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, ${t.order}`
    : t.order;
  const pageParams = [...params, limit, offset];
  let rows: Record<string, unknown>[];
  const sortByDetail = sortCol !== undefined && lineGrain !== null && sortCol.key.startsWith('dt_');
  if (!sortByDetail) {
    rows = await query<Record<string, unknown>>(
      `SELECT ${SELECTS[payload.grain]}${measureSelect}${extra ? `, ${extra.select}` : ''}
         FROM ${t.table} ${t.alias} ${PAGE_JOINS[payload.grain] ?? ''} ${extra?.join ?? ''}
        WHERE ${whereSql} ORDER BY ${orderBy}
        LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams,
    );
  } else {
    // Sorted by a Detail column (27 Nov 2026): order the population by that ONE
    // column first, then fetch every column for the page's rows only. One
    // lateral over the whole drill instead of one per column chosen - a
    // 31k-line drill sorted with five Detail columns took 6 s in one pass.
    const sortLat = detailLateral([sortCol!.key], detailMatch(lineGrain!, t.alias))!;
    const ids = await query<{ id: string }>(
      `SELECT ${t.id} AS id
         FROM ${t.table} ${t.alias} ${sortLat.join}
        WHERE ${whereSql} ORDER BY ${sortLat.select} ${sort!.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, ${t.order}
        LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams,
    );
    const idParams = [...params, ids.map((x) => x.id)];
    const got = await query<Record<string, unknown>>(
      `SELECT ${t.id} AS "_id", ${SELECTS[payload.grain]}${measureSelect}${extra ? `, ${extra.select}` : ''}
         FROM ${t.table} ${t.alias} ${PAGE_JOINS[payload.grain] ?? ''} ${extra?.join ?? ''}
        WHERE ${whereSql} AND ${t.id} = ANY($${idParams.length}::text[])`,
      idParams,
    );
    const pos = new Map(ids.map((x, i) => [x.id, i]));
    rows = got
      .sort((a, b) => (pos.get(String(a['_id'])) ?? 0) - (pos.get(String(b['_id'])) ?? 0))
      .map(({ _id: _drop, ...rest }) => rest);
  }

  // Row flags drive the UI markers: STO, token price, release-exempt, dangling.
  const decorated = rows.map((r) => {
    const flags: string[] = [];
    if (r['_sto']) flags.push('sto');
    if (r['_token']) flags.push('tokenPrice');
    if (r['_exempt']) flags.push('releaseExempt');
    if (r['_link'] === 'dangling') flags.push('danglingLink');
    if (payload.grain === 'po_line' && r['_link'] === null) flags.push('directPo');
    if (r['_wbs'] === 'violation') flags.push('wbsViolation');
    for (const k of ['_sto', '_token', '_exempt', '_link', '_wbs']) delete r[k];
    return { ...r, flags };
  });

  const note =
    payload.grain === 'po_line' && payload.filters['directPo']
      ? 'direct POs (no PR link)'
      : payload.scope.length === 0
        ? 'no rows are within your data scope'
        : null;

  return {
    label: payload.label ?? describeFilters(payload),
    grain: payload.grain,
    datasetVersionId: payload.v,
    totalCount: total,
    note,
    columns,
    ...(lineGrain ? { extraColumns: detailCatalog() } : {}),
    rows: decorated,
    nextCursor: offset + rows.length < total ? String(offset + rows.length) : null,
    totals,
    // Detail rows are PR×PO grain; only pr/po drills translate meaningfully.
    detailHandoff:
      payload.grain === 'po_line' || payload.grain === 'pr_item'
        ? detailHandoffFor(payload.filters ?? {})
        : null,
  };
}

const PURCH_GROUP_VIEW_COLUMNS: DrillPage['columns'] = [
  { key: 'purchGroup', label: 'Purchasing Group', type: 'string' },
  { key: 'purchGroupName', label: 'Name', type: 'string' },
  { key: 'poCount', label: 'No. of PO', type: 'int' },
  { key: 'poLines', label: 'PO lines', type: 'int' },
  { key: 'valueIdr', label: 'PO Amount (IDR)', type: 'money', currency: 'IDR' },
  { key: 'valueUsd', label: 'PO Amount (USD)', type: 'money', currency: 'USD' },
  { key: 'sharePct', label: 'Share of amount', type: 'pct' },
  { key: 'cumPct', label: 'Cumulative share', type: 'pct' },
];

/**
 * The drill population summarised per purchasing group (DrillView).
 *
 * Same WHERE as the line drill, so the desks listed are exactly the desks the
 * figure counted. Amounts are net_order_value_idr - every line in rupiah at the
 * dataset's rate - because that is what the desk KPIs rank by; USD follows the
 * strict rule (blank for a desk with an unrated line). Share and cumulative
 * share are of the rows listed, ranked by IDR amount, so "Cumulative share"
 * reads directly against the 80% cut.
 */
async function executePurchGroupView(
  payload: TokenPayload,
  whereSql: string,
  params: unknown[],
  limit: number,
  offset: number,
  sort: { key: string; dir: 'asc' | 'desc' } | null,
): Promise<DrillPage> {
  if (payload.grain !== 'po_line') throw new Error('by_purch_group needs the po_line grain');
  const ps = [...params];
  const top = typeof payload.topShare === 'number' && payload.topShare > 0 && payload.topShare < 1
    ? payload.topShare : null;
  let topSql = '';
  if (top !== null) {
    ps.push(top * 100);
    topSql = `WHERE r.cum_prev < $${ps.length}`;
  }
  const base = `
    WITH g AS (
      SELECT COALESCE(NULLIF(btrim(f.purch_group), ''), '(none)') AS grp,
             count(DISTINCT f.po_no)::int AS po_count,
             count(*)::int AS po_lines,
             sum(f.net_order_value_idr) AS value_idr,
             sum(f.net_order_value_usd) AS value_usd,
             count(*) FILTER (WHERE f.net_order_value IS NOT NULL
                                AND f.net_order_value_usd IS NULL)::int AS unrated
        FROM core.fact_po_line f WHERE ${whereSql}
       GROUP BY 1
    ), r AS (
      SELECT g.*,
             100.0 * g.value_idr / NULLIF(sum(g.value_idr) OVER (), 0) AS share,
             100.0 * sum(g.value_idr) OVER (ORDER BY g.value_idr DESC NULLS LAST, g.grp
                                            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
                   / NULLIF(sum(g.value_idr) OVER (), 0) AS cum,
             COALESCE(100.0 * sum(g.value_idr) OVER (ORDER BY g.value_idr DESC NULLS LAST, g.grp
                                            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
                   / NULLIF(sum(g.value_idr) OVER (), 0), 0) AS cum_prev
        FROM g
    ), k AS (SELECT r.* FROM r ${topSql})`;

  const tot = await queryOne<{ n: number; idr: number | null; usd: number | null; unrated: number }>(
    `${base} SELECT count(*)::int AS n, sum(value_idr) AS idr, sum(value_usd) AS usd,
                    COALESCE(sum(unrated), 0)::int AS unrated FROM k`,
    ps,
  );
  const total = tot?.n ?? 0;

  const sortCol = sort ? PURCH_GROUP_VIEW_COLUMNS.find((c) => c.key === sort.key) : undefined;
  const orderBy = sortCol
    ? `"${sortCol.key}" ${sort!.dir === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, "purchGroup"`
    : `"valueIdr" DESC NULLS LAST, "purchGroup"`;
  const pageParams = [...ps, limit, offset];
  const rows = await query<Record<string, unknown>>(
    `${base}
     SELECT k.grp AS "purchGroup",
            pg.description AS "purchGroupName",
            k.po_count AS "poCount", k.po_lines AS "poLines",
            k.value_idr AS "valueIdr",
            CASE WHEN k.unrated = 0 THEN k.value_usd END AS "valueUsd",
            k.share AS "sharePct", k.cum AS "cumPct"
       FROM k LEFT JOIN core.dim_purch_group pg ON pg.code = k.grp
      ORDER BY ${orderBy}
      LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams,
  );

  return {
    label: payload.label ?? describeFilters(payload),
    grain: payload.grain,
    view: 'by_purch_group',
    datasetVersionId: payload.v,
    totalCount: total,
    note: payload.scope.length === 0 ? 'no rows are within your data scope' : null,
    columns: PURCH_GROUP_VIEW_COLUMNS,
    rows: rows.map((r) => ({ ...r, flags: [] })),
    nextCursor: offset + rows.length < total ? String(offset + rows.length) : null,
    totals: tot
      ? {
          idrSum: tot.idr === null ? null : Number(tot.idr),
          usdSum: tot.unrated > 0 || tot.usd === null ? null : Number(tot.usd),
          usdComplete: tot.unrated === 0,
        }
      : null,
    detailHandoff: detailHandoffFor(payload.filters ?? {}),
  };
}

function describeFilters(payload: DrillPredicate): string {
  const parts = Object.entries(payload.filters ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  return parts.length > 0 ? `${payload.grain}: ${parts.join(', ')}` : payload.grain;
}
