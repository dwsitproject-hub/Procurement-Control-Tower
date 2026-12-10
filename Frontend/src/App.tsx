import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, type DatasetCurrent, type Finding, type Kpi, type Me } from './lib/api';
import { formatKpi, formatMoney, formatNumber } from './lib/format';
import { PageIntro, type Takeaway } from './components/PageIntro';
import { FreshnessBanner } from './components/FreshnessBanner';
import { DotLegend } from './components/DotLegend';
import { KpiCard, KpiSummaryCard } from './components/KpiCard';
import { ChartPanel } from './components/Chart';
import { DrillModal } from './components/DrillModal';
import { DetailTable } from './components/DetailTable';
import {
  EMPTY_FILTER, GlobalFilterBar, globalFilterQuery, type GlobalFilterState,
} from './components/GlobalFilterBar';
import { PrTables } from './components/PrTables';
import { PoTables } from './components/PoTables';
import {
  DEFAULT_TAB, TAB_PATH, type Tab, hrefFor, linkHandler, navigate, useRoute,
} from './lib/router';

/**
 * Pages behind their own chunks. Everything used to ship in one bundle, so
 * opening Overview also downloaded Admin, the Coupa pages, the entity views and
 * the custom builder. Each of these is now fetched the first time its page is
 * opened — and most users never open Admin at all.
 *
 * Overview's own building blocks (cards, charts, tables) stay eager: they are
 * the first paint, and deferring them would only add a round trip.
 */
import { ErrorBoundary } from './components/ErrorBoundary';
import { BrandMark } from './components/BrandMark';
import { Lbl, LabelProvider } from './lib/labels';
import { hubIdentify, hubReset, hubTrack } from './lib/hub';

const ExecSummaryTab = lazy(() => import('./components/ExecSummaryTab').then((m) => ({ default: m.ExecSummaryTab })));
const OpenItemsTab = lazy(() => import('./components/OpenItemsTab').then((m) => ({ default: m.OpenItemsTab })));
const AdminTab = lazy(() => import('./components/AdminTab').then((m) => ({ default: m.AdminTab })));
const MasterTab = lazy(() => import('./components/MasterTab').then((m) => ({ default: m.MasterTab })));
const CustomTab = lazy(() => import('./components/CustomTab').then((m) => ({ default: m.CustomTab })));
// Pinned custom cards render on ordinary pages, but only for users who have
// built one — so they are loaded on demand too. Importing them eagerly kept
// the whole builder module in the main bundle for everybody.
const CustomKpiCard = lazy(() => import('./components/CustomTab').then((m) => ({ default: m.CustomKpiCard })));
const CustomChartPanel = lazy(() => import('./components/CustomTab').then((m) => ({ default: m.CustomChartPanel })));
const MaterialsTab = lazy(() => import('./components/EntityViews').then((m) => ({ default: m.MaterialsTab })));
const VendorsTab = lazy(() => import('./components/EntityViews').then((m) => ({ default: m.VendorsTab })));
const CoupaSourcingTab = lazy(() => import('./components/CoupaPages').then((m) => ({ default: m.CoupaSourcingTab })));
const CoupaInvoicesTab = lazy(() => import('./components/CoupaPages').then((m) => ({ default: m.CoupaInvoicesTab })));
import { OverviewCard } from './components/OverviewCards';
import {
  LayoutControls, LayoutEditBar, applyLayout, useTabLayout,
} from './components/LayoutEdit';

// Sidebar: grouped nav (.sb / .nsec / .ni). Each item carries a two-letter code
// (drawn as a chip) and a plain-language line, so someone outside procurement
// can tell "PO Analysis" means "orders placed" without asking.
const NAV_GROUPS: { section: string; items: { id: Tab; label: string; code: string; desc: string }[] }[] = [
  {
    section: 'Main',
    items: [
      // First in the menu: it is the page an executive opens and the only one
      // that states a conclusion rather than presenting a measurement.
      { id: 'execsummary', label: 'Executive Summary', code: 'ES', desc: 'the big picture' },
      { id: 'executive', label: 'Overview', code: 'OV', desc: 'health at a glance' },
      { id: 'openitems', label: 'Open Items', code: 'OI', desc: 'work still waiting' },
    ],
  },
  {
    // Menu order per user decision 5 Aug 2026 (follows the procure-to-pay flow).
    section: 'Analysis',
    items: [
      { id: 'pr', label: 'PR Analysis', code: 'PR', desc: 'requests to buy' },
      { id: 'coupa_src', label: 'Sourcing', code: 'SO', desc: 'supplier bidding' },
      { id: 'po', label: 'PO Analysis', code: 'PO', desc: 'orders placed' },
      { id: 'delivery', label: 'Delivery', code: 'DL', desc: 'goods arriving' },
      { id: 'coupa_inv', label: 'Invoicing & Payment', code: 'IP', desc: 'bills and payments' },
      { id: 'approvals', label: 'Approvals', code: 'AP', desc: 'who signs off' },
      { id: 'materials', label: 'Material Group', code: 'MG', desc: 'what we buy' },
      { id: 'vendors', label: 'Vendor 360', code: 'VN', desc: 'who we buy from' },
    ],
  },
  {
    section: 'Data',
    items: [
      { id: 'detail', label: 'Detail Table', code: 'DT', desc: 'every line' },
      { id: 'master', label: 'Master', code: 'MS', desc: 'reference lists' },
      { id: 'custom', label: 'Custom', code: 'CU', desc: 'build your own' },
      { id: 'admin', label: 'Admin', code: 'AD', desc: 'settings and uploads' },
      { id: 'datacheck', label: 'Data Quality', code: 'DQ', desc: 'data checks' },
    ],
  },
];

/** Tabs that own their own second path segment (/admin/exclusions, /master/vendors). */
const SUBPATH_TABS = new Set<Tab>(['admin', 'master']);

/**
 * Combined cards: one slot, several figures, not clickable (21 Nov 2026).
 * The slot id is not a server KPI; the page asks for the parts instead.
 */
const SUMMARY_CARDS: Record<string, { title: string; items: { id: string; label: string }[] }> = {
  pr_approval_summary: {
    title: 'PR Approval',
    items: [
      { id: 'cycle_pr_approval', label: 'Avg PR approval' },
      { id: 'median_pr_approval', label: 'Median PR approval' },
      { id: 'pr_approval_lead_time', label: 'Approval lead time (SAP, median)' },
    ],
  },
  // Approvals (23 Nov 2026): the two approval cycles and the oldest wait, one card.
  approvals_summary: {
    title: 'Approval Cycle',
    items: [
      { id: 'cycle_pr_approval', label: 'Avg PR approval' },
      { id: 'cycle_po_approval', label: 'Avg PO approval' },
      { id: 'oldest_unreleased', label: 'Oldest unreleased PR' },
    ],
  },
  // Delivery (21 Nov 2026): the two lead-time cards in one, each line keeping
  // its Local / Import split.
  delivery_lt_summary: {
    title: 'Delivery Lead Time',
    items: [
      { id: 'cycle_delivery', label: 'Avg delivery LT (GR vs plan)' },
      { id: 'cycle_e2e', label: 'End to end (median, PR → GR)' },
    ],
  },
  // PO Analysis (21 Nov 2026): three "how long / how much on average" cards in one.
  po_cycle_value_summary: {
    title: 'Sourcing, Approval & PO Value',
    items: [
      { id: 'cycle_sourcing', label: 'Avg sourcing lead time' },
      { id: 'cycle_po_approval', label: 'Avg PO approval' },
      { id: 'avg_po_value_idr', label: 'Avg PO value' },
    ],
  },
};

