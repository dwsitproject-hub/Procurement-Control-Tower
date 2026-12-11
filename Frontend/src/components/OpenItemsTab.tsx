import { AGE_BAND_COLORS, AGE_BAND_ORDER } from '../lib/ageBandColors';
import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { api, type Finding, type Kpi } from '../lib/api';
import { formatKpi, formatNumber } from '../lib/format';
import { DetailTable } from './DetailTable';
import { DetailModal } from './DetailModal';
import { PrFollowupModal } from './PrFollowupModal';
import { FilterDropdown } from './FilterDropdown';
import { Lbl, useLabelText } from '../lib/labels';

const ChartPanel = lazy(() => import('./Chart').then((m) => ({ default: m.ChartPanel })));

/**
 * Open Items — the stage-pipeline redesign.
 *
 * Built from the design spec of 16 Sep 2026, which replaced a wall of fifteen
 * equal-weight tiles with a reading order: a sentence saying where the backlog
 * is, a five-stage pipeline carrying its own aging, and the remaining figures
 * demoted to a watchlist strip and a one-line hygiene bar. The watchlist, the
 * hygiene bar and four of the five charts were REMOVED on 7 Oct 2026, on
 * request: the page is the pipeline, the backlog table and the rows.
 *
 * ── Three decisions taken at build time ─────────────────────────────────────
 *
 * The spec left three questions open and they were answered before this was
 * written:
 *
 *  SLA boundary. Policy is approval within 3 days; the dataset's smallest age
 *  band is 15 days. The page reads "past SLA" at 15 days and SAYS SO, rather
 *  than printing a 3-day figure the banded data cannot support.
 *
 *  Grouping key. SPEND CATEGORY since 22 Sep 2026, purchasing group before
 *  that. It is what a buyer recognises their own work by - a desk code says
 *  who files the work, a category says what it is - and it carries no personal
 *  data either, which created_by and requisitioner are explicitly marked as.
 *  It is the Executive Summary's category, resolved through the Material
 *  Master (migration 030), NOT the legacy mat_cat: the two have near-identical
 *  names and different values, and grouping by one while that page groups by
 *  the other is how the same slice comes to carry two totals.
 *
 *  Buyer view. There is no join from a login to a buyer today
 *  (core.dim_sap_user holds no email), so the Buyer lens asks which category
 *  once and remembers the answer, instead of guessing an identity mapping.
 *
 *  After delivery. Two cards count money owed on work already delivered. They
 *  are NOT stages: every stage here is undelivered work, and folding these in
 *  would break the property that an open line sits in exactly one stage and
 *  the stages sum to the total.
 */

/** Age bands, in the order the aging chart already uses. */
/**
 * Six colours, youngest to oldest (23 Sep 2026).
 *
 * The LABELS and KEYS are no longer here: they arrive in the summary, from the
 * one definition in @pct/rules that the SQL is also generated from. A page that
 * kept its own copy would eventually draw a bar labelled one way and filtered
 * another.
 */
// The colours of the requisition flow chart and the Executive Summary's
// outstanding-PR chart (10 Dec 2026, feedback 09 Dec): one band, one colour,
// on every page. AGE_BANDS order, youngest first.
const BAND_COLORS = AGE_BAND_ORDER.map((b) => AGE_BAND_COLORS[b.key]!);
/**
 * The filter value for each band, positionally aligned with the labels above.
 *
 * These strings are the server's whitelist (detail.ts AGE_BANDS). Keeping them
 * in the same order as the labels is what makes clicking the third segment open
 * the third band rather than something adjacent to it.
 */

interface StageRow {
  key: string; name: string; sub: string; count: number;
  bands: number[];
  pastSla: number; overLate: number; oldest: number | null;
  emergency: number; urgent: number; standard: number;
  prioUnset: number; standardLabels: string[];
  /** The detail filter that reproduces this card's own population. */
  detailFilter: Record<string, string>;
  /** Distinct documents behind the lines (10 Dec 2026). */
  docs?: number;
  docUnit?: 'PR' | 'PO';
}
interface StageAging { key: string; label: string; lines: number; avgDays: number | null; statuses: string }
interface CategoryRow {
  desk: string; label: string; open: number; overLate: number;
  oldest: number | null; bands: number[];
  detailFilter: Record<string, string>;
  stageAging?: StageAging[];
}
interface MoneyCard extends StageRow {
  valueIdr: number | null;
  note: string | null;
}
interface MoneyCards {
  deliveredNotInvoiced: MoneyCard;
  invoicedNotPaid: MoneyCard;
  coupaCoverage: { unpaidInvoices: number; matchedInvoices: number } | null;
}
/** The backlog table's own filters (openitems.ts CategorySectionFilter). */
interface CatFilter { stage: string[]; plant: string[]; prType: string[]; poType: string[] }
/** In display order: Stages first, as the cards above are what it selects. */
const CAT_FILTER_LABELS: Record<keyof CatFilter, string> = {
  stage: 'Stages', plant: 'Plant', prType: 'PR Type', poType: 'PO Type',
};
const CAT_FILTER_PARAM: Record<keyof CatFilter, string> = {
  stage: 'catStage', plant: 'catPlant', prType: 'catPrType', poType: 'catPoType',
};
const NO_CAT_FILTER: CatFilter = { stage: [], plant: [], prType: [], poType: [] };

