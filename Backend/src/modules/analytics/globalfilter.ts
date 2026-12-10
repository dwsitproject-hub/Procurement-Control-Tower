/**
 * Global filters — v1's gms('co') / gms('mo') / gms('pl') controls.
 *
 * The mart precomputes the unfiltered slice at ('*','*','*'). Precomputing every
 * combination is not viable — 24 plants x 7 months x 53 KPIs x 34 charts explodes
 * — so a filtered request recomputes live from the facts using the SAME spec SQL
 * that produced the precomputed value.
 *
 * That reuse is the point: one definition serves both paths, so a filtered figure
 * and an unfiltered one can never be computed by two different pieces of SQL.
 */

import { prSpendCategoryMatchSql } from '@pct/rules';
import { parseVendorType, vendorTypePredicate, type VendorType } from './vendortype.js';
import { parseSegment, segmentSql, type Segment } from './segment.js';

export interface GlobalFilter {
  companyCode?: string[];
  plant?: string[];
  purchOrg?: string[];
  /** 'YYYY-MM' against the grain's primary date. */
  monthKey?: string[];
  /**
   * 'YYYY' against the SAME date as monthKey. Its own dimension rather than a
   * shorthand for twelve month keys: the Month options come from order dates,
   * so a requisition raised in a month no order was dated in would fall
   * outside a year expanded into months. Year AND Month together intersect,
   * like every other pair of dimensions.
   */
  year?: string[];
  /** v1's per-page "Show: All | Open Only | Complete (GR)" toggle (G2.2). */
  scope?: 'open' | 'complete';

  // ── Executive Summary dimensions (022) ──
  //
  // These exist so a figure on that page can be opened into the Overview
  // structure with the SAME slice applied — clicking METHANOL shows the whole
  // Overview filtered to METHANOL rather than a bare line list.

  /** core.fact_po_line.spend_category (020). */
  spendCategory?: string[];
  /** core.fact_po_line.size_band ordinal key, '1'..'7' (020). */
  sizeBand?: string[];
  /**
   * The Executive Summary's Open/Closed split: true = status 'Delivered'
   * (Closed), false = everything else (Open).
   *
   * DELIBERATELY NOT `scope`. That toggle's 'open' means OPEN_STATUSES, which
   * omits 'Fully Reversed' — so scope='open' and "not Delivered" disagree by 17
   * lines in the current data. Small, but the two would then be two different
   * definitions of the same word on one screen, and a chart series and the drill
   * behind it would not tie out. One extra field is cheaper than that.
   */
  delivered?: boolean;
  /**
   * Who RAISED the order: 'HO', 'Unit' (Site) or '(unmapped)', from created_by
   * through the business file - the Manage by HO or Site panel's bands. Added
   * 16 Nov 2026: a click on that panel used to carry the month only, so a panel
   * titled "HO - Jan 2026" showed HO and Site together.
   */
  managedBy?: string[];
  /**
   * Local (vendor code LN...) or Import (IN...) - vendortype.ts. Added 21 Nov
   * 2026 for the Delivery page. A property of the ORDER's vendor: a requisition
   * matches through its PO lines, a goods receipt through its PO line.
   */
  vendorType?: VendorType;
  /** All / Procurement / Project (segment.ts, 10 Dec 2026). */
  segment?: Segment;
}

/** The status set v1 (and the drill `open` filter) treat as open. */
export const OPEN_STATUSES = [
  'Unapproved PR', 'PR Approved-No PO', 'PO-Not Approved', 'HOLD PO', 'PO-No GR', 'Partially Delivered',
];

export function isEmptyFilter(f: GlobalFilter): boolean {
  return (
    (f.companyCode?.length ?? 0) === 0 &&
    (f.plant?.length ?? 0) === 0 &&
    (f.purchOrg?.length ?? 0) === 0 &&
    (f.monthKey?.length ?? 0) === 0 &&
    (f.year?.length ?? 0) === 0 &&
    (f.spendCategory?.length ?? 0) === 0 &&
    (f.sizeBand?.length ?? 0) === 0 &&
    f.delivered === undefined &&
    (f.managedBy?.length ?? 0) === 0 &&
    f.vendorType === undefined &&
    f.segment === undefined &&
    f.scope === undefined
  );
}

