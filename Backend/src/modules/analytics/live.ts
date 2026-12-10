/**
 * Live (filtered) KPI and chart computation — W2.
 *
 * Runs the SAME spec SQL the mart precomputes, with the global filter injected.
 * The precomputed path is untouched: an unfiltered request never reaches this
 * module, so a bug here cannot affect the default dashboard.
 */

import { pool } from '../../db/client.js';
import { PARITY_KPIS, PARITY_CHARTS, SHARED_BASE_SQL } from './mart_parity.js';
import { CYCLE_KPI_IDS, INLINE_KPI_IDS, cycleKpis, inlineKpis } from './mart.js';
import { memo } from './cache.js';
import { loadRuleSnapshot } from '../admin/rules.js';
import {
  buildFilterClause, injectFilter, mergeIntoPredicate, type FactKind, type GlobalFilter,
} from './globalfilter.js';

export interface LiveKpi {
  kpiId: string;
  status: 'ok' | 'unavailable' | 'insufficient_sample' | 'disabled';
  value: number | null;
  numerator: number | null;
  denominator: number | null;
  sampleSize: number | null;
  unit: string;
  currencyBasis: string | null;
  severity: string | null;
  statusReason: string | null;
  detail: Record<string, unknown> | null;
  drillPredicate: Record<string, unknown> | null;
}

/**
 * Which fact table a spec drives from, and the alias its columns need.
 *
 * Derived from the spec's own drill grain where possible. The joined specs are
 * listed explicitly because an unqualified column would be ambiguous.
 */
/**
 * Charts that UNION two grains (PR stages + PO stages). One clause cannot
 * filter both halves honestly; each half gets its own grain's clause injected
 * at its own dataset_version_id anchor.
 */
const MIXED_GRAIN_CHARTS = new Set(['aging_severity_by_stage']);

const JOINED_ALIAS: Record<string, { kind: FactKind; alias: string }> = {
  pr_po_price_variance: { kind: 'po_line', alias: 'pol.' },
  e2e_by_month: { kind: 'po_line', alias: 'pol.' },
  e2e_by_category: { kind: 'po_line', alias: 'pol.' },
  pr_plan_vs_gr: { kind: 'po_line', alias: 'pol.' },
  single_source_spend_idr: { kind: 'po_line', alias: 'p.' },
  urgent_po_before_pr: { kind: 'po_line', alias: 'pol.' },
  pr_approval_lead_time: { kind: 'pr_item', alias: 'i.' },
  // Joins fact_pr_release r to fact_pr_item i; both carry plant and
  // company_code, so an unqualified clause is an ambiguous-column error. The
  // requisition side is the right one to filter: it is where plant, company and
  // the month basis live.
  worst_approver_gap: { kind: 'pr_item', alias: 'i.' },
};

function targetOf(id: string, grain: string | undefined): { kind: FactKind; alias: string } {
  const joined = JOINED_ALIAS[id];
  if (joined) return joined;
  const kind: FactKind =
    grain === 'pr_item' || grain === 'gr_posting' || grain === 'pr_release' || grain === 'po_release'
      ? grain : 'po_line';
  return { kind, alias: '' };
}

function severityOf(
  value: number | null,
  high?: { warn: number; crit: number },
  low?: { warn: number; crit: number },
): string | null {
  if (value === null) return null;
  if (high) return value >= high.crit ? 'critical' : value >= high.warn ? 'warning' : 'good';
  if (low) return value <= low.crit ? 'critical' : value <= low.warn ? 'warning' : 'good';
  return 'neutral';
}

/**
 * How many of one request's KPI queries run at once (24 Nov 2026). The pool
 * holds DB_POOL_MAX (10) connections shared by every user; four leaves room
 * for the charts the same page asks for in parallel.
 */
const KPI_CONCURRENCY = 4;

/** Run fn over items with at most `limit` in flight, results in input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * The KPIs under a filter - only the ones asked for (24 Nov 2026, performance
 * pass).
 *
 * It computed all ~80 for every request, one query after another, although a
 * page asks for its own dozen: 1.8 s for another year, 8.7 s with Vendor Type,
 * on every page, for any filter not yet cached. Now:
 *  - `wanted` (the page's ?ids) limits the work to those KPIs; null = all (the
 *    cache warm-up, the sweep).
 *  - Each KPI is cached on its own (memo per id and filter), and the two
 *    grouped builders (inlineKpis, cycleKpis) once per filter, so the warm-up
 *    still serves every page, and a page reuses what another page computed.
 *  - The queries run concurrently, KPI_CONCURRENCY at a time.
 */