const TAB_KPIS: Record<Tab, string[]> = {
  /**
   * Executive Summary. The first four are the headline tiles; the rest are the
   * two claims the page makes — concentration and fragmentation — computed
   * rather than written into the prose, so they cannot go stale.
   *
   * total_po_amount, po_line_items and unique_suppliers are REUSED, not
   * redefined: they already carry the purchase population (STO and deleted
   * excluded) and are already covered by the parity sweep. A second definition
   * of "committed value" is exactly how two pages come to disagree.
   */
  execsummary: [
    'total_po_amount', 'po_line_items', 'unique_suppliers', 'active_purch_groups',
    // The four cycle times, MOVED here from the Overview (1 Sep 2026) rather
    // than duplicated: they are gone from TAB_KPIS.executive and from
    // EXEC_SECTIONS below, so one page owns them and the two cannot drift.
    'cycle_pr_approval', 'cycle_sourcing', 'cycle_po_approval', 'cycle_delivery',
    'top5_category_share_pct', 'lines_under_25jt_pct', 'value_under_25jt_pct',
    'desks_for_80pct_value', 'vendors_for_80pct_value',
    'ho_share_value_pct', 'ho_share_lines_pct',
  ],
  // Ordered to mirror v1's page layouts.
  executive: [
    'open_po_commitment', 'grir_value', 'pr_pipeline_value', 'cycle_e2e',
    'emergency_pct_value', 'otd_vs_requested', 'demand_realism', 'expedite_effectiveness',
    'wbs_compliance',
    'total_pr_items', 'delivered_gr', 'open_items',
  ],
  openitems: [
    'pr_not_approved', 'pr_no_po', 'po_hold', 'lines_pending_po_approval',
    'po_not_delivered', 'open_items',
    'emergency_open', 'urgent_open', 'avg_unreleased_age', 'urgent_po_before_pr',
    'retro_po_rate', 'open_pr_no_wbs', 'open_pr_with_wbs',
    'commitment_over_60d',
  ],
  pr: [
    // pr_approval_summary is ONE card for four figures (21 Nov 2026):
    // cycle_pr_approval, median_pr_approval, pr_approval_lead_time and
    // avg_pr_line_value_idr - see SUMMARY_CARDS.
    'pr_approval_summary', 'max_pr_approval', 'unreleased_items', 'total_pr_items',
    'pr_to_po_conversion', 'approved_within_3d', 'oldest_unreleased',
    // pr_cancellation_rate and pr_deleted left this page on 7 Oct 2026: deleted
    // documents are excluded at load (exclusions.deleted_docs), so both could
    // only ever read 0 - a figure that says nothing was deleted.
    'emergency_urgent_share', 'at_risk_demand',
    'wbs_compliance', 'demand_realism', 'expedite_effectiveness', 'pending_pr_approvals',
    'valuation_coverage_pct', 'unique_requisitioners',
  ],
  po: [
    // po_cycle_value_summary = cycle_sourcing + cycle_po_approval +
    // avg_po_value_idr on one card (21 Nov 2026, SUMMARY_CARDS).
    'total_po_amount', 'total_po_count', 'po_cycle_value_summary',
    'po_line_items', 'unique_suppliers', 'grir_over_60d', 'commitment_over_60d',
    'lines_pending_po_approval', 'hold_po_lines', 'gr_coverage_pct',
    'pending_po_approvals', 'pr_po_price_variance', 'tail_spend_pct',
    'direct_po_share', 'sto_share', 'split_sourcing', 'po_irc',
    'tail_spend_po_pct', 'avg_value_per_po_usd', 'foreign_ccy_po_share',
  ],
  delivery: [
    // delivery_lt_summary = cycle_delivery + cycle_e2e (21 Nov 2026).
    'delivery_lt_summary', 'delivered_gr', 'reversal_rate',
    'otd_vs_requested',
  ],
  approvals: [
    // approvals_summary = cycle_pr_approval + cycle_po_approval +
    // oldest_unreleased on one card (23 Nov 2026, SUMMARY_CARDS).
    'approvals_summary', 'pending_pr_approvals', 'pending_po_approvals',
    'approved_within_3d', 'retro_po_rate',
    'worst_approver_gap', 'auto_release_share_pct',
  ],
  vendors: [],
  materials: [],
  coupa_src: [],
  coupa_inv: [],
  detail: [],
  master: [],
  custom: [],
  admin: [],
  datacheck: [],
};

const TAB_CHARTS: Record<Tab, string[]> = {
  execsummary: ['exec_value_by_category', 'exec_txn_size'],
  executive: ['status_mix', 'po_value_by_month', 'items_by_priority', 'aging_by_priority'],
  openitems: ['aging_severity_by_stage', 'aging_bands', 'open_by_priority', 'unapproved_by_category', 'unreleased_aging_buckets'],
  pr: [
    'pr_by_month', 'items_by_category', 'pr_approval_by_priority',
    'pr_approval_distribution', 'pr_plan_vs_gr', 'monthly_pr_no_po', 'pr_by_plant', 'wbs_by_plant',
    // v1's Outstanding-PR family + demand shape and first-layer aging (7 Aug 2026).
    'pr_items_by_area', 'pr_outstanding_by_company', 'pr_outstanding_by_porg',
    'pr_outstanding_by_pgrp', 'pr_layer1_aging_by_priority',
  ],
  po: [
    'po_amount_by_area', 'po_amount_by_matcat', 'po_value_by_month', 'po_value_by_category',
    'po_by_plant', 'po_value_by_purch_org', 'po_value_by_pgrp', 'pr_status_by_pgrp',
    'sourcing_by_priority', 'po_approval_by_priority', 'po_approval_distribution',
    'sourcing_by_category', 'commitment_aging',
    // v1's value-bracket and buyer-desk family (7 Aug 2026).
    'po_bracket_value', 'po_bracket_count', 'po_issued_by', 'po_by_creator', 'po_items_by_pgrp',
    'po_count_by_category',
  ],
  delivery: [
    'delivery_ordered_vs_received', 'delivery_by_category', 'delivery_by_priority',
    'delivery_distribution', 'e2e_by_month', 'e2e_by_category', 'movement_mix',
  ],
  approvals: ['pending_pr_by_pic', 'pending_po_by_pic'],
  vendors: [],
  materials: [],
  coupa_src: [],
  coupa_inv: [],
  detail: [],
  master: [],
  custom: [],
  admin: [],
  datacheck: [],
};

// v1's Overview is three titled sections; ids not listed fall into 'Overview'
// so user-added cards keep appearing. Slot membership survives layout edits.
const EXEC_SECTIONS: { title: string; ids: string[] }[] = [
  {
    title: '📊 Executive Summary',
    ids: [
      'open_po_commitment', 'grir_value', 'pr_pipeline_value', 'cycle_e2e',
      'emergency_pct_value', 'otd_vs_requested', 'demand_realism',
      'expedite_effectiveness', 'wbs_compliance',
    ],
  },
  {
    title: '📋 Overview',
    ids: [
      'total_pr_items', 'delivered_gr', 'open_items',
    ],
  },
];

// v1's status donut; every other chart stays a bar.
const DONUT_CHARTS = new Set(['status_mix', 'po_amount_by_area', 'po_value_by_pgrp']);

// Cards that render v1's wide layout (value left, breakdown rows right).
const TAB_WIDE_IDS: Partial<Record<Tab, string[]>> = {
  executive: ['total_pr_items', 'delivered_gr', 'open_items'],
  openitems: [
    'pr_not_approved', 'pr_no_po', 'po_hold', 'lines_pending_po_approval',
    'po_not_delivered', 'open_items',
  ],
};

// Charts whose bucket key maps onto a global-filter dimension (Alt-click filters).
const CHART_FILTER_DIM: Record<string, 'monthKey' | 'plant' | 'purchOrg'> = {
  po_value_by_month: 'monthKey',
  pr_by_month: 'monthKey',
  e2e_by_month: 'monthKey',
  monthly_pr_no_po: 'monthKey',
  delivery_ordered_vs_received: 'monthKey',
  po_by_plant: 'plant',
  pr_by_plant: 'plant',
  wbs_by_plant: 'plant',
  po_value_by_purch_org: 'purchOrg',
};