interface Summary {
  asOfDate: string; pastSlaDays: number; lateDays: number;
  bands: { key: string; label: string }[];
  stages: StageRow[]; categories: CategoryRow[]; money: MoneyCards;
  totalOpen: number; totalPastSla: number;
  totalPrs?: number; totalPos?: number;
  /** The filter bar's All / Open only / Complete (GR) (11 Dec 2026). */
  view?: 'open' | 'complete' | 'all';
  totalCompleted?: number;
  /** Outstanding PR lines by the procurement team's follow-up status (11 Dec 2026). */
  prFollowup?: { key: string; label: string; lines: number; prs: number }[];
  prBlanket?: { lines: number; prs: number };
  /** The filter for every open line this page counts. */
  detailFilter: Record<string, string>;
  /** Parts of the global filter this page could not apply. Usually empty. */
  filterIgnored?: string[];
  categoryFilter?: {
    applied: CatFilter;
    options: Record<keyof CatFilter, { value: string; count: number; label?: string }[]>;
  };
}

type Lens = 'buyer' | 'lead' | 'mgmt';
const LENSES: { id: Lens; label: string; blurb: string }[] = [
  { id: 'buyer', label: 'Buyer', blurb: 'what do I clear today' },
  { id: 'lead', label: 'Team lead', blurb: 'where is my team stuck' },
  { id: 'mgmt', label: 'Management', blurb: 'is this getting better or worse' },
];

const LENS_KEY = 'pct_openitems_lens';
// Renamed with the grouping. A remembered purchasing group is not a material
// category, and reusing the key would have selected nothing while looking like
// a saved preference.
const DESK_KEY = 'pct_openitems_category';

/** localStorage, defensively: a private window or blocked site data must not
    take the page down with it. */