export async function computeLiveKpis(
  versionId: number,
  filter: GlobalFilter,
  wanted: ReadonlySet<string> | null = null,
): Promise<LiveKpi[]> {
  const want = (id: string): boolean => wanted === null || wanted.has(id);
  const specs = PARITY_KPIS.filter((s) => want(s.id));
  const parity = mapLimit(specs, KPI_CONCURRENCY,
    (spec) => memo(versionId, ['kpi1', spec.id, filter], () => liveParityKpi(spec, versionId, filter)));

  /*
   * The cycle times and the inline counts: the mart's own functions with the
   * filter passed in. The sample floor is the rule in force, and a KPI a data
   * caveat disabled in the mart stays disabled here - a filter narrows a
   * population, it cannot make a caveated measure trustworthy.
   */
  const shared = async () => {
    const rules = await loadRuleSnapshot();
    const disabled = new Set((await pool.query<{ kpi_id: string }>(
      `SELECT kpi_id FROM mart.kpi_value WHERE dataset_version_id = $1 AND status = 'disabled'`,
      [versionId],
    )).rows.map((r) => r.kpi_id));
    const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
      (await pool.query<T>(sql, params)).rows;
    return { rules, disabled, q };
  };
  const inline = INLINE_KPI_IDS.some(want)
    ? memo(versionId, ['kpi-inline', filter], async () => {
      const s = await shared();
      return inlineKpis(s.q, versionId, s.rules, s.disabled, filter);
    })
    : Promise.resolve([]);
  const cycle = CYCLE_KPI_IDS.some(want)
    ? memo(versionId, ['kpi-cycle', filter], async () => {
      const s = await shared();
      return cycleKpis(s.q, versionId, Number(s.rules['kpi.min_sample'] ?? 30), s.disabled, filter);
    })
    : Promise.resolve([]);

  const [a, b, c] = await Promise.all([parity, inline, cycle]);
  return [...a, ...b, ...c] as LiveKpi[];
}

/** One parity KPI under the filter. */
async function liveParityKpi(
  spec: (typeof PARITY_KPIS)[number],
  versionId: number,
  filter: GlobalFilter,
): Promise<LiveKpi> {
    const grain = (spec.drill?.['grain'] as string | undefined) ?? 'po_line';
    const { kind, alias } = targetOf(spec.id, grain);

    let sql: string;
    let clause;
    try {
      // Both steps can refuse: the scope toggle has no meaning on the GR grain,
      // and a spec without an anchor cannot be filtered.
      clause = buildFilterClause(filter, kind, alias, 2);
      sql = injectFilter(spec.sql, clause);
    } catch {
      // A spec with no anchor cannot be filtered honestly, so it reports as
      // unavailable rather than silently returning the unfiltered number.
      return {
        kpiId: spec.id, status: 'unavailable', value: null, numerator: null, denominator: null,
        sampleSize: null, unit: spec.unit, currencyBasis: spec.currencyBasis ?? null,
        severity: null, statusReason: 'This figure cannot be filtered.', detail: null,
        drillPredicate: null,
      };
    }

    let row: Record<string, unknown> = {};
    try {
      const r = await pool.query(sql, [versionId, ...clause.params]);
      row = (r.rows[0] ?? {}) as Record<string, unknown>;
    } catch (err) {
      return {
        kpiId: spec.id, status: 'unavailable', value: null, numerator: null, denominator: null,
        sampleSize: null, unit: spec.unit, currencyBasis: spec.currencyBasis ?? null,
        severity: null,
        statusReason: `Could not compute under the active filter: ${
          err instanceof Error ? err.message.slice(0, 120) : 'unknown error'
        }`,
        detail: null, drillPredicate: null,
      };
    }

    const value =
      row['value'] === null || row['value'] === undefined || Number.isNaN(Number(row['value']))
        ? null
        : Number(row['value']);

    /**
     * Every extra column the spec returned, exactly as buildParityMart does for
     * the precomputed path.
     *
     * This used to be `spec.entityUnit ? { entityUnit } : null`, which threw the
     * rest away — including `value_idr`, the currency twin KpiCard reads. So
     * under ANY global filter, on ANY page, every money card lost its IDR figure
     * and fell back to USD captioned "IDR view unavailable (unrated period)"
     * while the very same card still said "all currencies rated". Two
     * contradictory statements on one card, and the toggle looked broken.
     *
     * It surfaced on the Executive Summary's focus panel because that panel is
     * ALWAYS filtered, so it never once showed rupiah — but the fault was in the
     * shared live path, not the panel.
     */
    const CORE_COLS = new Set(['value', 'numerator', 'denominator', 'sample']);
    const detail: Record<string, unknown> = spec.entityUnit ? { entityUnit: spec.entityUnit } : {};
    for (const [k, v] of Object.entries(row)) {
      if (CORE_COLS.has(k) || v === null || v === undefined) continue;
      detail[k] = Number.isNaN(Number(v)) ? v : Number(v);
    }

    return {
      kpiId: spec.id,
      status: value === null ? 'unavailable' : 'ok',
      value,
      numerator: row['numerator'] === null || row['numerator'] === undefined
        ? null : Number(row['numerator']),
      denominator: row['denominator'] === null || row['denominator'] === undefined
        ? null : Number(row['denominator']),
      sampleSize: row['sample'] === null || row['sample'] === undefined
        ? null : Number(row['sample']),
      unit: spec.unit,
      currencyBasis: spec.currencyBasis ?? null,
      severity: severityOf(value, spec.worseWhenHigh, spec.worseWhenLow),
      statusReason: value === null ? 'No qualifying rows under the active filter.' : null,
      detail: Object.keys(detail).length > 0 ? detail : null,
      // The drill must carry the same global filter, or the card and its drill
      // would disagree the moment a filter is applied.
      drillPredicate: mergeIntoPredicate(spec.drill, filter),
    };
}