/**
 * The fact table a clause filters. The two release tables were added 7 Oct
 * 2026: the KPIs and charts that read them used to be filtered as if they were
 * order lines, and failed ("column document_date does not exist") or reported
 * themselves unfilterable the moment any filter - now including the default
 * Year - was on.
 */
export type FactKind = 'pr_item' | 'po_line' | 'gr_posting' | 'pr_release' | 'po_release';

/**
 * The date a Month or Year filter applies to, per table. null: the table's own
 * date is the wrong one, and the filter reaches the requisition (datePredicate).
 */
const MONTH_COL: Record<FactKind, string | null> = {
  pr_item: 'requisition_date',
  po_line: 'document_date',
  gr_posting: 'posting_date',
  // A PR release step's only date is its APPROVAL date, which a pending step
  // does not have: filtered on it, every pending approval vanished under the
  // default Year filter. Release steps are filtered by the year/month their
  // requisition was raised, as the joined approval specs already are.
  pr_release: null,
  po_release: 'po_date',
};

/**
 * `to_char(<the table's filter date>, <fmt>) = ANY(<placeholder>)`. Shared with
 * the drill compiler (monthKeyIn / yearIn), for the reason dimPredicate is.
 */
export function datePredicate(
  kind: FactKind, alias: string, fmt: 'YYYY-MM' | 'YYYY', placeholder: string,
): string {
  const col = MONTH_COL[kind];
  if (col !== null) return `to_char(${alias}${col}, '${fmt}') = ANY(${placeholder})`;
  const outer = alias !== '' ? alias : `${TABLE_OF[kind]}.`;
  return `EXISTS (SELECT 1 FROM core.fact_pr_item _gq
                   WHERE _gq.dataset_version_id = ${outer}dataset_version_id
                     AND _gq.pr_no = ${outer}pr_no AND _gq.pr_item = ${outer}pr_item
                     AND to_char(_gq.requisition_date, '${fmt}') = ANY(${placeholder}))`;
}

const TABLE_OF: Record<FactKind, string> = {
  pr_item: 'core.fact_pr_item',
  po_line: 'core.fact_po_line',
  gr_posting: 'core.fact_gr_posting',
  pr_release: 'core.fact_pr_release',
  po_release: 'core.fact_po_release',
};

type Dim = 'company' | 'plant' | 'purchOrg';
const DIM_SQL: Record<Dim, string> = { company: 'company_code', plant: 'plant', purchOrg: 'purch_org' };

/**
 * Where each table keeps company, plant and purchasing org. false: the table
 * does not carry it, and the predicate reaches the ORDER LINE the row belongs
 * to - a receipt's purchasing org is its order's, a PO release's plant is its
 * order's lines'.
 */
const HAS_DIM: Record<FactKind, Record<Dim, boolean>> = {
  pr_item:    { company: true, plant: true,  purchOrg: true },
  po_line:    { company: true, plant: true,  purchOrg: true },
  gr_posting: { company: true, plant: true,  purchOrg: false },
  pr_release: { company: true, plant: true,  purchOrg: true },
  po_release: { company: true, plant: false, purchOrg: true },
};

/**
 * `<dim> = ANY(<placeholder>)` on one table, as SQL. Shared with the drill
 * compiler (drill.ts companyCodeIn / plantIn / purchOrgIn): a figure and the
 * rows behind it must be filtered by the SAME expression or the sweep's
 * card-equals-drill check cannot hold.
 *
 * `alias` ends with a dot ('pol.') or is '' for an unaliased single table.
 */