// Which validation findings surface inline on which tab (G1.5). The Data Check
// tab always shows everything; these are the "you should know while reading
// this page" callouts.

/**
 * Boundary for a lazily-loaded page. The fallback is the same spinner the
 * panels use, inside a panel-sized box so the sidebar and header do not jump
 * while the chunk downloads (typically one cached round trip, once per page
 * per deployment).
 */
function PageChunk({ children, tab }: { children: React.ReactNode; tab?: Tab }) {
  return (
    // The boundary is INSIDE main, so a page that throws does not take the header
    // and sidebar with it and the user can still navigate away.
    <ErrorBoundary resetKey={tab}>
      <Suspense fallback={<div className="panel" style={{ minHeight: 220 }}><div className="spinner" /></div>}>
        {children}
      </Suspense>
    </ErrorBoundary>
  );
}
const TAB_FINDINGS: Partial<Record<Tab, string[]>> = {
  pr: ['V-M01', 'V-R03', 'V-R04'],
  po: ['V-B01', 'V-B02', 'V-B03'],
  delivery: ['V-M03', 'V-B07'],
  openitems: ['V-B04'],
};

type ThemeMode = 'auto' | 'light' | 'dark';
function applyTheme(mode: ThemeMode) {
  if (mode === 'auto') delete document.documentElement.dataset['theme'];
  else document.documentElement.dataset['theme'] = mode;
  try { localStorage.setItem('pct_theme', mode); } catch { /* private mode */ }
}