export interface LiveChartPoint {
  bucketKey: string;
  bucketLabel: string;
  ordinal: number;
  value: number | null;
  rowCount: number;
  drillPredicate: Record<string, unknown>;
}

export interface LiveChart {
  chartId: string;
  seriesKey: string;
  seriesLabel: string;
  unit: string;
  points: LiveChartPoint[];
}

/**
 * Compute EVERY series of a chart under the filter.
 *
 * The single-spec version below was the only entry point, and it used find()
 * rather than filter() — so a filtered multi-series chart silently lost all but
 * its first series. Unfiltered the mart holds them all, so the panel looked
 * complete until someone touched the filter bar and half of it vanished with no
 * error. aging_by_priority, po_bracket_* and the Executive Summary's Open/Closed
 * splits were all affected.
 *
 * A series whose SQL legitimately returns nothing is DROPPED rather than
 * returned empty: under "Open only" there are no Delivered rows, and an empty
 * "Closed" series in the response would draw a legend entry for something that
 * cannot exist in that slice.
 */
export async function computeLiveChartSeries(
  versionId: number,
  chartId: string,
  filter: GlobalFilter,
): Promise<LiveChart[] | null> {
  const specs = PARITY_CHARTS.filter((c) => c.chartId === chartId);
  if (specs.length === 0) return null;
  const base = SHARED_BASE_SQL[chartId];
  if (base !== undefined && specs.every((s) => s.sql.startsWith(base))) {
    return computeSharedBaseChart(specs, base, versionId, filter);
  }

  // The series run concurrently (24 Nov 2026, performance pass): the PR flow
  // chart has a dozen, each re-reading the same requisitions, and one after
  // another they took up to 4.6 s under a filter the cache had not seen.
  const all = await mapLimit(specs, KPI_CONCURRENCY, (spec) => computeLiveChartFor(spec, versionId, chartId, filter));
  const out: LiveChart[] = [];
  for (const one of all) {
    // A null here means the filter cannot be honoured for this spec at all; that
    // is a property of the chart, not of one series, so the caller falls back to
    // the precomputed chart with its "filter not applied" note.
    if (one === null) return null;
    if (one.points.length > 0) out.push(one);
  }
  return out;
}

export async function computeLiveChart(
  versionId: number,
  chartId: string,
  filter: GlobalFilter,
): Promise<LiveChart | null> {
  const spec = PARITY_CHARTS.find((c) => c.chartId === chartId);
  if (!spec) return null;
  return computeLiveChartFor(spec, versionId, chartId, filter);
}