export function dimPredicate(kind: FactKind, dim: Dim, alias: string, placeholder: string): string {
  const col = DIM_SQL[dim];
  if (HAS_DIM[kind][dim]) return `${alias}${col} = ANY(${placeholder})`;
  const outer = alias !== '' ? alias : `${TABLE_OF[kind]}.`;
  const lineMatch = kind === 'gr_posting'
    ? `_gd.po_no = ${outer}po_no AND _gd.po_item = ${outer}po_item`
    : `_gd.po_no = ${outer}po_no`;
  return `EXISTS (SELECT 1 FROM core.fact_po_line _gd
                   WHERE _gd.dataset_version_id = ${outer}dataset_version_id
                     AND ${lineMatch} AND _gd.${col} = ANY(${placeholder}))`;
}

/**
 * `<the order's creator is in one of these HO/Site bands>`, as SQL. One
 * definition for the filter and the drill (createdByHoUnitIn), and the same
 * min(ho_unit) lookup the exec_ho_site chart buckets by, so a figure under
 * this filter and the rows behind it cannot disagree. A creator who is not in
 * the business file is the band '(unmapped)', as on the panel.
 *
 * `t` is the PO-line alias with its trailing dot ('pol.', '_xs.') or ''.
 */
export function managedBySql(t: string, placeholder: string): string {
  return `COALESCE((SELECT min(hu_.ho_unit) FROM core.dim_user_purch_org hu_
                     WHERE hu_.user_id = ${t}created_by), '(unmapped)') = ANY(${placeholder})`;
}

export interface Clause {
  /** Begins with ' AND ' when non-empty, so it can be appended directly. */
  sql: string;
  params: unknown[];
}

/**
 * Build the extra WHERE fragment.
 *
 * `alias` must end with a dot ('pol.') for specs that join two fact tables, and be
 * empty for single-table specs. An unqualified column in a joined query is an
 * ambiguous-column error, so this is explicit rather than inferred.
 *
 * `startIndex` is the next free positional parameter — the spec SQL already uses
 * $1 for the dataset version.
 */