export default function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const route = useRoute();
  const tab = route.tab;
  const [gf, setGf] = useState<GlobalFilterState>(EMPTY_FILTER);
  const [dataset, setDataset] = useState<DatasetCurrent | null>(null);
  const [kpis, setKpis] = useState<Kpi[]>([]);
  /**
   * The Open Items total, from the Open Items page's own endpoint.
   *
   * The badge used to add three KPIs together - pr_not_approved + pr_no_po +
   * open_items - on the fact tables, while the page it links to counts its
   * stages on the detail view. Two computations of one figure, and they
   * disagreed by 20 on the reference dataset with the page one click away.
   * Reading the page's number is the only way the badge and the page it names
   * cannot differ.
   */
  const [openTotal, setOpenTotal] = useState<number | null>(null);
  const [drill, setDrill] = useState<{ token: string; label: string } | null>(null);
  const [detailInit, setDetailInit] = useState<{ params: Record<string, string>; label: string } | null>(null);
  const [findings, setFindings] = useState<Finding[]>([]);
  const [editing, setEditing] = useState(false);
  const { layout, update: updateLayout } = useTabLayout(tab);
  const [savedCustom, setSavedCustom] = useState<{ kpis: any[]; charts: any[] }>({ kpis: [], charts: [] });
  const [chartCatalog, setChartCatalog] = useState<{ chartId: string; title?: string }[]>([]);
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try { return (localStorage.getItem('pct_theme') as ThemeMode) ?? 'auto'; } catch { return 'auto'; }
  });
  useEffect(() => { applyTheme(theme); }, [theme]);
  /** An Admin's title-edit mode (23 Oct 2026): every title shows a ✎. */
  const [titleEdit, setTitleEdit] = useState(false);
  const [currency, setCurrency] = useState<'USD' | 'IDR'>(() => {
    try { return (localStorage.getItem('pct_currency') as 'USD' | 'IDR') ?? 'USD'; } catch { return 'USD'; }
  });
  useEffect(() => { try { localStorage.setItem('pct_currency', currency); } catch { /* private mode */ } }, [currency]);

  const onDrill = useCallback((token: string, label: string) => setDrill({ token, label }), []);
  // Plain-language help layer (page intros, key terms, "in plain words" lines,
  // takeaways). On by default for newcomers; experts can switch it off and the
  // choice is remembered on this browser.
  const [help, setHelp] = useState<boolean>(() => {
    try { return localStorage.getItem('pct_help') !== 'off'; } catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem('pct_help', help ? 'on' : 'off'); } catch { /* private mode */ }
  }, [help]);

  useEffect(() => {
    api
      .get<Me>('/api/v1/me')
      .then(setMe)
      .catch(() => setMe(null))
      .finally(() => setAuthChecked(true));
  }, []);

  // Tell the Hub SDK who is signed in - on sign-in, after the SSO callback and
  // on a restored session alike, since all three arrive here as `me`.
  useEffect(() => { if (me) hubIdentify(me); }, [me]);

  useEffect(() => {
    if (!me) return;
    api.get<DatasetCurrent>('/api/v1/dataset/current').then((d) => {
      /*
       * Every page opens on the current year (requested 7 Oct 2026). "Current"
       * is the DATA's year - its as-of date - not the browser's calendar: on
       * 2 January a dataset that runs to 31 December would otherwise open on
       * an empty year. Set in the same update as the dataset, so the first
       * request every page makes already carries it rather than loading all
       * years and then again. A Year the reader already chose is kept, and
       * "Clear all" in the bar still shows every year.
       */
      const y = (d.asOfDate ?? '').slice(0, 4);
      if (/^[0-9]{4}$/.test(y)) setGf((cur) => (cur.year.length > 0 ? cur : { ...cur, year: [y] }));
      setDataset(d);
    }).catch(() => undefined);
  }, [me]);

  // Saved custom cards are only needed where they can appear: the Custom page,
  // the layout editor, or a page that has pinned one. The chart catalogue is
  // only read by the layout editor and the builder. Neither belongs in the
  // first paint of Overview.
  const needsCustom = tab === 'custom' || editing
    || layout.customKpis.length > 0 || layout.customCharts.length > 0;
  const needsCatalog = tab === 'custom' || editing;
  const loadedCustom = useRef(false);
  const loadedCatalog = useRef(false);

  useEffect(() => {
    if (!me || !needsCustom || loadedCustom.current) return;
    loadedCustom.current = true;
    api.get<{ specs: { kpis: any[]; charts: any[] } }>('/api/v1/custom/saved')
      .then((d) => setSavedCustom(d.specs ?? { kpis: [], charts: [] }))
      .catch(() => { loadedCustom.current = false; });
  }, [me, needsCustom]);

  useEffect(() => {
    if (!me || !needsCatalog || loadedCatalog.current) return;
    loadedCatalog.current = true;
    api.get<{ charts: { chartId: string; title?: string }[] }>('/api/v1/chart')
      .then((d) => setChartCatalog(d.charts))
      .catch(() => { loadedCatalog.current = false; });
  }, [me, needsCatalog]);

  // Inline anomaly banners (G1.5): the findings for the published version.
  useEffect(() => {
    if (!me || !dataset || dataset.datasetVersionId === null) return;
    api
      .get<{ findings: Finding[] }>(`/api/v1/dataset/${dataset.datasetVersionId}/validation`)
      .then((d) => setFindings(d.findings))
      .catch(() => setFindings([]));
  }, [me, dataset]);

  /**
   * The Delivery page's own Vendor Type filter (21 Nov 2026): Local = vendor
   * code LN..., Import = IN.... Page-local on purpose - kept in the global bar it
   * would silently narrow every other page, none of which shows the control.
   */
  const [deliveryVt, setDeliveryVt] = useState<'' | 'local' | 'import'>('');
  const gfQuery = [globalFilterQuery(gf), tab === 'delivery' && deliveryVt ? `vendorType=${deliveryVt}` : '']
    .filter((x) => x !== '').join('&');

  /**
   * KPIs are fetched PER PAGE, and again on every page change.
   *
   * Previously one request pulled all 71 KPIs once and every page read from
   * that snapshot, so opening the dashboard paid for pages nobody visited, and
   * — the reason this changed — the figures were whatever they had been at
   * first paint. Moving between pages after a recompute or a filter change
   * showed stale numbers until a manual reload.
   *
   * Values already fetched stay on screen while the new request is in flight,
   * so navigation never flashes empty cards; each response is merged over the
   * cache. The cache is keyed by dataset version AND filter, so it is dropped
   * whenever either changes — a stale value from a previous filter must never
   * survive into a page opened after it.
   */
  const cacheKey = `${dataset?.datasetVersionId ?? 'none'}|${gfQuery}`;
  const cacheKeyRef = useRef(cacheKey);
  const [kpiLoading, setKpiLoading] = useState(false);

  // Always requested, whatever the page: the header item count and the Open
  // Items badge are chrome, and would otherwise be blank until their own page
  // was opened.
  const CHROME_KPIS = ['total_pr_items', 'pr_not_approved', 'pr_no_po', 'open_items'];
  /** A slot that is a combined card asks for its parts. */
  const partsOf = (slot: string): string[] => SUMMARY_CARDS[slot]?.items.map((x) => x.id) ?? [slot];

  /**
   * The id list as a STRING, deliberately — the effect below keys on its
   * content, not on an array's identity.
   *
   * useTabLayout re-fetches the saved layout on every page change, so `layout`
   * arrives as a fresh object shortly after the page opens. Keying on identity
   * therefore fired the request twice per navigation. With a content key the
   * second pass is a no-op whenever the resolved ids are unchanged, which is
   * every page that has not been customised; a customised layout still issues
   * a correcting second request rather than rendering the wrong cards.
   */
  const neededKey = useMemo(() => {
    const slots = applyLayout(TAB_KPIS[tab], layout, 'kpi');
    // Layout can swap a slot for a different KPI — ask for what is shown.
    return [...new Set([...slots.flatMap((sl) => partsOf(layout.replaced[sl] ?? sl)), ...CHROME_KPIS])].join(',');
  }, [tab, layout]);

  useEffect(() => {
    if (!me) return;
    // Wait for the published version: it is half the cache key, so fetching
    // before it lands means one request against key "none" and an immediate
    // second one against the real key. There is also nothing to show without a
    // dataset — the page renders "No data yet".
    if (!dataset || dataset.datasetVersionId === null) return;
    if (cacheKeyRef.current !== cacheKey) {
      cacheKeyRef.current = cacheKey;
      setKpis([]);
    }
    if (neededKey === '') return;

    let cancelled = false;
    setKpiLoading(true);
    const qs = new URLSearchParams(gfQuery);
    qs.set('ids', neededKey);
    api
      .get<{ kpis: Kpi[] }>(`/api/v1/kpi?${qs.toString()}`)
      .then((d) => {
        if (cancelled) return;
        setKpis((prev) => {
          const byId = new Map(prev.map((k) => [k.kpiId, k]));
          for (const k of d.kpis) byId.set(k.kpiId, k);
          return [...byId.values()];
        });
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setKpiLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [me, dataset, cacheKey, gfQuery, neededKey]);

  useEffect(() => {
    if (!me || !dataset || dataset.datasetVersionId === null) return undefined;
    let cancelled = false;
    api
      .get<{ totalOpen: number }>(`/api/v1/openitems/summary${gfQuery ? `?${gfQuery}` : ''}`)
      .then((d) => { if (!cancelled) setOpenTotal(d.totalOpen); })
      .catch(() => { if (!cancelled) setOpenTotal(null); });
    return () => { cancelled = true; };
  }, [me, dataset, gfQuery]);

  // A page opened from a URL the user has no access to must not render blank.
  const allowedTabs = useMemo(
    () => NAV_GROUPS.flatMap((g) => g.items)
      .filter((t) => !me?.pages || (me.pages[t.id] ?? 'none') !== 'none')
      .map((t) => t.id),
    [me],
  );
  useEffect(() => {
    if (!me || allowedTabs.length === 0) return;
    if (!allowedTabs.includes(tab)) {
      navigate(allowedTabs.includes(DEFAULT_TAB) ? DEFAULT_TAB : allowedTabs[0]!, null, true);
    }
  }, [me, tab, allowedTabs]);

  // An unknown or malformed path (/not-a-real-page, /overview/stray) renders
  // the default page — so rewrite the address bar to match what is on screen,
  // or a reload and a bookmark would disagree with it.
  //
  // SUBPATH_TABS are excluded because they own their second segment and
  // canonicalise it themselves. This was a bare `tab === 'admin'` and adding
  // Master silently broke it: every /master/<id> was rewritten back to /master
  // the moment it was set, so the sub-nav appeared to do nothing at all. A
  // named set is the fix, so the next page with sub-pages cannot forget.
  useEffect(() => {
    if (!me || SUBPATH_TABS.has(tab)) return;
    if (window.location.pathname !== hrefFor(tab)) navigate(tab, null, true);
  }, [me, tab, route.sub]);

  // Opening a page part-scrolled is disorienting — the browser only restores a
  // position for real navigations, and these are pushState.
  useEffect(() => { window.scrollTo(0, 0); }, [tab, route.sub]);

  if (!authChecked) {
    return <div className="center-msg"><div className="spinner" />Loading…</div>;
  }
  if (!me) return <Login onSignedIn={setMe} />;

  // An admin-issued default password must be rotated first: the API refuses
  // every other endpoint until it is, so there is nothing useful to render.
  if (me.mustChangePassword) return <ChangePassword me={me} onDone={setMe} />;

  // A newly provisioned SSO user is authenticated but has no data scope.
  if (me.scope.length === 0) {
    return (
      <div className="login-wrap">
        <div className="login">
          <h1>No data access granted</h1>
          <p className="sub">
            You are signed in as {me.email}, but your account has no data scope yet. Ask an
            administrator to grant access to the plants and purchasing organisations you need.
          </p>
          <button className="btn secondary" onClick={() => void logout()}>Sign out</button>
        </div>
      </div>
    );
  }

  // G4: the user's layout reorders/hides/swaps the tab's default slots.
  const kpiSlots = applyLayout(TAB_KPIS[tab], layout, 'kpi');
  const chartSlots = applyLayout(TAB_CHARTS[tab], layout, 'chart');
  const visibleKpis = kpiSlots
    // A combined card is shown once its first part has arrived; it renders
    // its own lines (KpiSummaryCard), so this kpi is only the presence check.
    .map((slot) => ({ slot, kpi: kpis.find((k) => k.kpiId === partsOf(layout.replaced[slot] ?? slot)[0]) }))
    .filter((x): x is { slot: string; kpi: Kpi } => x.kpi !== undefined);
  const shownCustomKpis = savedCustom.kpis.filter((k) => layout.customKpis.includes(k.title));
  const shownCustomCharts = savedCustom.charts.filter((c) => layout.customCharts.includes(c.title));

  const totalItemsBadge = (() => {
    const k = kpis.find((x) => x.kpiId === 'total_pr_items');
    return k?.value !== null && k?.value !== undefined ? Number(k.value) : null;
  })();
  const dataCheckCount = findings.filter((f) => f.severity === 'WARNING' || f.severity === 'CAVEAT' || f.severity === 'BLOCKER').length;

  const isAdmin = me.roles.includes('admin');
  const pageTitle = NAV_GROUPS.flatMap((g) => g.items).find((i) => i.id === tab)?.label ?? '';
  const takeaways = takeawaysFor(tab, kpis, findings, currency, onDrill);

  return (
    <LabelProvider page={tab} editing={isAdmin && titleEdit}>
    <div className={help ? 'app' : 'app hide-help'}>
      {/* v1's .bar: navy sticky header */}
      <div className="topbar">
        <span className="brand-tile"><BrandMark size={20} /></span>
        <h1>Procurement <span className="grad-text">Control Tower</span></h1>
        {totalItemsBadge !== null && <span className="hdr-badge">{formatNumber(totalItemsBadge)} items</span>}
        {dataCheckCount > 0 && (
          <button className="hdr-chip" onClick={() => navigate('datacheck')} title="Open Data Quality">
            ⚠ Data Check ({dataCheckCount})
          </button>
        )}
        <span className="spacer" />
        <span className="who">
          {me.displayName} · {me.roles.join(', ')}
        </span>
        <button
          className="tbtn"
          title="Display currency: money cards and charts switch when an exact per-line conversion exists"
          onClick={() => setCurrency(currency === 'USD' ? 'IDR' : 'USD')}
        >
          {currency === 'USD' ? '$ USD' : 'Rp IDR'}
        </button>
        <a
          className="tbtn"
          href="/api/v1/snapshot"
          download
          onClick={() => hubTrack('snapshot_downloaded')}
          title="Download a static HTML snapshot of the current dashboard (frozen figures, your data scope)"
        >
          ⤓ Snapshot
        </a>
        <button
          className="tbtn"
          aria-pressed={help}
          title="Plain-language help: page intros, key terms, 'in plain words' lines and takeaways"
          onClick={() => setHelp(!help)}
        >
          ? Help{help ? ': on' : ': off'}
        </button>
        <button
          className="tbtn"
          title="Theme: auto follows your system"
          onClick={() => setTheme(theme === 'auto' ? 'light' : theme === 'light' ? 'dark' : 'auto')}
        >
          {theme === 'auto' ? '◑ Auto' : theme === 'light' ? '☀ Light' : '☾ Dark'}
        </button>
        {isAdmin && (
          <button
            className="tbtn"
            aria-pressed={titleEdit}
            title="Rename section and card titles - a rename applies to every user"
            style={titleEdit ? { background: 'var(--accent)', borderColor: 'var(--accent)' } : undefined}
            onClick={() => setTitleEdit(!titleEdit)}
          >
            ✎ Titles{titleEdit ? ': on' : ''}
          </button>
        )}
        <button className="tbtn" onClick={() => void logout()}>
          Sign out
        </button>
      </div>
      {isAdmin && titleEdit && (
        <div className="lbl-bar" role="status">
          <strong>Title editing is on.</strong> Click ✎ beside any section or card title to rename it —
          the new name applies to every user straight away. A solid ✎ marks a title already renamed;
          open it to reset it. Click <em>✎ Titles: on</em> again to finish.
        </div>
      )}

      {dataset && dataset.datasetVersionId !== null ? (
        <FreshnessBanner data={dataset} />
      ) : (
        <div className="freshness" data-state="stale">
          <span className="dot" aria-hidden="true" />
          <strong>No dataset published</strong>
          <span className="muted">— run an ingestion to load the SAP exports.</span>
        </div>
      )}

      <div className="shell">
        {/* v1's .sb sidebar: grouped nav, orange active border, open-items badge */}
        <nav className="sb" role="tablist" aria-orientation="vertical">
          {NAV_GROUPS.map((g) => {
            // Pages the user has no access to are not rendered at all (011).
            // An absent map (older API) means "show everything", so a version
            // skew can never lock a user out of their own dashboard.
            const items = g.items.filter(
              (t) => !me.pages || (me.pages[t.id] ?? 'none') !== 'none',
            );
            if (items.length === 0) return null;
            return (
            <div key={g.section}>
              <div className="nsec">{g.section}</div>
              {items.map((t) => {
                const openBadge = t.id === 'openitems' ? (openTotal ?? 0) : 0;
                return (
                  // An anchor, not a button: the address bar now reflects the
                  // page, so ctrl/cmd/middle-click should open it in a new tab
                  // and "copy link" should produce something that works.
                  <a
                    key={t.id}
                    href={hrefFor(t.id)}
                    className="ni"
                    role="tab"
                    aria-selected={tab === t.id}
                    aria-current={tab === t.id ? 'page' : undefined}
                    onClick={linkHandler(t.id)}
                  >
                    <span className="ic" aria-hidden="true">{t.code}</span>
                    <span className="ni-l">{t.label}<span className="ni-d">{t.desc}</span></span>
                    {openBadge > 0 && <span className="tab-badge">{formatNumber(openBadge)}</span>}
                  </a>
                );
              })}
            </div>
            );
          })}
        </nav>

      <div className="content">
      {dataset?.datasetVersionId != null && <GlobalFilterBar
          value={gf}
          onChange={setGf}
          datasetVersionId={dataset.datasetVersionId}
        />}
      <main>
        <PageIntro tab={tab} title={pageTitle} takeaways={dataset?.datasetVersionId != null ? takeaways : undefined} />
        {/*
          Admin first, ahead of the no-dataset gate: it is where the first
          dataset is loaded, so a brand-new installation (production, 12 Nov
          2026) could not reach it at all. It needs no dataset of its own.
        */}
        {tab === 'admin' ? (
          <PageChunk tab={tab}>
            <AdminTab
              isAdmin={me.roles.includes('admin')}
              canIngest={me.capabilities.includes('ingest')}
              section={route.sub}
              onSection={(id) => navigate('admin', id)}
            />
          </PageChunk>
        ) : dataset?.datasetVersionId == null ? (
          <div className="panel">
            <h2>No data yet</h2>
            {me.capabilities.includes('ingest') ? (
              <p className="note">
                Load the SAP exports first:{' '}
                <a href={hrefFor('admin')} onClick={linkHandler('admin')}>Admin → SAP Data Upload</a>
                {' '}(upload the files, or <b>Sync now</b> in SAP Data Sync).
              </p>
            ) : (
              <p className="note">The SAP data has not been loaded yet. Ask a PCT administrator.</p>
            )}
          </div>
        ) : tab === 'execsummary' ? (
          <>
            {/*
              The same view picker and edit bar the other pages get. Its adders
              are hidden: this page's sections are a fixed set, so the "+ Add…"
              pickers would be empty dropdowns inviting a click that does
              nothing. Hide, move, restore and reset all still apply.
            */}
            {/* Admin only (21 Nov 2026): the layout is one per page for every
                user (049), so only an Admin arranges it. */}
            {isAdmin && (
            <LayoutEditBar
              editing={editing}
              setEditing={setEditing}
              layout={layout}
              update={updateLayout}
              kpiOptions={[]}
              chartOptions={[]}
              customOptions={{ kpis: [], charts: [] }}
              showAdders={false}
            />
            )}
            <PageChunk tab={tab}>
            <ExecSummaryTab
              kpis={kpis}
              onDrill={onDrill}
              currency={currency}
              // poDateRange, NOT prDateRange: requisitions here reach back to
              // 2023 while the orders are 2026, and this page reports orders.
              asOfDate={dataset?.poDateRange?.to ?? dataset?.asOfDate ?? null}
              firstDate={dataset?.poDateRange?.from ?? null}
              filterQuery={gfQuery}
              overviewKpis={TAB_KPIS.executive}
              overviewCharts={TAB_CHARTS.executive}
              layout={layout}
              update={updateLayout}
              editing={editing}
            />
            </PageChunk>
          </>
        ) : tab === 'openitems' ? (
          /*
            Open Items has its own page (redesign, 16 Sep 2026): a stage
            pipeline with a stated conclusion rather than a wall of equal tiles.
            It reads the same TAB_KPIS.openitems values the tiles used, so the
            KPI fetch above is unchanged and no figure was dropped.
          */
          <PageChunk tab={tab}>
            <OpenItemsTab
              kpis={kpis}
              findings={findings}
              onDrill={onDrill}
              currency={currency}
              asOfDate={dataset?.asOfDate ?? null}
              filterQuery={gfQuery}
            />
          </PageChunk>
        ) : tab === 'vendors' ? (
          <PageChunk tab={tab}><VendorsTab onDrill={onDrill} filterQuery={gfQuery} currency={currency} /></PageChunk>
        ) : tab === 'materials' ? (
          <PageChunk tab={tab}><MaterialsTab onDrill={onDrill} filterQuery={gfQuery} currency={currency} /></PageChunk>
        ) : tab === 'coupa_src' ? (
          <PageChunk tab={tab}><CoupaSourcingTab /></PageChunk>
        ) : tab === 'coupa_inv' ? (
          <PageChunk tab={tab}>
            <CoupaInvoicesTab
              currency={currency}
              layout={layout}
              updateLayout={updateLayout}
              editing={editing}
              setEditing={setEditing}
              isAdmin={isAdmin}
            />
          </PageChunk>
        ) : tab === 'custom' ? (
          <PageChunk tab={tab}><CustomTab onDrill={onDrill} currency={currency} /></PageChunk>
        ) : tab === 'master' ? (
          <PageChunk tab={tab}>
            <MasterTab
              section={route.sub}
              onSection={(id) => navigate('master', id)}
            />
          </PageChunk>
        ) : tab === 'detail' ? (
          <DetailTable
            key={detailInit ? JSON.stringify(detailInit.params) : 'plain'}
            initial={detailInit?.params}
            initialLabel={detailInit?.label}
            globalQuery={gfQuery}
          />
        ) : tab === 'datacheck' ? (
          <DataCheck versionId={dataset.datasetVersionId} />
        ) : (
          <>
            {tab === 'delivery' && (
              <div className="gf-bar" style={{ marginBottom: '.6rem' }}>
                <span className="gf-label">Filter</span>
                <label className="ms-filter" title="Local = SAP vendor code LN…, Import = IN… - applies to every card, chart and drill on this page">
                  <span className="gf-label">Vendor Type</span>
                  <select className="dt-search" value={deliveryVt} aria-label="Vendor Type"
                    onChange={(e) => setDeliveryVt(e.target.value as '' | 'local' | 'import')}>
                    <option value="">All</option>
                    <option value="local">Local</option>
                    <option value="import">Import</option>
                  </select>
                </label>
                {deliveryVt !== '' && (
                  <button className="gf-btn gf-clear" onClick={() => setDeliveryVt('')}>Clear</button>
                )}
              </div>
            )}
            {/* Admin only, and shared by every user (049). Custom items stay out
                of the adders: they belong to whoever saved them, so a shared
                layout could not show them to anyone else. */}
            {isAdmin && (
            <LayoutEditBar
              editing={editing}
              setEditing={setEditing}
              layout={layout}
              update={updateLayout}
              kpiOptions={kpis.map((k) => ({ id: k.kpiId, title: k.title })).sort((a, b) => a.title.localeCompare(b.title))}
              chartOptions={chartCatalog.map((c) => ({ id: c.chartId, title: c.title ?? c.chartId }))}
              customOptions={{ kpis: [], charts: [] }}
            />
            )}
            {(TAB_FINDINGS[tab] ?? []).length > 0 && findings.length > 0 && (
              <div className="anomaly-strip">
                {findings
                  .filter((f) => (TAB_FINDINGS[tab] ?? []).includes(f.ruleId))
                  .filter((f) => f.severity === 'WARNING' || f.severity === 'CAVEAT')
                  .slice(0, 3)
                  .map((f, i) => (
                    <p key={`${f.ruleId}-${i}`} className="anomaly">
                      <span className={`sev sev-${f.severity}`}>{f.severity}</span> {f.message}
                    </p>
                  ))}
              </div>
            )}
            {(visibleKpis.length > 0 || shownCustomKpis.length > 0) && (tab === 'executive' ? (
              <>
                {EXEC_SECTIONS.map((sec) => {
                  const inSec = visibleKpis.filter(({ slot }) => sec.ids.includes(slot));
                  if (inSec.length === 0) return null;
                  // v1's Overview row: the three wide cards first, cycles below.
                  const isOverviewSec = sec.title.includes('Overview');
                  const wideIds = TAB_WIDE_IDS['executive'] ?? [];
                  const wide = isOverviewSec ? inSec.filter(({ slot }) => wideIds.includes(slot)) : [];
                  const rest = isOverviewSec ? inSec.filter(({ slot }) => !wideIds.includes(slot)) : inSec;
                  const controls = (slot: string) => editing && (
                    <LayoutControls
                      id={slot} kind="kpi" layout={layout} update={updateLayout}
                      currentIds={kpiSlots}
                      swapOptions={kpis.map((x) => ({ id: x.kpiId, title: x.title })).sort((a, b) => a.title.localeCompare(b.title))}
                    />
                  );
                  return (
                    <div key={sec.title}>
                      <h2 className="sec-h">
                        <Lbl k={`sec:${sec.title}`}>{sec.title}</Lbl>
                        {isOverviewSec && dataset?.prDateRange && (
                          <span className="sec-sub">
                            PR Date: {dataset.prDateRange.from} → {dataset.prDateRange.to}
                          </span>
                        )}
                      </h2>
                      {wide.length > 0 && (
                        <div className="ovc-grid">
                          {wide.map(({ slot, kpi: k }) => (
                            <div key={slot} className={editing ? 'ly-slot' : undefined}>
                              {controls(slot)}
                              <OverviewCard kpi={k} onDrill={onDrill} />
                            </div>
                          ))}
                        </div>
                      )}
                      <div className="kpi-grid" style={{ marginBottom: '1rem' }}>
                        {rest.map(({ slot, kpi: k }) => (
                          <div key={slot} className={editing ? 'ly-slot' : undefined}>
                            {controls(slot)}
                            <KpiCard kpi={k} onDrill={onDrill} currency={currency} />
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
                {/* anything user-added or not in a named section */}
                {(() => {
                  const secIds = new Set(EXEC_SECTIONS.flatMap((x) => x.ids));
                  const rest = visibleKpis.filter(({ slot }) => !secIds.has(slot));
                  if (rest.length === 0 && shownCustomKpis.length === 0) return null;
                  return (
                    <div className="kpi-grid" style={{ marginBottom: '1rem' }}>
                      {rest.map(({ slot, kpi: k }) => (
                        <div key={slot} className={editing ? 'ly-slot' : undefined}>
                          {editing && (
                            <LayoutControls
                              id={slot} kind="kpi" layout={layout} update={updateLayout}
                              currentIds={kpiSlots}
                              swapOptions={kpis.map((x) => ({ id: x.kpiId, title: x.title })).sort((a, b) => a.title.localeCompare(b.title))}
                            />
                          )}
                          <KpiCard kpi={k} onDrill={onDrill} currency={currency} />
                        </div>
                      ))}
                      {shownCustomKpis.map((spec) => (
                        <Suspense key={`cu-${spec.title}`} fallback={null}>
                          <Suspense fallback={null}>
                      <CustomKpiCard spec={spec} onDrill={onDrill} onRemove={() => undefined} currency={currency} />
                    </Suspense>
                        </Suspense>
                      ))}
                    </div>
                  );
                })()}
                {/* v1's 🔥 Open Items — Action Required strip */}
                <h2 className="sec-h">🔥 <Lbl>Open Items — Action Required</Lbl> <span className="sec-sub">click a card to see the rows · full page under Open Items</span></h2>
                <div className="act-grid">
                  {([
                    ['pr_not_approved', 'Unapproved PRs', 'var(--crit)', 'avg_wait', 'Avg wait'],
                    ['pr_no_po', 'No PO', '#c2410c', 'avg_wait', 'Avg sourcing wait'],
                    ['po_not_delivered', 'No GR', '#1d4ed8', 'avg_po_appr', 'Avg PO approval'],
                  ] as const).map(([id, label, color, waitKey, waitLabel]) => {
                    const k = kpis.find((x) => x.kpiId === id);
                    if (!k || k.value === null) return null;
                    const wait = k.detail?.[waitKey];
                    return (
                      <button
                        key={id}
                        className="act-card"
                        style={{ ['--c' as string]: color }}
                        onClick={() => k.drillToken && onDrill(k.drillToken, k.title)}
                      >
                        <span className="act-v">{formatNumber(Number(k.value))}</span>
                        <span className="act-l"><Lbl>{label}</Lbl></span>
                        {wait !== null && wait !== undefined && (
                          <span className="act-wait">{waitLabel}: {formatNumber(Number(wait))} days</span>
                        )}
                        <span className="act-go" onClick={(e) => { e.stopPropagation(); navigate('openitems'); }}>
                          View Details →
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              <>
              {(TAB_WIDE_IDS[tab] ?? []).length > 0 && (
                <div className="ovc-grid">
                  {visibleKpis
                    .filter(({ slot }) => (TAB_WIDE_IDS[tab] ?? []).includes(slot))
                    .map(({ slot, kpi: k }) => (
                      <div key={slot} className={editing ? 'ly-slot' : undefined}>
                        {editing && (
                          <LayoutControls
                            id={slot} kind="kpi" layout={layout} update={updateLayout}
                            currentIds={kpiSlots}
                            swapOptions={kpis.map((x) => ({ id: x.kpiId, title: x.title })).sort((a, b) => a.title.localeCompare(b.title))}
                          />
                        )}
                        <OverviewCard kpi={k} onDrill={onDrill} />
                      </div>
                    ))}
                </div>
              )}
              {/* What the card dots mean (27 Nov 2026). */}
              {tab === 'pr' && <DotLegend />}
              <div className="kpi-grid" style={{ marginBottom: '1rem' }}>
                {visibleKpis
                  .filter(({ slot }) => !(TAB_WIDE_IDS[tab] ?? []).includes(slot))
                  .map(({ slot, kpi: k }) => (
                  <div key={slot} className={editing ? 'ly-slot' : undefined}>
                    {editing && (
                      <LayoutControls
                        id={slot}
                        kind="kpi"
                        layout={layout}
                        update={updateLayout}
                        currentIds={kpiSlots}
                        swapOptions={kpis.map((x) => ({ id: x.kpiId, title: x.title })).sort((a, b) => a.title.localeCompare(b.title))}
                      />
                    )}
                    {SUMMARY_CARDS[slot] ? (
                      <KpiSummaryCard
                        id={slot}
                        title={SUMMARY_CARDS[slot]!.title}
                        currency={currency}
                        items={SUMMARY_CARDS[slot]!.items.map((x) => ({
                          label: x.label, kpi: kpis.find((kk) => kk.kpiId === x.id),
                        }))}
                      />
                    ) : (
                      <KpiCard kpi={k} onDrill={onDrill} currency={currency} />
                    )}
                  </div>
                ))}
                {shownCustomKpis.map((spec) => (
                  <div key={`cu-${spec.title}`} className={editing ? 'ly-slot' : undefined}>
                    {editing && (
                      <button
                        className="ly-btn ly-hide" style={{ position: 'absolute', top: 2, right: 2, zIndex: 2 }}
                        title="Remove from this tab"
                        onClick={() => updateLayout((cur) => ({ ...cur, customKpis: cur.customKpis.filter((t) => t !== spec.title) }))}
                      >✕</button>
                    )}
                    <CustomKpiCard spec={spec} onDrill={onDrill} onRemove={() => undefined} currency={currency} />
                  </div>
                ))}
              </div>
              </>
            ))}
            <div className="chart-grid">
              {chartSlots.map((c) => (
                <div key={c} className={editing ? 'ly-slot' : undefined}>
                  {editing && (
                    <LayoutControls id={c} kind="chart" layout={layout} update={updateLayout} currentIds={chartSlots} />
                  )}
                <ChartPanel
                  chartId={c}
                  onDrill={onDrill}
                  filterQuery={gfQuery}
                  variant={DONUT_CHARTS.has(c) ? 'doughnut' : 'bar'}
                  currency={currency}
                  onApplyFilter={
                    CHART_FILTER_DIM[c]
                      ? (bucketKey) => {
                          const dim = CHART_FILTER_DIM[c]!;
                          setGf((cur) => {
                            if (cur[dim].includes(bucketKey)) return cur;
                            const next = { ...cur, [dim]: [...cur[dim], bucketKey] };
                            // A clicked month outside the chosen years would
                            // intersect to nothing; widen the years to hold it.
                            const y = bucketKey.slice(0, 4);
                            if (dim === 'monthKey' && cur.year.length > 0 && !cur.year.includes(y)) {
                              next.year = [...cur.year, y];
                            }
                            return next;
                          });
                        }
                      : undefined
                  }
                />
                </div>
              ))}
              {shownCustomCharts.map((spec) => (
                <div key={`cu-${spec.title}`} className={editing ? 'ly-slot' : undefined}>
                  {editing && (
                    <button
                      className="ly-btn ly-hide" style={{ position: 'absolute', top: 2, right: 2, zIndex: 2 }}
                      title="Remove from this tab"
                      onClick={() => updateLayout((cur) => ({ ...cur, customCharts: cur.customCharts.filter((t) => t !== spec.title) }))}
                    >✕</button>
                  )}
                  <Suspense fallback={null}>
                    <CustomChartPanel spec={spec} onDrill={onDrill} onRemove={() => undefined} currency={currency} />
                  </Suspense>
                </div>
              ))}
            </div>

            {/* v1's PR-page tables: approval bottlenecks + requisitioner demand. */}
            {tab === 'pr' && <PrTables onDrill={onDrill} currency={currency} />}

            {/* v1's PO-page top-spend tables with Vendor/Material 360 popups. */}
            {tab === 'po' && <PoTables onDrill={onDrill} currency={currency} />}

            {/* The Open Items detail table moved into OpenItemsTab, which owns
                the whole page now and filters it per view. */}
          </>
        )}
      </main>
      </div>
      </div>

      {drill && (
        <DrillModal
          token={drill.token}
          label={drill.label}
          onClose={() => setDrill(null)}
          onOpenDetail={(params, label) => {
            setDetailInit({ params, label });
            setDrill(null);
            navigate('detail');
          }}
        />
      )}
    </div>
    </LabelProvider>
  );
}

async function logout(): Promise<void> {
  hubReset();
  await api.post('/auth/logout').catch(() => undefined);
  window.location.reload();
}

// ─────────────────────────────────────────────── forced password change (011)

/**
 * Shown when an admin-issued default password has not been rotated. The API
 * refuses every other endpoint until it is, so this is not merely cosmetic.
 */
function ChangePassword({ me, onDone }: { me: Me; onDone: (me: Me) => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    if (next !== confirm) { setErr('The new passwords do not match.'); return; }
    if (next.length < 12) { setErr('The new password must be at least 12 characters.'); return; }
    setBusy(true);
    try {
      await api.post('/auth/local/change-password', { currentPassword: current, newPassword: next });
      onDone(await api.get<Me>('/api/v1/me'));
    } catch (e2) {
      setErr(e2 instanceof ApiError ? e2.problem.title : 'Could not change the password.');
    } finally { setBusy(false); }
  };

  return (
    <div className="login-wrap">
      <form className="login" onSubmit={submit}>
        <h1>Change your password</h1>
        <p className="sub">
          Signed in as {me.email}. This is a temporary password issued by an administrator —
          choose your own before continuing.
        </p>
        <label>Current (temporary) password
          <input type="password" value={current} autoComplete="current-password"
            onChange={(e) => setCurrent(e.target.value)} required />
        </label>
        <label>New password
          <input type="password" value={next} autoComplete="new-password"
            onChange={(e) => setNext(e.target.value)} required minLength={12} />
        </label>
        <label>Confirm new password
          <input type="password" value={confirm} autoComplete="new-password"
            onChange={(e) => setConfirm(e.target.value)} required minLength={12} />
        </label>
        {err && <p className="err">{err}</p>}
        <button className="btn" type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Set new password'}
        </button>
        <p className="sub" style={{ marginTop: '.6rem' }}>
          At least 12 characters, and different from the temporary one.
        </p>
      </form>
    </div>
  );
}

// ────────────────────────────────────────────────────────────────── login

function Login({ onSignedIn }: { onSignedIn: (me: Me) => void }) {
  const [email, setEmail] = useState('admin@energi-up.com');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ssoEnabled, setSsoEnabled] = useState(false);

  useEffect(() => {
    // The login route redirects (302) only when OIDC is configured AND the
    // Hub is reachable; 404 = not configured, 503 = Hub down. Offer the button
    // only for a real redirect, so users never click a dead SSO link.
    // (redirect:'manual' surfaces a redirect as an opaqueredirect, status 0.)
    fetch('/auth/oidc/login', { method: 'HEAD', redirect: 'manual' })
      .then((r) => setSsoEnabled(r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)))
      .catch(() => setSsoEnabled(false));
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/local/login', { email, password });
      const me = await api.get<Me>('/api/v1/me');
      onSignedIn(me);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 423
          ? 'Account temporarily locked after repeated failures.'
          // 403 means the credential was accepted and the ACCOUNT was refused —
          // disabled or expired. Showing "invalid password" there sends people
          // to reset a password that already works.
          : err instanceof ApiError && err.status === 403
            ? (err.problem.detail || 'This account cannot sign in — ask an administrator.')
            : 'Invalid email or password.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-wrap">
      <form className="login" onSubmit={submit}>
        <h1>Procurement <span className="grad-text">Control Tower</span></h1>
        <p className="sub">Sign in to continue</p>

        {ssoEnabled && (
          <>
            <a className="btn" href="/auth/oidc/login" style={{ display: 'block', textAlign: 'center', textDecoration: 'none' }}>
              Sign in with DWS Hub
            </a>
            <p className="sub" style={{ textAlign: 'center', margin: '.75rem 0' }}>or</p>
          </>
        )}

        <label>
          Email
          <input
            type="email"
            value={email}
            autoComplete="username"
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            autoComplete="current-password"
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        <button className="btn" type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        {error && <p className="err">{error}</p>}
      </form>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────── data check

/**
 * "Read this first" takeaways for the page intro. Each one restates a KPI the
 * page already shows — same figure, same currency handling as its card, same
 * drill — so a takeaway can never disagree with the card beneath it. A KPI
 * that is missing, disabled or empty is skipped, never shown as zero.
 */
const TAKEAWAYS: Partial<Record<Tab, [kpiId: string, title: string, text: string][]>> = {
  executive: [
    ['open_po_commitment', 'Money still on order', 'Ordered from suppliers but not yet delivered.'],
    ['otd_vs_requested', 'Deliveries on time', 'Arrived by the date promised on the purchase order.'],
    ['pr_pipeline_value', 'Requests with no order yet', 'Value of requests to buy that no purchase order covers yet.'],
    ['cycle_e2e', 'A typical purchase takes', 'From the request being raised to the goods arriving (median).'],
  ],
  pr: [
    ['cycle_pr_approval', 'Average sign-off time', 'Days from a request being raised to its approval.'],
    ['approved_within_3d', 'Approved within policy', 'Requests signed off within the 3-day policy.'],
    ['pr_to_po_conversion', 'Requests that became orders', 'Share of requests that turned into a purchase order.'],
    ['at_risk_demand', 'Needed already, no order', 'Requests past their required date with no purchase order.'],
  ],
  po: [
    ['total_po_amount', 'Total ordered', 'Net value of purchase orders in the period.'],
    ['unique_suppliers', 'Suppliers used', 'Different suppliers on the period’s orders.'],
    ['direct_po_share', 'Orders without a request', 'Share of order lines raised with no requisition behind them.'],
    ['commitment_over_60d', 'Old open orders', 'Share of open commitment more than 60 days old.'],
  ],
  delivery: [
    ['otd_vs_requested', 'Deliveries on time', 'Arrived by the date promised on the purchase order.'],
    ['cycle_delivery', 'Typical delay vs plan', 'Days between the planned delivery date and the goods receipt.'],
    ['cycle_e2e', 'Request to receipt', 'From the request being raised to the goods arriving (median).'],
    ['reversal_rate', 'Receipts reversed', 'Goods receipts that were later cancelled.'],
  ],
  approvals: [
    ['pending_pr_approvals', 'Requests waiting', 'Request lines in an approver’s queue now.'],
    ['pending_po_approvals', 'Orders waiting', 'Order lines in an approver’s queue now.'],
    ['approved_within_3d', 'Within policy', 'Requests signed off within the 3-day policy.'],
    ['worst_approver_gap', 'Slowest approver', 'Typical wait at the slowest approver.'],
  ],
};

/** The card's headline value, with the card's own currency rule. */
function kpiValueText(k: Kpi, currency: 'USD' | 'IDR'): string {
  const twinIdr = k.detail?.['value_idr'];
  const twinUsd = k.detail?.['value_usd'];
  if (currency === 'IDR' && k.unit === 'usd' && twinIdr !== null && twinIdr !== undefined) return formatMoney(Number(twinIdr), 'IDR');
  if (currency === 'USD' && k.unit === 'idr' && twinUsd !== null && twinUsd !== undefined) return formatMoney(Number(twinUsd), 'USD');
  return formatKpi(k.value, k.unit);
}

function takeawaysFor(
  tab: Tab, kpis: Kpi[], findings: Finding[], currency: 'USD' | 'IDR',
  onDrill: (token: string, label: string) => void,
): Takeaway[] {
  if (tab === 'datacheck') {
    const n = (s: Finding['severity']) => findings.filter((f) => f.severity === s).length;
    return [
      { title: 'Blocking', value: formatNumber(n('BLOCKER')), text: 'Findings that stop a dataset version from publishing.' },
      { title: 'Figures switched off', value: formatNumber(n('CAVEAT')), text: 'Caveats: a figure stays off until the source data is fixed.' },
      { title: 'Read with care', value: formatNumber(n('WARNING')), text: 'Warnings: figures are shown, with a known limit.' },
    ];
  }
  const spec = TAKEAWAYS[tab];
  if (!spec) return [];
  return spec.flatMap(([id, title, text]) => {
    const k = kpis.find((x) => x.kpiId === id);
    if (!k || k.status !== 'ok' || k.value === null) return [];
    const token = k.drillToken;
    return [{ title, value: kpiValueText(k, currency), text, onOpen: token ? () => onDrill(token, k.title) : undefined }];
  });
}

function DataCheck({ versionId }: { versionId: number }) {
  const [findings, setFindings] = useState<Finding[] | null>(null);

  useEffect(() => {
    api
      .get<{ findings: Finding[] }>(`/api/v1/dataset/${versionId}/validation`)
      .then((d) => setFindings(d.findings))
      .catch(() => setFindings([]));
  }, [versionId]);

  if (!findings) return <div className="center-msg"><div className="spinner" />Loading validation report…</div>;

  const order: Finding['severity'][] = ['BLOCKER', 'CAVEAT', 'WARNING', 'INFO'];

  return (
    <div className="panel">
      <h2>Validation report — dataset version {versionId}</h2>
      {findings.length === 0 && <p className="note">No findings.</p>}
      {order.map((sev) => {
        const group = findings.filter((f) => f.severity === sev);
        if (group.length === 0) return null;
        return (
          <div key={sev} style={{ marginBottom: '1rem' }}>
            <h3 style={{ fontSize: '.85rem', margin: '.5rem 0' }}>
              <span className={`sev sev-${sev}`}>{sev}</span> {group.length}
            </h3>
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Rule</th>
                    <th>Feed</th>
                    <th style={{ textAlign: 'right' }}>Rows</th>
                    <th style={{ whiteSpace: 'normal', minWidth: 420 }}>Finding</th>
                  </tr>
                </thead>
                <tbody>
                  {group.map((f, i) => (
                    <tr key={`${f.ruleId}-${i}`}>
                      <td><code>{f.ruleId}</code></td>
                      <td>{f.feed ?? '—'}</td>
                      <td className="num">
                        {f.affectedRows === null ? '—' : formatNumber(f.affectedRows)}
                      </td>
                      <td style={{ whiteSpace: 'normal' }}>
                        {f.message}
                        {f.disablesKpis.length > 0 && (
                          <> <em>Disables: {f.disablesKpis.join(', ')}.</em></>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}
    </div>
  );
}