async function computeLiveChartFor(
  spec: {
    chartId: string; seriesKey: string; seriesLabel: string; unit: string; sql: string;
    filterAlias?: string;
    filterKind?: FactKind;
  },
  versionId: number,
  chartId: string,
  filter: GlobalFilter,
): Promise<LiveChart | null> {

  /*
   * The grain the global filter applies at.
   *
   * Inferred from the SQL's table names, which is right for the great majority
   * of specs and WRONG for any PR-grain spec that merely mentions the order
   * table - a subquery resolving each requisition's purchase order, say. Such a
   * spec was read as po_line and the filter then wrote `spend_category` against
   * fact_pr_item, which has no such column: three charts answered HTTP 500 for
   * every request carrying an Executive Summary dimension.
   *
   * So a spec may now STATE its grain, and the inference remains the default.
   * Stated beats inferred wherever the two can disagree.
   */
  const kind: FactKind = spec.filterKind
    ?? (spec.sql.includes('fact_pr_item') && !spec.sql.includes('fact_po_line')
      ? 'pr_item'
      : spec.sql.includes('fact_gr_posting')
        ? 'gr_posting'
        : 'po_line');
  // Per-series alias first: a chart can have one single-table series and one
  // joined series, and only the series itself knows which it is.
  const alias = spec.filterAlias ?? JOINED_ALIAS[chartId]?.alias ?? '';

  // A scope toggle on a GR-grain chart cannot be honored; returning null makes
  // the route fall back to the precomputed chart with its explicit
  // "filter NOT applied" note — honest, and already what the sweep expects.
  let sql: string;
  let params: unknown[];
  if (MIXED_GRAIN_CHARTS.has(chartId)) {
    // Each UNION half is a single-table query on its own grain; its points'
    // drill predicates carry that grain, so per-half clauses keep the
    // chart-equals-drill guarantee intact under every filter.
    let prClause; let polClause;
    try {
      prClause = buildFilterClause(filter, 'pr_item', '', 2);
      polClause = buildFilterClause(filter, 'po_line', '', 2 + prClause.params.length);
    } catch {
      return null;
    }
    const anchor = 'dataset_version_id = $1';
    const first = spec.sql.indexOf(anchor);
    const second = spec.sql.indexOf(anchor, first + anchor.length);
    if (first < 0 || second < 0) return null;
    sql = spec.sql.slice(0, first + anchor.length) + prClause.sql
      + spec.sql.slice(first + anchor.length, second + anchor.length) + polClause.sql
      + spec.sql.slice(second + anchor.length);
    params = [...prClause.params, ...polClause.params];
  } else {
    let clause;
    try {
      clause = buildFilterClause(filter, kind, alias, 2);
    } catch {
      return null;
    }
    sql = injectFilter(spec.sql, clause);
    params = clause.params;
  }

  const r = await pool.query<{
    bucket_key: string; bucket_label: string; value: number | null;
    row_count: number; drill: Record<string, unknown>;
  }>(sql, [versionId, ...params]);

  return {
    chartId: spec.chartId,
    seriesKey: spec.seriesKey,
    seriesLabel: spec.seriesLabel,
    unit: spec.unit,
    points: r.rows.map((x, i) => ({
      bucketKey: x.bucket_key ?? '(none)',
      bucketLabel: x.bucket_label ?? '(none)',
      ordinal: i + 1,
      value: x.value === null ? null : Number(x.value),
      rowCount: x.row_count,
      drillPredicate: mergeIntoPredicate(x.drill, filter) ?? x.drill,
    })),
  };
}

/**
 * A chart whose series share one base (SHARED_BASE_SQL): the base, filtered
 * once, then each series' own SELECT as a CTE of the same statement, so the
 * base is computed once for all of them. Same points, same order (bucket_key),
 * same drills as the per-series path.
 */
async function computeSharedBaseChart(
  specs: (typeof PARITY_CHARTS)[number][],
  base: string,
  versionId: number,
  filter: GlobalFilter,
): Promise<LiveChart[] | null> {
  const first = specs[0]!;
  let clause;
  try {
    clause = buildFilterClause(filter, first.filterKind ?? 'po_line', first.filterAlias ?? '', 2);
  } catch {
    return null;
  }
  const filteredBase = injectFilter(base, clause);
  const tails = specs.map((s, i) => `_s${i} AS (${s.sql.slice(base.length)})`);
  const selects = specs.map((_, i) =>
    `SELECT ${i} AS _series, bucket_key, bucket_label, value, row_count, drill FROM _s${i}`);
  const sql = `${filteredBase}, ${tails.join(', ')} ${selects.join(' UNION ALL ')} ORDER BY _series, bucket_key`;
  const r = await pool.query<{
    _series: number; bucket_key: string; bucket_label: string; value: number | null;
    row_count: number; drill: Record<string, unknown>;
  }>(sql, [versionId, ...clause.params]);
  const out: LiveChart[] = [];
  specs.forEach((spec, i) => {
    const rows = r.rows.filter((x) => Number(x._series) === i);
    if (rows.length === 0) return;
    out.push({
      chartId: spec.chartId,
      seriesKey: spec.seriesKey,
      seriesLabel: spec.seriesLabel,
      unit: spec.unit,
      points: rows.map((x, j) => ({
        bucketKey: x.bucket_key ?? '(none)',
        bucketLabel: x.bucket_label ?? '(none)',
        ordinal: j + 1,
        value: x.value === null ? null : Number(x.value),
        rowCount: x.row_count,
        drillPredicate: mergeIntoPredicate(x.drill, filter) ?? x.drill,
      })),
    });
  });
  return out;
}