function stored(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function store(key: string, v: string): void {
  try { window.localStorage.setItem(key, v); } catch { /* not worth reporting */ }
}

/** The age colour rule, stated once. */
function ageColor(days: number): string {
  return days > 90 ? 'var(--crit)' : days > 30 ? 'var(--orange)' : days > 15 ? 'var(--warn)' : 'var(--accent)';
}

function AgeMixBar({ bands, total, labels, onBand }: {
  bands: readonly number[];
  total: number;
  /** When given, each segment opens that band's rows. */
  labels: string[];
  onBand?: (i: number, n: number) => void;
}) {
  if (total <= 0) return <div className="oi-mix oi-mix--empty" />;
  return (
    <div className="oi-mix" role={onBand ? 'group' : 'img'}
      aria-label={bands.map((n, i) => `${labels[i]}: ${n}`).join(', ')}>
      {bands.map((n, i) => (n > 0 ? (
        onBand ? (
          <button
            key={labels[i]}
            type="button"
            className="oi-mix-seg"
            style={{ width: `${(n / total) * 100}%`, background: BAND_COLORS[i] }}
            title={`${labels[i]}: ${formatNumber(n)} lines — click for the rows`}
            aria-label={`${labels[i]}: ${formatNumber(n)} lines`}
            onClick={() => onBand(i, n)}
          />
        ) : (
          <span
            key={labels[i]}
            style={{ width: `${(n / total) * 100}%`, background: BAND_COLORS[i] }}
            title={`${labels[i]}: ${formatNumber(n)} lines`}
          />
        )
      ) : null))}
    </div>
  );
}

export function OpenItemsTab({
  findings, onDrill, currency, asOfDate, filterQuery,
}: {
  kpis: Kpi[] | null;
  findings: Finding[];
  onDrill: (token: string, label: string) => void;
  currency: 'USD' | 'IDR';
  asOfDate: string | null;
  filterQuery: string;
}) {
  const [sum, setSum] = useState<Summary | null>(null);
  const [err, setErr] = useState<string | null>(null);
  /** Renamed titles: a stage card's rename also names its Stages option. */
  const labelText = useLabelText();
  const [lens, setLens] = useState<Lens>(() => {
    const s = stored(LENS_KEY);
    return s === 'buyer' || s === 'lead' || s === 'mgmt' ? s : 'lead';
  });
  const [desk, setDesk] = useState<string>(() => stored(DESK_KEY) ?? '');
  const [showCharts, setShowCharts] = useState(false);
  /** Plant / PR Type / PO Type, for the backlog-by-category table only. */
  const [catFilter, setCatFilter] = useState<CatFilter>(NO_CAT_FILTER);

  /**
   * What the reader last clicked, and the filter that reproduces it.
   *
   * Every figure on a card or in the backlog table is a button. Since 7 Oct
   * 2026 a click opens the rows in a floating panel (DetailModal) over the
   * page, beside the number, rather than re-filtering the table two screens
   * below it - which in the Management view did not exist at all.
   *
   * The filter always starts from the card's OWN detailFilter, which the server
   * states, so the table's row count matches the number that was clicked
   * instead of approximating it.
   */
  /**
   * A PR follow-up opened from an email link (/open-items?pr=...), 11 Dec 2026.
   * The parameter is dropped from the address once read, so a reload does not
   * reopen it.
   */
  const [fuPr, setFuPr] = useState<string | null>(() => {
    const p = new URLSearchParams(window.location.search).get('pr');
    return p && /^[A-Za-z0-9_-]{1,30}$/.test(p) ? p : null;
  });
  const [fuTick, setFuTick] = useState(0);
  useEffect(() => {
    const u = new URL(window.location.href);
    if (u.searchParams.has('pr')) {
      u.searchParams.delete('pr');
      window.history.replaceState(window.history.state, '', u.pathname + (u.search ? u.search : '') + u.hash);
    }
  }, []);
  const [focus, setFocus] = useState<
    { id: string; label: string; init: Record<string, string>; exact?: boolean } | null
  >(null);

  /**
   * The chosen category, as a filter fragment.
   *
   * Requested 23 Sep 2026: choosing a category must narrow EVERY figure on the
   * page, not just the sentence at the top. It is expressed as a filter rather
   * than applied by hand per figure, so the stage cards, the watchlist, the
   * hygiene row, the after-delivery cards, the charts and the table below all
   * narrow through the one mechanism the rest of the app already uses - and a
   * figure that cannot honour it says so instead of quietly staying wide.
   */
  const catQuery = desk ? `spendCategory=${encodeURIComponent(desk)}` : '';
  const pageQuery = [filterQuery, catQuery].filter(Boolean).join('&');

  /**
   * `id` identifies the CARD, so the one that was clicked can be marked while
   * its rows are on screen - a filtered table two screens below an unmarked
   * card reads as though nothing was clicked.
   *
   * The chosen category is merged into every filter here rather than at each
   * call site: the page is narrowed to it, so a click that opened every
   * category would show more rows than the card counted.
   */
  const openRows = (
    label: string, init: Record<string, string>, exact = false, id = label,
  ) => {
    setFocus({
      id,
      label,
      init: { ...init, ...(desk ? { spendCategory: desk } : {}) },
      ...(exact ? { exact } : {}),
    });
  };

  /**
   * A figure whose population the server states as a DRILL TOKEN.
   *
   * The KPI cards and the charts carry a token, not a set of filters, so they
   * cannot seed the table directly. The drill endpoint already translates a
   * token's predicate into detail-table parameters and reports what it could
   * not translate (detailHandoff), which is the same machinery v1's "Open in
   * Detail tab" used.
   *
   * So: an EXACT handoff opens the rows popup, which is what the reader asked
   * for. An approximate one falls back to the drill panel, which returns the
   * rows the figure was computed from with the parity the sweep checks. An
   * average or a rate has no row set to hand off at all, and lands there too.
   * Silently opening the table on an approximate handoff would put a number
   * next to the figure that does not match it.
   */
  const openRowsFromToken = async (token: string, label: string): Promise<void> => {
    try {
      const d = await api.get<{
        detailHandoff?: { params: Record<string, string>; unmapped: string[] } | null;
      }>(`/api/v1/drill/${token}?limit=1`);
      const h = d.detailHandoff;
      if (h && h.unmapped.length === 0 && Object.keys(h.params).length > 0) {
        // The category is part of the page's state, not the token's, so it is
        // merged in here - otherwise clicking a card while a category is chosen
        // would open the table on every category.
        openRows(label, h.params, true, token);
        return;
      }
    } catch {
      // fall through to the drill panel
    }
    onDrill(token, label);
  };

  /** The backlog table's filters on the wire; they narrow only that table. */
  const catFilterQuery = (Object.keys(CAT_FILTER_PARAM) as (keyof CatFilter)[])
    .filter((k) => catFilter[k].length > 0)
    .map((k) => `${CAT_FILTER_PARAM[k]}=${encodeURIComponent(catFilter[k].join(','))}`)
    .join('&');

  useEffect(() => {
    let dead = false;
    setErr(null);
    const q = [pageQuery, catFilterQuery].filter(Boolean).join('&');
    api.get<Summary>(`/api/v1/openitems/summary${q ? `?${q}` : ''}`)
      .then((d) => { if (!dead) setSum(d); })
      .catch((e: Error) => { if (!dead) { setSum(null); setErr(e.message); } });
    return () => { dead = true; };
  }, [pageQuery, catFilterQuery, fuTick]);

  const caveat = findings.find((f) => f.ruleId === 'V-B04');

  /**
   * The bottleneck is DERIVED, never assigned: the stage holding the most
   * lines past the SLA boundary. An acceptance criterion of the spec, and the
   * reason the headline sentence can be trusted — it cannot praise one stage
   * while the tag sits on another.
   */
  const bottleneck = useMemo(() => {
    if (!sum) return null;
    return sum.stages.filter((s) => s.key !== 'completed').reduce<StageRow | null>(
      (best, s) => (best === null || s.pastSla > best.pastSla ? s : best), null,
    );
  }, [sum]);

  const deskRow = sum?.categories.find((d) => d.desk === desk) ?? null;
  /** The backlog table's own total, for its % of open column. */
  const catTotal = sum ? sum.categories.reduce((a, d) => a + d.open, 0) : 0;
  const pctPast = sum && sum.totalOpen > 0 ? Math.round((sum.totalPastSla / sum.totalOpen) * 100) : 0;

  if (err) {
    return <div className="panel"><h2><Lbl>Open Items</Lbl></h2><p className="err">{err}</p></div>;
  }
  if (!sum) {
    return <div className="panel" style={{ minHeight: 200 }}><div className="spinner" /></div>;
  }

  const view = sum.view ?? 'open';
  /**
   * The cards picked in "Where the backlog sits" (11 Dec 2026, requested: a
   * click on a card filters ALL the data below it - the category table, the
   * charts and the rows table - not just the table).
   */
  // Only picks that still have a card: a stage picked under All is not on the
  // page under Complete (GR), and must not narrow the rows to lines it hides.
  const cardValues = new Set([
    ...sum.stages.map((s2) => s2.detailFilter['status'] ?? ''), 'deliveredNotInvoiced', 'invoicedNotPaid',
  ]);
  const picked = catFilter.stage.filter((v) => cardValues.has(v));
  const pickedOpenPr = picked.length === 0 || picked.includes('Unapproved PR');
  /** The category table's backlog columns mean nothing on completed lines only. */
  const openCols = view !== 'complete';
  const showPipelineFull = lens !== 'buyer';
  const showSideFigures = lens !== 'buyer';
  const showDesks = lens !== 'buyer';
  const showTable = lens !== 'mgmt';

  return (
    <>
      {/* ── headline ───────────────────────────────────────────────── */}
      <div className="panel oi-head">
        <div className="oi-head-row">
          <div>
            <p className="oi-asof">Data as of {asOfDate ?? '—'}</p>
            {/* One figure, from the server, under whatever filter is set. It
                used to read the chosen category's row out of the category table
                while the rest of the page stayed wide; now the category is part
                of the query, so the page total IS the category's total and
                there is nothing to reconcile. */}
            <p className="oi-total">
              {/* Clickable (26 Nov 2026): every open line the page counts. */}
              {/* The filter bar's All / Open only / Complete (GR) decides
                  which lines the page counts (11 Dec 2026). */}
              <button
                type="button"
                className="oi-total-btn"
                title="Click for every line this page counts"
                onClick={() => openRows(
                  `${view === 'complete' ? 'Completed (GR)' : view === 'all' ? 'All' : 'All open'} PR PO lines${desk ? ` in ${desk}` : ''}`,
                  sum.detailFilter, false, 'total',
                )}
              >
                {formatNumber(view === 'complete' ? (sum.totalCompleted ?? 0) : view === 'all' ? sum.totalOpen + (sum.totalCompleted ?? 0) : sum.totalOpen)}
              </button>{' '}
              <span>
                {view === 'complete' ? 'completed (GR) PR PO lines' : view === 'all' ? 'PR PO lines' : 'total open PR PO Lines'}
                {desk ? ` in ${desk}` : ''}
              </span>
              {view === 'all' && (
                <span className="oi-docs">
                  {' '}· <strong>{formatNumber(sum.totalOpen)}</strong> open · <strong>{formatNumber(sum.totalCompleted ?? 0)}</strong> completed (GR)
                </span>
              )}
              {/* The documents behind them (10 Dec 2026). */}
              {sum.totalPrs !== undefined && (
                <span className="oi-docs">
                  {' '}· {formatNumber(sum.totalPrs)} PRs · {formatNumber(sum.totalPos ?? 0)} POs
                </span>
              )}
            </p>
            {/*
              The outstanding PRs by the procurement team's follow-up status
              (11 Dec 2026). Each figure opens its lines; a PR No opens its panel.
            */}
            {sum.prFollowup && view !== 'complete' && (
              <p className="oi-fu" aria-label="Outstanding PRs by follow-up status">
                <span className="muted">Outstanding PRs by follow-up:</span>
                {sum.prFollowup.map((f) => (
                  <button
                    key={f.key}
                    type="button"
                    className={`oi-fu-chip fu-${f.key}`}
                    title={`${formatNumber(f.lines)} PR lines (not approved, or approved with no PO) - click for the lines`}
                    onClick={() => openRows(`Outstanding PRs: ${f.label}`, {
                      status: 'Unapproved PR,PR Approved-No PO', followup: f.key,
                    }, false, `fu-${f.key}-${fuTick}`)}
                  >
                    {f.label} <strong>{formatNumber(f.prs)}</strong>
                  </button>
                ))}
                {sum.prBlanket && (
                  <button
                    type="button"
                    className="oi-fu-chip fu-blanket"
                    title={`${formatNumber(sum.prBlanket.lines)} PR lines on blanket PRs - click for the lines`}
                    onClick={() => openRows('Outstanding PRs: Blanket', {
                      status: 'Unapproved PR,PR Approved-No PO', blanket: 'yes',
                    }, false, `fu-blanket-${fuTick}`)}
                  >
                    Blanket <strong>{formatNumber(sum.prBlanket.prs)}</strong>
                  </button>
                )}
              </p>
            )}
          </div>
          <span className="spacer" />
          <div className="oi-lens" role="group" aria-label="Reading as">
            <span className="muted">Reading as</span>
            {LENSES.map((l) => (
              <button
                key={l.id}
                type="button"
                className={lens === l.id ? 'on' : ''}
                aria-pressed={lens === l.id}
                title={l.blurb}
                onClick={() => { setLens(l.id); store(LENS_KEY, l.id); }}
              >
                {l.label}
              </button>
            ))}
          </div>
        </div>

        {/*
          The conclusion, in words. Every number in it is computed from the
          same figures the cards below show — an acceptance criterion of the
          spec, and the difference between a sentence and a caption.
        */}
        {lens === 'buyer' && deskRow ? (
          <p className="oi-says">
            <strong>{formatNumber(deskRow.overLate)}</strong> of your {formatNumber(deskRow.open)} open
            lines have passed {sum.lateDays} days, and the oldest has been waiting{' '}
            <strong>{deskRow.oldest === null ? '—' : `${formatNumber(deskRow.oldest)} days`}</strong>.
          </p>
        ) : view === 'complete' ? (
          <p className="oi-says">
            Showing completed lines only (filter bar: Complete (GR)). Switch it to <strong>All</strong> or{' '}
            <strong>Open only</strong> for the backlog.
          </p>
        ) : (
          <p className="oi-says">
            <strong>{formatNumber(sum.totalPastSla)}</strong> of the {formatNumber(sum.totalOpen)} open lines ({pctPast}%) are more than{' '}
            {sum.pastSlaDays} days old.
            {bottleneck && bottleneck.count > 0 && (
              <> The backlog sits mostly in one stage: <strong>{formatNumber(bottleneck.count)}</strong>{' '}
                in <strong>{bottleneck.name}</strong>, {formatNumber(bottleneck.overLate)} of which
                passed {sum.lateDays} days.</>
            )}
          </p>
        )}

        {/*
          Shown in EVERY lens since 23 Sep 2026, because it now narrows every
          figure on the page. A filter that changes all the numbers while its
          control is hidden on another lens is the worst of both: the reader
          cannot see why the totals moved, and cannot clear it.
        */}
        {(
          <p className="note oi-desk-pick">
            Material category:{' '}
            <select
              value={desk}
              onChange={(e) => { setDesk(e.target.value); store(DESK_KEY, e.target.value); }}
            >
              <option value="">— choose your category —</option>
              {sum.categories.map((d) => (
                <option key={d.desk} value={d.desk}>{d.desk}</option>
              ))}
            </select>{' '}
            {desk
              ? (
                <>
                  Every figure on this page — cards, charts and the table below — is{' '}
                  <strong>{desk}</strong> only.{' '}
                  <button className="dt-btn" onClick={() => { setDesk(''); store(DESK_KEY, ''); }}>
                    show all categories
                  </button>{' '}
                  The choice is remembered on this browser.
                </>
              )
              : lens === 'buyer'
                ? <>Pick a category to narrow the whole page. There is no link from a login to a
                   buyer in the dataset today, so the page asks rather than guesses.</>
                : <>Optional. Picking one narrows every figure on this page.</>}
          </p>
        )}
      </div>

      {/* ── caveat, one line ───────────────────────────────────────── */}
      {caveat && (
        <p className="oi-caveat">
          <span className={`sev sev-${caveat.severity}`}>{caveat.severity}</span> {caveat.message}
        </p>
      )}

      {/* ── stage pipeline ─────────────────────────────────────────── */}
      <div className="panel">
        <h3 className="pr-tbl-h">
          <Lbl>Where the backlog sits</Lbl>{' '}
          <span className="muted">— an open line sits in exactly one stage</span>
        </h3>
        <p className="note" style={{ marginTop: 0 }}>
          Past-SLA counts are read at the dataset&apos;s {sum.pastSlaDays}-day age boundary. The
          approval policy is 3 days, which the banded data cannot express — so this is the closest
          honest line, and it is labelled rather than presented as the policy figure.
        </p>
        {/* The twin of the note on the Executive Summary's category panel. Both
            pages said "open lines" of two different populations, and the gap is
            large enough - 495 of 717 on one category - to read as a defect. */}
        <p className="note">
          <strong>An open item is any line in one of these stages</strong>, from the unapproved
          requisition to the partly delivered order — the same definition the sidebar count, the
          scope toggle and every drill use. The Executive Summary&apos;s delivered / not-yet-delivered
          split is order <em>value</em>, a different question, and does not count requisitions
          that have no order yet.
        </p>
        {/* An active filter this page cannot express. Said here, beside the
            figures it would have narrowed, rather than left for the reader to
            infer from a total that looks too big. */}
        {(sum.filterIgnored?.length ?? 0) > 0 && (
          <p className="note">
            <span className="bs spdel">filter</span>{' '}
            These figures ignore the {sum.filterIgnored!.join(' and ')} filter: the detail view
            behind this page does not carry {sum.filterIgnored!.length > 1 ? 'those dimensions' : 'that dimension'}.
            Everything else in the filter bar is applied.
          </p>
        )}

        {/*
          SEVEN cards from ONE list. The two post-delivery cards arrive from the
          server in the stage row's own shape - same measures, same age bands,
          same priority split - so they are drawn by this map rather than by a
          second block that would drift into a second design. They differ by a
          tag and a money figure, which is what actually differs about them.
        */}
        {/*
          One row, however many cards: the column count is the CARD count, set
          here rather than guessed in CSS. auto-fit chose the count from a
          minimum width, which put five across and wrapped the rest out of the
          row they belong to. Narrow screens still wrap - see .oi-pipe.
        */}
        <div
          className={showPipelineFull ? 'oi-pipe' : 'oi-pipe oi-pipe--compact'}
          style={{ ['--oi-cards' as string]: String(sum.stages.length + 2) }}
        >
          {([...sum.stages, sum.money.deliveredNotInvoiced, sum.money.invoicedNotPaid]
          ).map((s) => {
            const after = 'valueIdr' in s;
            // Completed (GR), under All or Complete (GR): lines, not backlog -
            // no age, no SLA, no priority split (11 Dec 2026).
            const done = s.key === 'completed';
            const isBottleneck = bottleneck?.key === s.key && s.pastSla > 0;
            // Marked while its rows are the ones on screen. A filtered table two
            // screens below an unmarked card reads as if nothing was clicked.
            // The card's value in the backlog table's Stages filter: a click on
            // the card's name narrows the table below to it (10 Dec 2026).
            const stageValue = after ? s.key : (s.detailFilter['status'] ?? '');
            const isPicked = catFilter.stage.includes(stageValue);
            const isOn = isPicked || (focus?.id.startsWith(`stage:${s.key}`) ?? false);
            return (
              <div
                key={s.key}
                className={`oi-stage${isBottleneck ? ' oi-stage--hot' : ''}${isOn ? ' oi-stage--on' : ''}${after ? ' oi-stage--after' : ''}${done ? ' oi-stage--done' : ''}`}
              >
                <div
                  className="oi-stage-h oi-stage-pick"
                  role="button"
                  tabIndex={0}
                  aria-pressed={isPicked}
                  title={isPicked ? 'Click to stop filtering everything below by this stage'
                    : 'Click to filter everything below (category table, charts, rows) to this stage'}
                  onClick={() => setCatFilter((cur) => ({
                    ...cur, stage: cur.stage.includes(stageValue) ? cur.stage.filter((x) => x !== stageValue) : [...cur.stage, stageValue],
                  }))}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    setCatFilter((cur) => ({
                      ...cur, stage: cur.stage.includes(stageValue) ? cur.stage.filter((x) => x !== stageValue) : [...cur.stage, stageValue],
                    }));
                  }}
                >
                  <span className="oi-stage-name"><Lbl k={`oi-stage:${s.key}`}>{s.name}</Lbl></span>
                  {isBottleneck && <span className="oi-tag">Bottleneck</span>}
                  {after && <span className="oi-tag oi-tag--after">after delivery</span>}
                  {done && <span className="oi-tag oi-tag--done">completed</span>}
                </div>
                <p className="oi-stage-n">
                  <button
                    type="button"
                    className="oi-num"
                    disabled={s.count === 0}
                    title={`Show the ${formatNumber(s.count)} ${s.name} lines`}
                    onClick={() => openRows(s.name, s.detailFilter, false, `stage:${s.key}`)}
                  >
                    {formatNumber(s.count)}
                  </button>
                  {/* The five stages print a share of open. The two after
                      delivery are not open lines, so the same slot carries the
                      money instead - same position, same weight, a measure that
                      is true of them. */}
                  <span className="muted">
                    {after
                      ? ` ${formatKpi((s as MoneyCard).valueIdr, 'idr')}`
                      : done
                        ? ''
                        : sum.totalOpen > 0
                        ? ` ${Math.round((s.count / sum.totalOpen) * 100)}% of open`
                        : ''}
                  </span>
                </p>
                {/* Lines, and the documents behind them (10 Dec 2026). */}
                {s.docs !== undefined && s.count > 0 && (
                  <p className="oi-docs">{formatNumber(s.docs)} {s.docUnit}{s.docs === 1 ? '' : 's'}</p>
                )}
                {showPipelineFull && done && <p className="oi-stage-sub">{s.sub}</p>}
                {showPipelineFull && !done && (
                  <>
                    <p className="oi-stage-sub">{s.sub}</p>
                    {after && (s as MoneyCard).note && (
                      <p className="oi-stage-note">
                        {(s as MoneyCard).note}
                        {s.key === 'invoicedNotPaid' && sum.money.coupaCoverage && (
                          <>
                            {' '}Coupa has{' '}
                            <strong>{formatNumber(sum.money.coupaCoverage.unpaidInvoices)}</strong>{' '}
                            unpaid invoices;{' '}
                            <strong>{formatNumber(sum.money.coupaCoverage.matchedInvoices)}</strong>{' '}
                            reach an order line here.
                          </>
                        )}
                      </p>
                    )}
                    <AgeMixBar
                      bands={s.bands}
                      total={s.count}
                      labels={sum.bands.map((b) => b.label)}
                      onBand={(i) => openRows(
                        `${s.name} · ${sum.bands[i]!.label}`,
                        { ...s.detailFilter, ageBand: sum.bands[i]!.key },
                        false,
                        `stage:${s.key}:band:${sum.bands[i]!.key}`,
                      )}
                    />
                    <p className="oi-stage-foot">
                      <button
                        type="button"
                        className="oi-num oi-num--sm"
                        disabled={s.pastSla === 0}
                        style={{ color: s.pastSla > 0 ? 'var(--crit)' : 'inherit' }}
                        title={`Show the ${formatNumber(s.pastSla)} lines past ${sum.pastSlaDays} days`}
                        onClick={() => openRows(
                          `${s.name} · past ${sum.pastSlaDays} d`,
                          { ...s.detailFilter, ageBand: 'past-sla' },
                          false,
                          `stage:${s.key}:pastsla`,
                        )}
                      >
                        {formatNumber(s.pastSla)} past {sum.pastSlaDays} d
                        {s.count > 0 ? ` (${Math.round((s.pastSla / s.count) * 100)}%)` : ''}
                      </button>
                      <span className="muted">
                        oldest {s.oldest === null ? '—' : `${formatNumber(s.oldest)} d`}
                      </span>
                    </p>
                    <p className="oi-stage-prio">
                      {([
                        ['emergency', s.emergency, 'var(--crit)', '01-Emergency'],
                        ['urgent', s.urgent, 'var(--orange)', '02-Urgent'],
                        // The catch-all bucket filters by the labels the server
                        // says it counted, not by a guess at what "standard"
                        // means — a priority code nobody has seen yet would
                        // otherwise be counted here and missing from the rows.
                        ['standard', s.standard, 'var(--accent)', s.standardLabels.join(',')],
                        // An order with no requisition has no priority. Counted
                        // so the four add up, not clickable because the filter
                        // cannot ask for null — see openitems.ts.
                        ...(s.prioUnset > 0
                          ? [['not set', s.prioUnset, 'var(--muted)', ''] as const]
                          : []),
                      ] as const).map(([label, n, color, prio]) => (
                        <button
                          key={label}
                          type="button"
                          className="oi-num oi-num--sm"
                          disabled={n === 0 || prio === ''}
                          title={`Show the ${formatNumber(n)} ${label} lines in ${s.name}`}
                          onClick={() => openRows(
                            `${s.name} · ${label}`,
                            { ...s.detailFilter, priority: prio },
                          )}
                        >
                          <i style={{ background: color }} />{formatNumber(n)} {label}
                        </button>
                      ))}
                    </p>
                  </>
                )}
              </div>
            );
          })}

        </div>
      </div>

      {/* ── backlog by material category ────────── */}
      {showDesks && (
        <div className="panel">
          <h3 className="pr-tbl-h">
            <Lbl>Backlog by material category</Lbl>{' '}
            <span className="muted">— sorted by lines over {sum.lateDays} days</span>
          </h3>
          <p className="note" style={{ marginTop: 0 }}>
            Grouped by what is being bought rather than by who files it. Requisition and order
            stages are counted together, because a category&apos;s open work is both. Each stage
            column gives its open lines and their <strong>average age</strong>; click a card above
            to narrow this table, the charts and the rows to that stage.
            {view !== 'open' && <> Completed (GR) lines are counted in their own column and in no age figure.</>}
          </p>
          {/* This table's own filters (7 Oct 2026), drawn like the page
              header's (19 Oct 2026): several values per filter, combined
              across filters. Stages are the cards above; with none chosen the
              table counts every open stage, as it always has. The cards
              themselves are not narrowed by these. */}
          {sum.categoryFilter && (
            <div className="gf-bar oi-cat-filters">
              <span className="gf-label">Table filters</span>
              {(Object.keys(CAT_FILTER_LABELS) as (keyof CatFilter)[]).map((k) => (
                <FilterDropdown
                  key={k}
                  label={CAT_FILTER_LABELS[k]}
                  options={(sum.categoryFilter!.options[k] ?? []).map((o) => ({
                    value: o.value,
                    // A stage option carries its card's name, renamed or not.
                    label: k === 'stage' && o.label
                      ? labelText(o.label, `oi-stage:${sum.stages.find((s2) => s2.detailFilter['status'] === o.value)?.key ?? o.value}`)
                      : o.label,
                    count: o.count,
                  }))}
                  selected={catFilter[k]}
                  onChange={(next) => setCatFilter((cur) => ({ ...cur, [k]: next }))}
                />
              ))}
              {catFilterQuery !== '' && (
                <button className="gf-btn gf-clear" onClick={() => setCatFilter(NO_CAT_FILTER)}>
                  Clear table filters
                </button>
              )}
            </div>
          )}
          <div className="table-wrap">
            <table className="data dd-tbl oi-desks">
              <thead>
                <tr>
                  <th>Material category</th>{openCols && <th>Age mix</th>}
                  {/* num, like the cells beneath them: a left-aligned heading
                      over right-aligned figures leaves the label floating away
                      from its own column. */}
                  {openCols && <th className="oi-c">Open</th>}
                  {openCols && <th className="oi-c" title="Share of the open lines in this table">% of open</th>}
                  {/* Per-stage aging (10 Dec 2026): lines, and their average age. */}
                  {(sum.categories[0]?.stageAging ?? []).map((g) => (
                    <th key={g.key} className="oi-c" title={`Open lines at ${g.label}, and their average age`}>{g.label}</th>
                  ))}
                  {openCols && <th className="oi-c">&gt; {sum.lateDays} d</th>}
                  {openCols && <th className="oi-c">Oldest</th>}
                </tr>
              </thead>
              <tbody>
                {sum.categories.length === 0 && (
                  <tr>
                    <td colSpan={11} className="muted">
                      No open lines match these table filters
                      {catFilterQuery !== '' ? ' — try removing one' : ''}.
                    </td>
                  </tr>
                )}
                {sum.categories.map((d) => (
                  <tr key={d.desk}>
                    <th scope="row">
                      <strong>{d.label}</strong>
                    </th>
                    {openCols && <td className="oi-desk-mix">
                      <AgeMixBar
                        bands={d.bands}
                        total={d.open}
                        labels={sum.bands.map((b) => b.label)}
                        onBand={Object.keys(d.detailFilter).length === 0 ? undefined : (i) => openRows(
                          `${d.desk} · ${sum.bands[i]!.label}`,
                          { ...d.detailFilter, ageBand: sum.bands[i]!.key },
                          false,
                          `cat:${d.desk}:band:${sum.bands[i]!.key}`,
                        )}
                      />
                    </td>}
                    {openCols && <td className="oi-c">
                      <button
                        type="button"
                        className="oi-num oi-num--sm"
                        title={`Show the ${formatNumber(d.open)} open lines in ${d.desk}`}
                        disabled={Object.keys(d.detailFilter).length === 0}
                        onClick={() => openRows(d.desk, d.detailFilter, false, `cat:${d.desk}`)}
                      >
                        {formatNumber(d.open)}
                      </button>
                    </td>}
                    {openCols && <td className="oi-c muted">
                      {catTotal > 0 ? `${((d.open / catTotal) * 100).toFixed(1)}%` : '—'}
                    </td>}
                    {(d.stageAging ?? []).map((g) => (
                      <td key={g.key} className="oi-c">
                        {g.lines === 0 ? <span className="muted">—</span> : (
                          <button
                            type="button"
                            className="oi-num oi-num--sm"
                            disabled={Object.keys(d.detailFilter).length === 0}
                            title={`Show the ${formatNumber(g.lines)} ${d.desk} lines at ${g.label}`}
                            onClick={() => openRows(
                              `${d.desk} · ${g.label}`,
                              { ...Object.fromEntries(Object.entries(d.detailFilter).filter(([k2]) => k2 !== 'oiStage')), status: g.statuses },
                              false,
                              `cat:${d.desk}:sg:${g.key}`,
                            )}
                          >
                            {formatNumber(g.lines)}
                            {g.key !== 'completed' && (
                              <span className="oi-sg-age" style={{ color: g.avgDays === null ? undefined : ageColor(g.avgDays) }}>
                                {g.avgDays === null ? '' : ` · ${formatNumber(g.avgDays)} d`}
                              </span>
                            )}
                          </button>
                        )}
                      </td>
                    ))}
                    {openCols && <td className="oi-c">
                      <button
                        type="button"
                        className="oi-num oi-num--sm"
                        style={{ color: d.overLate > 0 ? 'var(--crit)' : undefined }}
                        title={`Show the ${formatNumber(d.overLate)} lines over ${sum.lateDays} days in ${d.desk}`}
                        disabled={d.overLate === 0 || Object.keys(d.detailFilter).length === 0}
                        onClick={() => openRows(
                          `${d.desk} · over ${sum.lateDays} d`,
                          { ...d.detailFilter, ageBand: '>150' },
                          false,
                          `cat:${d.desk}:late`,
                        )}
                      >
                        {formatNumber(d.overLate)}
                      </button>
                    </td>}
                    {openCols && <td className="oi-c" style={{ color: d.oldest === null ? undefined : ageColor(d.oldest) }}>
                      {d.oldest === null ? '—' : `${formatNumber(d.oldest)} d`}
                    </td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── charts ─────────────────────────────────────────────────── */}
      {lens !== 'buyer' && (
        lens === 'lead' && !showCharts ? (
          <p className="note">
            <button className="dt-btn" onClick={() => setShowCharts(true)}>Show charts</button>{' '}
            The category chart, hidden by default in this view so the backlog table is what you
            land on.
          </p>
        ) : (
          <>
            {lens === 'lead' && (
              <p className="note">
                <button className="dt-btn" onClick={() => setShowCharts(false)}>Hide charts</button>
              </p>
            )}
            <div className="chart-grid">
              {/* Four aging charts removed 7 Oct 2026, on request: the stage
                  cards and the backlog table already carry the same bands. */}
              {/* Unapproved PRs by category: shown while the page counts
                  open lines and no card other than "PR not approved" is
                  picked - narrowed to another stage it would describe rows
                  the reader has filtered away (11 Dec 2026). */}
              {(view !== 'complete' && pickedOpenPr ? ['unapproved_by_category'] : []).map((c) => (
                <Suspense key={c} fallback={<div className="panel" style={{ minHeight: 180 }}><div className="spinner" /></div>}>
                  {/* pageQuery, not filterQuery: the chart narrows with the
                      chosen category like everything else. onDrill routes
                      through the handoff, so a bar click lands in the table
                      below when its predicate can be expressed there. */}
                  <ChartPanel
                    chartId={c}
                    onDrill={(t, l) => { void openRowsFromToken(t, l); }}
                    filterQuery={pageQuery}
                    currency={currency}
                  />
                </Suspense>
              ))}
            </div>
            {(view === 'complete' || !pickedOpenPr) && (
              <p className="note">
                The unapproved-PR chart is hidden: {view === 'complete'
                  ? 'the filter bar shows completed lines only.'
                  : 'the cards picked above do not include "PR not approved".'}
              </p>
            )}
            {/* Management alone gets the direction question - about open
                requisitions, so only on the whole open backlog. */}
            {lens === 'mgmt' && view !== 'complete' && picked.length === 0 && (
              <Suspense fallback={<div className="panel" style={{ minHeight: 180 }}><div className="spinner" /></div>}>
                <ChartPanel
                  chartId="open_backlog_by_month"
                  onDrill={(t, l) => { void openRowsFromToken(t, l); }}
                  filterQuery={pageQuery}
                  currency={currency}
                />
              </Suspense>
            )}
          </>
        )
      )}

      {/* ── the rows ───────────────────────────────────────────────── */}
      {showTable ? (
        <div id="oi-rows" style={{ marginTop: '1rem' }}>
          {/* The rows follow the filter bar's All / Open only / Complete (GR)
              and the picked cards (11 Dec 2026). The table's own Open / All
              switch (10 Dec) is gone: two switches for one question disagreed. */}
          <DetailTable
            /*
              The key carries the focus, so a click REMOUNTS the table with the
              new filter. DetailTable takes `initial` as a seed for its own
              state — changing the prop alone would leave the old filter in
              place and the click would appear to do nothing.
            */
            key={`openitems-detail-${lens === 'buyer' ? desk || 'all' : 'all'}-${view}-${picked.join('|')}`}
            /*
              The default table shows the SAME population the pipeline counts —
              the five stage statuses — not the wider `onlyOpen` list, which
              also holds Partially Delivered. Otherwise the headline total and
              the row count under the table disagree on the page's own
              definition of an open item.
            */
            initial={picked.length > 0
              // The picked cards' rows: oiStage ORs their statuses and the
              // after-delivery states, exactly as the category table counts.
              ? { oiStage: picked.join(','), ...(desk ? { spendCategory: desk } : {}) }
              : lens === 'buyer' && desk
                  // spendCategory, not purchGroup. The picker changed dimension
                  // on 22 Sep and this seed did not, so choosing a category
                  // filtered the table by a purchasing group of that name -
                  // which matches nothing, and the table came back empty under
                  // a banner saying it had been pre-filtered.
                  ? { ...sum.detailFilter, spendCategory: desk }
                  : sum.detailFilter
            }
            initialLabel={picked.length > 0
              ? `Picked: ${picked.map((v) => (v === 'deliveredNotInvoiced' ? sum.money.deliveredNotInvoiced.name
                : v === 'invoicedNotPaid' ? sum.money.invoicedNotPaid.name
                  : sum.stages.find((s2) => s2.detailFilter['status'] === v)?.name.replace(/ — .*$/, '') ?? v)).join(', ')}`
              : view === 'complete' ? 'Completed (GR) lines'
                : view === 'all' ? 'Open and completed (GR) lines'
                  : lens === 'buyer' && desk ? `Open items in ${desk}` : 'Open items only'}
            globalQuery={filterQuery}
          />
        </div>
      ) : (
        <p className="note">
          Row-level detail is not shown in the Management view; click any figure above for its
          rows.{' '}
          <a href="/detail-table">Open in the Detail table →</a>
        </p>
      )}

      {/* The rows behind the figure that was clicked, over the page. */}
      {focus && (
        <DetailModal
          title={focus.label}
          // An exact handoff is the figure's OWN population, which is not
          // always the open stages - imposing them on top would open a table
          // whose count is smaller than the number clicked.
          // A backlog row under the Stages filter carries its own stages
          // (oiStage), which replace the page's open statuses: delivered lines
          // are in two of them, and the open-status list would empty those.
          initial={focus.exact ? focus.init : focus.init['oiStage']
            ? { ...Object.fromEntries(Object.entries(sum.detailFilter).filter(([k2]) => k2 !== 'status')), ...focus.init }
            : { ...sum.detailFilter, ...focus.init }}
          globalQuery={filterQuery}
          onClose={() => setFocus(null)}
          // The "PO not delivered - paid / DP" rows carry the SAP down payment
          // (26 Nov 2026), whichever of the card's figures opened them.
          extraColumns={focus.init['paidState'] === 'paid' ? ['dpAmount', 'dpDate'] : undefined}
        />
      )}
      {fuPr && (
        <PrFollowupModal prNo={fuPr} onClose={() => setFuPr(null)} onChanged={() => setFuTick((t) => t + 1)} />
      )}
    </>
  );
}