export function buildFilterClause(
  f: GlobalFilter,
  kind: FactKind,
  alias: string,
  startIndex: number,
): Clause {
  const parts: string[] = [];
  const params: unknown[] = [];
  let n = startIndex;

  const add = (dim: Dim, vals: string[] | undefined) => {
    if (!vals || vals.length === 0) return;
    params.push(vals);
    parts.push(dimPredicate(kind, dim, alias, `$${n}`));
    n += 1;
  };

  add('company', f.companyCode);
  add('plant', f.plant);
  add('purchOrg', f.purchOrg);

  /** The Executive Summary dimensions and the scope toggle mean nothing on these. */
  const lifecycleless = kind === 'gr_posting' || kind === 'pr_release' || kind === 'po_release';

  if (f.monthKey && f.monthKey.length > 0) {
    params.push(f.monthKey);
    parts.push(datePredicate(kind, alias, 'YYYY-MM', `$${n}`));
    n += 1;
  }

  if (f.year && f.year.length > 0) {
    params.push(f.year);
    parts.push(datePredicate(kind, alias, 'YYYY', `$${n}`));
    n += 1;
  }

  /**
   * The Executive Summary dimensions live on the PO line. On the PR grain they
   * are resolved through the linked PO lines — the same device `scope` already
   * uses below, and for the same reason: a requisition has no order value of
   * its own, but "requisitions that became METHANOL orders" is a meaningful and
   * answerable question.
   *
   * SPEND CATEGORY no longer uses this device; see below. A requisition does
   * have a category of its own, through its material, and dropping the ones
   * that never reached an order made 42% of an open backlog disappear from
   * every requisition-grain figure.
   *
   * On the GR grain they throw, so the caller reports the figure as unfilterable
   * rather than quietly returning an unfiltered number.
   */
  const poScoped = (predicate: (t: string) => string) => {
    if (lifecycleless) {
      throw new Error(`Executive Summary filters do not apply to ${kind}`);
    }
    if (kind === 'pr_item') {
      const outer = alias !== '' ? alias : 'core.fact_pr_item.';
      parts.push(
        `EXISTS (SELECT 1 FROM core.fact_po_line _xs
                  WHERE _xs.dataset_version_id = ${outer}dataset_version_id
                    AND _xs.pr_no = ${outer}pr_no AND _xs.pr_item = ${outer}pr_item
                    AND ${predicate('_xs.')})`,
      );
    } else {
      parts.push(predicate(alias));
    }
  };

  if (f.spendCategory && f.spendCategory.length > 0) {
    params.push(f.spendCategory);
    const i = n;
    if (lifecycleless) {
      throw new Error(`Executive Summary filters do not apply to ${kind}`);
    }
    if (kind === 'pr_item') {
      // The order's category, falling back to the requisition's own material -
      // the definition core.v_detail.spend_category carries, written once in
      // @pct/rules and called by the drill compiler too.
      const outer = alias !== '' ? alias : 'core.fact_pr_item.';
      parts.push(prSpendCategoryMatchSql(outer, `$${i}`));
    } else {
      parts.push(`${alias}spend_category = ANY($${i})`);
    }
    n += 1;
  }

  if (f.sizeBand && f.sizeBand.length > 0) {
    params.push(f.sizeBand);
    const i = n;
    poScoped((t) => `${t}size_band = ANY($${i})`);
    n += 1;
  }

  if (f.managedBy && f.managedBy.length > 0) {
    params.push(f.managedBy);
    const i = n;
    // A property of the ORDER (its creator), so PO-scoped like size band.
    poScoped((t) => managedBySql(t, `$${i}`));
    n += 1;
  }

  if (f.vendorType !== undefined) {
    // The vendor lives on the PO line. Unlike the Executive Summary dimensions a
    // goods receipt DOES have one - through the line it was posted against - so
    // the GR grain is resolved rather than refused; the release tables are not.
    const pred = (t: string) => vendorTypePredicate(`${t}vendor_code`, f.vendorType!);
    if (kind === 'gr_posting') {
      const outer = alias !== '' ? alias : 'core.fact_gr_posting.';
      parts.push(
        `EXISTS (SELECT 1 FROM core.fact_po_line _vt
                  WHERE _vt.dataset_version_id = ${outer}dataset_version_id
                    AND _vt.po_no = ${outer}po_no AND _vt.po_item = ${outer}po_item
                    AND ${pred('_vt.')})`,
      );
    } else {
      poScoped(pred);
    }
  }

  if (f.segment !== undefined) {
    // Every grain resolves it (segment.ts); no parameter - the org list is a
    // rule read in SQL, and the segment a validated keyword.
    parts.push(segmentSql(kind, alias, f.segment));
  }

  if (f.delivered !== undefined) {
    // Written as an explicit comparison rather than parameterised: the value is a
    // boolean the parser already validated, so there is nothing user-supplied to
    // bind, and the SQL reads as the rule it implements.
    const op = f.delivered ? '=' : '<>';
    poScoped((t) => `${t}status ${op} 'Delivered'`);
  }

  if (f.scope !== undefined) {
    // GR postings carry no lifecycle status; a spec on that grain cannot be
    // scoped honestly — the caller reports it unavailable instead.
    if (lifecycleless) {
      throw new Error(`scope filter does not apply to ${kind}`);
    }
    if (kind === 'pr_item') {
      // A converted PR item's own status stays 'PO-No GR' forever — the PR
      // fact does not track delivery. Open/complete therefore consult the
      // linked PO lines. The outer table must be named explicitly: inside
      // EXISTS an unqualified column would bind to the inner alias.
      const outer = alias !== '' ? alias : 'core.fact_pr_item.';
      if (f.scope === 'open') {
        parts.push(
          `(${outer}status IN ('Unapproved PR','PR Approved-No PO')
            OR EXISTS (SELECT 1 FROM core.fact_po_line _pl
                        WHERE _pl.dataset_version_id = ${outer}dataset_version_id
                          AND _pl.pr_no = ${outer}pr_no AND _pl.pr_item = ${outer}pr_item
                          AND _pl.status IN ('PO-Not Approved','HOLD PO','PO-No GR','Partially Delivered')))`,
        );
      } else {
        parts.push(
          `EXISTS (SELECT 1 FROM core.fact_po_line _pl
                    WHERE _pl.dataset_version_id = ${outer}dataset_version_id
                      AND _pl.pr_no = ${outer}pr_no AND _pl.pr_item = ${outer}pr_item
                      AND _pl.status = 'Delivered')`,
        );
      }
    } else if (f.scope === 'open') {
      params.push(OPEN_STATUSES);
      parts.push(`${alias}status = ANY($${n})`);
      n += 1;
    } else {
      params.push('Delivered');
      parts.push(`${alias}status = $${n}`);
      n += 1;
    }
  }

  return { sql: parts.length === 0 ? '' : ` AND ${parts.join(' AND ')}`, params };
}