/** Which chart ids can be computed live. Others fall back to the mart. */
export function liveChartAvailable(chartId: string): boolean {
  return PARITY_CHARTS.some((c) => c.chartId === chartId);
}

/** Facet options for the global filter bar. */
export async function globalFilterOptions(versionId: number): Promise<{
  company: { value: string; label: string }[];
  /** `companies`: the company codes the plant's lines carry, for the bar's company <-> plant cascade. */
  plant: { value: string; label: string; companies: string[] }[];
  purchOrg: { value: string; label: string }[];
  monthKey: { value: string; label: string }[];
  year: { value: string; label: string }[];
  /** The PO lines' item (spend) categories (27 Nov 2026, Vendor 360's filter). */
  spendCategory: { value: string; label: string }[];
}> {
  const co = await pool.query<{ value: string; label: string }>(
    `SELECT DISTINCT pol.company_code AS value,
            -- '(blank)' rather than an empty string: 119 lines carry an empty
            -- company_code, and as a nameless row the option was invisible in
            -- the dropdown. The VALUE stays '' so it still filters, and so
            -- select-all continues to cover the whole population.
            COALESCE(NULLIF(dc.legal_name, ''), NULLIF(pol.company_code, ''), '(blank)') AS label
       FROM core.fact_po_line pol
       LEFT JOIN core.dim_company dc ON dc.company_code = pol.company_code
      WHERE pol.dataset_version_id = $1 ORDER BY 1`,
    [versionId],
  );
  // The companies each plant's lines belong to (26 Nov 2026): picking a
  // company narrows the Plant list to its plants, and the reverse.
  const pl = await pool.query<{ value: string; label: string; companies: string[] }>(
    `SELECT pol.plant AS value,
            COALESCE(NULLIF(max(dp.plant_name), ''), NULLIF(pol.plant, ''), '(blank)') AS label,
            array_agg(DISTINCT COALESCE(pol.company_code, '')) AS companies
       FROM core.fact_po_line pol
       LEFT JOIN core.dim_plant dp ON dp.plant = pol.plant
      WHERE pol.dataset_version_id = $1 GROUP BY pol.plant ORDER BY 1`,
    [versionId],
  );
  const po = await pool.query<{ value: string; label: string }>(
    `SELECT DISTINCT purch_org AS value, COALESCE(NULLIF(purch_org, ''), '(blank)') AS label
       FROM core.fact_po_line WHERE dataset_version_id = $1 AND purch_org <> '' ORDER BY 1`,
    [versionId],
  );
  const mo = await pool.query<{ value: string; label: string }>(
    `SELECT DISTINCT to_char(document_date,'YYYY-MM') AS value,
            to_char(document_date,'Mon YYYY') AS label
       FROM core.fact_po_line
      WHERE dataset_version_id = $1 AND document_date IS NOT NULL ORDER BY 1`,
    [versionId],
  );
  // Years from BOTH feeds: the requisition extract reaches further back than
  // the order extract, and a year holding only requisitions is still a year
  // the Requisition pages can be filtered to.
  const yr = await pool.query<{ value: string; label: string }>(
    `SELECT DISTINCT y AS value, y AS label FROM (
       SELECT to_char(document_date, 'YYYY') AS y FROM core.fact_po_line
        WHERE dataset_version_id = $1 AND document_date IS NOT NULL
       UNION
       SELECT to_char(requisition_date, 'YYYY') FROM core.fact_pr_item
        WHERE dataset_version_id = $1 AND requisition_date IS NOT NULL
     ) t ORDER BY 1`,
    [versionId],
  );
  const sc = await pool.query<{ value: string; label: string }>(
    `SELECT DISTINCT spend_category AS value, spend_category AS label
       FROM core.fact_po_line
      WHERE dataset_version_id = $1 AND spend_category IS NOT NULL AND spend_category <> '' ORDER BY 1`,
    [versionId],
  );
  return {
    company: co.rows, plant: pl.rows, purchOrg: po.rows, monthKey: mo.rows, year: yr.rows,
    spendCategory: sc.rows,
  };
}