/**
 * Inject the clause into a spec's SQL.
 *
 * Every spec anchors on `dataset_version_id = $1`, and exactly ONE anchor gets
 * the clause — a joined spec correlates its second table on
 * `b.dataset_version_id = a.dataset_version_id`, never on `$1`, so filtering the
 * driving table carries the whole query.
 *
 * A SECOND literal `= $1` is therefore not a correlated join but an independent
 * scan of the facts, and the two halves would then disagree: one filtered, one
 * not. Such a spec must say which scan the clause belongs to by marking it (the
 * F-marker below), and this refuses to guess if it does not — the caller then
 * reports the figure as unfilterable, which is recoverable, where a
 * half-filtered number is not.
 */
export function injectFilter(sql: string, clause: Clause): string {
  if (clause.sql === '') return sql;
  // The marker also covers the case where the FIRST anchor is not the driving
  // table at all (e.g. a scalar subquery in the SELECT list) — without it the
  // filter would silently land on the wrong one.
  const mark = sql.indexOf('/*F*/');
  if (mark >= 0) return sql.slice(0, mark) + clause.sql + sql.slice(mark);
  const anchor = 'dataset_version_id = $1';
  const at = sql.indexOf(anchor);
  if (at < 0) {
    throw new Error('spec SQL has no dataset_version_id = $1 anchor to filter on');
  }
  if (sql.indexOf(anchor, at + anchor.length) >= 0) {
    throw new Error(
      'spec SQL scans the facts at $1 more than once and has no /*F*/ marker; '
      + 'filtering only the first scan would half-filter the figure',
    );
  }
  return sql.slice(0, at + anchor.length) + clause.sql + sql.slice(at + anchor.length);
}

/**
 * Merge the global filters into a drill predicate so a drill opened from a
 * filtered figure returns the filtered rows. Without this the card would show
 * one number and its drill another — the exact class of defect the predicate
 * design exists to prevent.
 */
export function mergeIntoPredicate(
  predicate: Record<string, unknown> | null,
  f: GlobalFilter,
): Record<string, unknown> | null {
  if (predicate === null || isEmptyFilter(f)) return predicate;

  const filters = { ...((predicate['filters'] as Record<string, unknown>) ?? {}) };

  // Single values use the scalar compiler; multiples use the ANY() form.
  if (f.companyCode?.length) {
    filters['companyCodeIn'] = f.companyCode;
  }
  if (f.plant?.length) {
    filters['plantIn'] = f.plant;
  }
  if (f.purchOrg?.length) {
    filters['purchOrgIn'] = f.purchOrg;
  }
  if (f.monthKey?.length) {
    filters['monthKeyIn'] = f.monthKey;
  }
  if (f.year?.length) {
    filters['yearIn'] = f.year;
  }
  if (f.scope === 'open') {
    filters['scopeOpen'] = true;
  } else if (f.scope === 'complete') {
    filters['scopeComplete'] = true;
  }

  // The Executive Summary dimensions (022). Omitting them here was a real
  // defect: a chart recomputed under spendCategory= or sizeBand= was correct,
  // but the drill token minted for each of its points did not carry the
  // constraint, so opening a point returned the unfiltered population. Every
  // dimension buildFilterClause understands must appear here too, or the
  // chart-equals-drill guarantee holds only for the dimensions someone
  // remembered.
  if (f.spendCategory?.length) {
    filters['spendCategoryIn'] = f.spendCategory;
  }
  if (f.sizeBand?.length) {
    filters['sizeBandIn'] = f.sizeBand;
  }
  if (f.managedBy?.length) {
    filters['createdByHoUnitIn'] = f.managedBy;
  }
  if (f.vendorType !== undefined) {
    filters['vendorType'] = f.vendorType;
  }
  if (f.segment !== undefined) {
    filters['segment'] = f.segment;
  }
  if (f.delivered !== undefined) {
    // A DISTINCT key from the `delivered` a chart series sets for itself:
    // `filters` is an object, so reusing the key would overwrite the spec's
    // value instead of ANDing with it, and an Open series under a Closed filter
    // would drill to rows its own bar reports as zero.
    filters[f.delivered ? 'lifecycleClosed' : 'lifecycleOpen'] = true;
  }

  return { ...predicate, filters };
}

/** Parse global filters off a query string, rejecting nothing silently. */
export function parseGlobalFilter(q: Record<string, unknown>): GlobalFilter {
  const list = (name: string): string[] | undefined => {
    const raw = q[name];
    if (raw === undefined) return undefined;
    const arr = Array.isArray(raw) ? raw.map(String) : String(raw).split(',');
    const cleaned = arr.map((x) => x.trim()).filter((x) => x !== '');
    return cleaned.length > 0 ? cleaned : undefined;
  };
  const rawScope = q['scope'] === undefined ? undefined : String(q['scope']);
  // 'open' | 'closed' on the wire, because that is what the page calls them.
  const rawLifecycle = q['lifecycle'] === undefined ? undefined : String(q['lifecycle']);
  return {
    companyCode: list('company'),
    plant: list('plant'),
    purchOrg: list('purchOrg'),
    monthKey: list('monthKey'),
    // Four digits only: anything else would match nothing and look like an
    // empty year rather than a malformed link.
    year: list('year')?.filter((y) => /^\d{4}$/.test(y)),
    scope: rawScope === 'open' || rawScope === 'complete' ? rawScope : undefined,
    spendCategory: list('spendCategory'),
    sizeBand: list('sizeBand'),
    delivered: rawLifecycle === 'closed' ? true : rawLifecycle === 'open' ? false : undefined,
    managedBy: list('managedBy'),
    vendorType: parseVendorType(q['vendorType']) ?? undefined,
    segment: parseSegment(q['segment']) ?? undefined,
  };
}

/** Echoed back on every response so the client can never guess what was applied. */
export function describeFilter(f: GlobalFilter): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (f.companyCode?.length) out['company'] = f.companyCode;
  if (f.plant?.length) out['plant'] = f.plant;
  if (f.purchOrg?.length) out['purchOrg'] = f.purchOrg;
  if (f.monthKey?.length) out['monthKey'] = f.monthKey;
  if (f.year?.length) out['year'] = f.year;
  if (f.scope) out['scope'] = f.scope;
  if (f.spendCategory?.length) out['spendCategory'] = f.spendCategory;
  if (f.sizeBand?.length) out['sizeBand'] = f.sizeBand;
  if (f.delivered !== undefined) out['lifecycle'] = f.delivered ? 'closed' : 'open';
  if (f.managedBy?.length) out['managedBy'] = f.managedBy;
  if (f.vendorType) out['vendorType'] = f.vendorType;
  if (f.segment) out['segment'] = f.segment;
  return out;
}
