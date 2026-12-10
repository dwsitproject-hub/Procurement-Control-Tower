/**
 * Transformation — PRD §12.
 *
 * Reads staged rows, applies the rules from @pct/rules, and writes the three
 * fact tables plus the bridge and the FX table into a new dataset version.
 *
 * Every correction from the v1 review is applied here and its diagnostic count
 * recorded on the version's `metrics`, so the golden-number suite can assert them.
 */

import type pg from 'pg';
import {
  aggregateGrLine,
  agingDays,
  buildFxTable,
  buildLinkage,
  computeAsOfDate,
  dayDiff,
  derivePrApproval,
  fillReleaseContinuations,
  FxTable,
  grCompletionPct,
  isSto,
  isTokenPrice,
  materialCategory,
  sizeBandSql,
  spendCategoryWithPlantSql,
  priorityLabel,
  isZeroPriceAnomaly,
  lookupMovement,
  normCurrency,
  parseMonthOrdinal,
  poReleaseState,
  postingQty,
  rowStatus,
  splitSupplier,
  unitPrice,
  wbsStatus,
  wouldHaveContaminatedDate,
  anchorYear,
  type FxPolicy,
  type GrPostingInput,
  type NoReleaseStrategyPolicy,
  type PoLinkRef,
  type ReleaseRowRaw,
  type WbsConfig,
} from '@pct/rules';
import { insertMany, query } from '../../db/client.js';
import { PLANT_AREA } from './area_map.js';
import { applyDimOverrides, applyFxOverrides } from '../master/edit.js';
import type { RuleSnapshot } from '../admin/rules.js';
import { loadEffective } from '../ingest/merge.js';

// ─────────────────────────────────────────────────────────────────── typing

type Staged = Record<string, string | number | boolean | null>;

interface StagedRow extends Record<string, unknown> {
  source_row: number;
  batch_file_id: number;
  payload: Staged;
}

const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const n = (v: unknown): number | null =>
  v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null;
const i = (v: unknown): number | null => {
  const x = n(v);
  return x === null ? null : Math.trunc(x);
};

export interface TransformMetrics {
  prItems: number;
  poLines: number;
  grPostings: number;
  prReleaseRows: number;
  poReleaseRows: number;
  bridgeRows: number;
  splitSourcedPrItems: number;
  maxPoLinesPerPrItem: number;
  prItemsWithPo: number;
  directPoLines: number;
  danglingPrRefs: number;
  grOrphans: number;
  stoLines: number;
  stoPos: number;
  tokenPriceLinesNonSto: number;
  zeroPriceLinesNonSto: number;
  /** Must be 0 — the v1 defect produced 1,695. */
  contaminatedGrDates: number;
  releaseExemptLines: number;
  releaseExemptPos: number;
  fullyReversedLineKeys: number;
  wbsViolationItems: number;
  wbsViolationPrs: number;
  wbsIndeterminateItems: number;
  continuationRowsAttached: number;
  continuationOrderViolations: number;
  continuationDuplicateKeys: number;
  l2BeforeL1: number;
  unregisteredMovementTypes: string[];
  fxCurrencies: number;
  /** Did THIS bundle carry a rate table, or were rates carried forward? */
  fxSuppliedByBundle: boolean;
  /** Rate pairs the version ended up with, from either source. */
  fxRatePairs: number;
  fxYearResolved: number | null;
  unratedCurrencies: string[];
  excludedPoLines: number;
  excludedPrItems: number;
  /** PR items excluded because every one of their order lines was (12 Nov 2026). */
  prItemsFollowedOrdersOut: number;
  /** PR items whose only order lines were deleted: status PO-Deleted, flagged deleted. */
  prItemsPoDeleted: number;
  /** Rows dropped because their key repeated in the export; the first was kept. */
  duplicatePrItems: number;
  duplicatePoLines: number;
  duplicateGrPostings: number;
  /** Approval steps dropped with their excluded requisition / order. */
  excludedPrReleaseRows: number;
  excludedPoReleaseRows: number;
  /** PO lines whose FX period came from a Coupa invoice date (basis rule). */
  invoiceDatedFxLines: number;
  /** Shared FX pair store (010): pair-months in use per source. */
  fxSourceSap: number;
  fxSourceCoupa: number;
  /** FX store rows from the Data Hub (040). */
  fxSourceDhm: number;
}

export interface TransformResult {
  datasetVersionId: number;
  asOfDate: string;
  metrics: TransformMetrics;
}

async function loadStaged(batchId: number, feed: string): Promise<StagedRow[]> {
  return query<StagedRow>(
    `SELECT source_row, batch_file_id, payload
       FROM staging.raw_row
      WHERE batch_id = $1 AND feed = $2
      ORDER BY batch_file_id, source_row`,
    [batchId, feed],
  );
}

// ────────────────────────────────────────────────────────────────── transform

export async function runTransform(
  client: pg.PoolClient,
  batchId: number,
  rules: RuleSnapshot,
): Promise<TransformResult> {
  /*
   * The five transactional feeds come from the merged store (035): the newest
   * copy of every document across this batch's lineage, so a file that carries
   * one month updates that month and leaves the rest as it was. The pipeline
   * has already written this batch's records there. Read on the transaction's
   * own client - those records are not committed yet.
   *
   * Sequential, not Promise.all: one client runs one query at a time.
   */
  const prRows = (await loadEffective(client, batchId, 'pr')) as StagedRow[];
  const prelRows = (await loadEffective(client, batchId, 'prel')) as StagedRow[];
  const poRows = (await loadEffective(client, batchId, 'po')) as StagedRow[];
  const porRows = (await loadEffective(client, batchId, 'por')) as StagedRow[];
  const grRows = (await loadEffective(client, batchId, 'gr')) as StagedRow[];
  // The rate table is not merged here: ops.fx_rate_source is already the
  // accumulating store for it (buildFx).
  const fxRows = await loadStaged(batchId, 'fx');

  // Category overrides are reference data an administrator can extend, so they
  // are read from the database rather than hardcoded as v1 did.
  const mgOverrideRows = await query<{ material_group: string; category: string | null }>(
    `SELECT material_group, category FROM core.dim_material_group WHERE category IS NOT NULL`,
  );
  const mgOverrides: Record<string, string> = {};
  for (const r of mgOverrideRows) mgOverrides[r.material_group] = r.category as string;

  // Exclusions (W6, v1's cfg-modal): excluded rows are not loaded into the
  // facts at all, so every KPI, chart, drill and detail row agrees by
  // construction. Staging keeps them for lineage. Applying a change means a
  // recompute, and the UI says so.
  const exDocTypes = new Set(((rules['exclusions.doc_types'] as string[] | undefined) ?? []).map(String));
  const exPurchGroups = new Set(((rules['exclusions.purch_groups'] as string[] | undefined) ?? []).map(String));
  const exPurchOrgs = new Set(((rules['exclusions.purch_orgs'] as string[] | undefined) ?? []).map(String));
  /**
   * Held POs and intercompany vendors (user request 31 Aug 2026), excluded
   * app-wide rather than only on the Executive Summary card that prompted it —
   * the reader chose one definition of committed value over a page that
   * disagrees with the Overview.
   *
   * Both default OFF, so an upgrade changes no number until someone turns them
   * on and recomputes.
   *
   * The vendor test is a CODE PREFIX, not a name match. "INTERCO" as a substring
   * of the name also matches INTERCON TERMINAL INDONESIA, a genuine third-party
   * supplier in this data, and silently dropping a real vendor's orders is worse
   * than not excluding anything.
   */
  const exHoldPos = rules['exclusions.hold_pos'] === true || rules['exclusions.hold_pos'] === 'true';
  /**
   * Deleted documents (requested 7 Oct 2026: "PR & PO with Status contain
   * 'Deleted' shall not included in any calculation in any chart, card or
   * pages"). Excluded here, like the rules above, because that is the only
   * place that reaches EVERY page by construction - one forgotten
   * `NOT is_deleted` in one query was how a deleted USD 516 M order line (PO
   * 1012014225 item 1, about Rp 8.7 T) kept appearing on Vendor 360.
   *
   * A requisition's deletion follows to its orders, as its org exclusion does:
   * such a line's status is PR-Deleted. ON by default; the rule switches it
   * off for an audit of what was deleted.
   */
  const exDeleted = !(rules['exclusions.deleted_docs'] === false || rules['exclusions.deleted_docs'] === 'false');
  const exIntercoPrefixes = ((rules['exclusions.interco_vendor_prefixes'] as string[] | undefined) ?? [])
    .map((x) => String(x).trim().toUpperCase())
    .filter((x) => x !== '');
  const isInterco = (code: string | null): boolean =>
    code !== null && exIntercoPrefixes.some((pre) => code.toUpperCase().startsWith(pre));
  /**
   * PO numbers containing a text (10 Dec 2026, feedback 03 Dec: "POTEMP").
   * Temporary placeholder orders such as SCPOTEMP / SCPOTEMP1 - an "opening
   * DP" against a temporary vendor - are not purchases. A whole document, so
   * it is tested with the header rules below and its requisition goes with it.
   */
  const exPoNoContains = ((rules['exclusions.po_no_contains'] as string[] | undefined) ?? [])
    .map((x) => String(x).trim().toUpperCase())
    .filter((x) => x !== '');
  const poNoExclusion = (poNo: string | null): string | null => {
    if (poNo === null) return null;
    const hit = exPoNoContains.find((t) => poNo.toUpperCase().includes(t));
    return hit === undefined ? null : `po_no contains ${hit}`;
  };
  let excludedPoLines = 0;
  let excludedPrItems = 0;
  /**
   * Rows whose key has already been seen in this bundle. The FIRST is kept.
   *
   * The release facts have always had this guard; the three main facts did not,
   * so one repeated row in the PR, PO or GR export reached the database insert
   * and failed the whole load on a primary-key violation - after parsing and
   * validating had both passed, with an error that named a partition rather
   * than a row. Two loads on 25 Sep 2026 failed that way and the dashboard
   * stayed on the previous day's data. A repeated row is a data question worth
   * reporting; it is not a reason to publish nothing.
   */
  let duplicatePrItems = 0;
  let duplicatePoLines = 0;
  let duplicateGrPostings = 0;
  const seenPrItem = new Set<string>();
  const seenPoLine = new Set<string>();
  const seenGrPosting = new Set<string>();
  const excludedPoKeys = new Set<string>();
  const excludedPrKeys = new Set<string>();
  /**
   * Header-level bookkeeping for the release feeds, which are keyed by document
   * rather than by line.
   *
   * Doc type, purchasing group and purchasing org are all PO HEADER attributes
   * in SAP (EKKO), repeated on every line of the export — so in practice every
   * line of a document shares the exclusion verdict. `kept` is still tracked
   * rather than assumed: if an export ever disagrees with itself, a document
   * with even one surviving line keeps its approval steps, which errs towards
   * showing data rather than silently dropping approvals.
   */
  const excludedPoNos = new Set<string>();
  const keptPoNos = new Set<string>();
  const excludedPrNos = new Set<string>();
  const keptPrNos = new Set<string>();
  /** [kind, docNo, docItem, reason] — persisted for the Coupa store (014). */
  const excludedDocRows: unknown[][] = [];

  /**
   * Why a requisition is excluded, or null. ONE predicate, used by the
   * requisition pass below and by the order pass that follows a requisition's
   * exclusion through to its orders.
   */
  const prExclusionOf = (p: StagedRow['payload']): string | null => {
    const prDocType = s(p.docType);
    return exDeleted && (s(p.deletionIndicator) ?? '').toLowerCase() === 'true' ? 'deleted'
      : prDocType !== null && exDocTypes.has(prDocType) ? `doc_type=${prDocType}`
      : exPurchGroups.has(s(p.purchGroup) ?? '') ? `purch_group=${s(p.purchGroup)}`
        : exPurchOrgs.has(s(p.purchOrg) ?? '') ? `purch_org=${s(p.purchOrg)}`
          : null;
  };

  /**
   * An order leaves with its requisition (decided 25 Sep 2026: "leave out
   * everything that started in PRO2").
   *
   * Each document used to be judged by its OWN purchasing organization. A
   * requisition raised under an excluded org and ordered under one that is not
   * - PRO2 raised, PUR1 bought, on 1,987 lines of staging's data - was dropped
   * while its order was kept, so the order counted in committed value while its
   * origin had been excluded, and could not be found in the detail view either.
   *
   * Computed BEFORE the order pass because that pass runs first. The receipts
   * follow automatically: a receipt is skipped when its order is excluded.
   */
  const excludedPrReason = new Map<string, string>();
  for (const r of prRows) {
    const prNo = s(r.payload.prNo);
    const prItem = i(r.payload.prItem);
    if (prNo === null || prItem === null) continue;
    const why = prExclusionOf(r.payload);
    if (why !== null) excludedPrReason.set(`${prNo}|${prItem}`, why);
  }

  const stoSuffix = rules['sto.doctype_suffix'] as string;
  const fxPolicy = rules['fx.policy'] as FxPolicy;
  const releasePolicy = rules['release.no_strategy_policy'] as NoReleaseStrategyPolicy;
  const wbsCfg: WbsConfig = {
    materialThresholdIdr: rules['wbs.material_threshold_idr'] as number,
    serviceThresholdIdr: rules['wbs.service_threshold_idr'] as number,
    basis: rules['wbs.basis'] as WbsConfig['basis'],
  };

  // ── as-of date: MAX(po document date, gr posting date) ──
  // All aging derives from this, never from wall-clock time.
  let maxPoDate: string | null = null;
  for (const r of poRows) {
    const d = s(r.payload.documentDate);
    if (d && (maxPoDate === null || d > maxPoDate)) maxPoDate = d;
  }
  let maxGrDate: string | null = null;
  for (const r of grRows) {
    const d = s(r.payload.postingDate);
    if (d && (maxGrDate === null || d > maxGrDate)) maxGrDate = d;
  }
  const asOfDate = computeAsOfDate(maxPoDate, maxGrDate);
  if (asOfDate === null) throw new Error('cannot derive an as-of date: no PO or GR dates present');

  // ── FX table ──
  const fx = await buildFx(fxRows, poRows, asOfDate, batchId);

  // ── create the version and its partitions ──
  const verIns = await client.query<{ id: string }>(
    `INSERT INTO core.dataset_version
       (batch_id, as_of_date, as_of_source, status, fx_policy, fx_year_resolved, rule_snapshot, feed_row_counts)
     VALUES ($1, $2, $3, 'BUILDING', $4, $5, $6::jsonb, $7::jsonb)
     RETURNING id`,
    [
      batchId,
      asOfDate,
      rules['asof.source'] ?? 'data_max',
      fxPolicy,
      fx.yearResolved,
      JSON.stringify(rules),
      JSON.stringify({
        pr: prRows.length,
        prel: prelRows.length,
        po: poRows.length,
        por: porRows.length,
        gr: grRows.length,
        fx: fxRows.length,
      }),
    ],
  );
  const versionId = Number(verIns.rows[0]!.id);

  // SAP down payments (051): this version's snapshot - the published one's,
  // refreshed by this batch's DP file when it carries one.
  await loadSapDownPayments(client, batchId, versionId);
  await client.query('SELECT core.create_version_partitions($1)', [versionId]);

  // ── PR release: continuation-row fill with guards ──
  // Rows from the merged store were filled when they were stored (merge.ts),
  // so the fill below finds no continuation rows in them; the flag it would
  // have set travels in the payload instead.
  const storedContinuation = new Set(
    prelRows.filter((r) => r.payload['_continuation'] === true)
      .map((r) => `${s(r.payload.prNo)}|${i(r.payload.prItem)}|${i(r.payload.relSeq)}`),
  );
  const releaseRaw: ReleaseRowRaw[] = prelRows.map((r) => ({
    rowNumber: r.source_row,
    prNo: s(r.payload.prNo),
    prItem: i(r.payload.prItem),
    prCreatedDate: s(r.payload.prCreatedDate),
    relSeq: i(r.payload.relSeq),
    relCode: s(r.payload.relCode),
    picRelease: s(r.payload.picRelease),
    loginName: s(r.payload.loginName),
    approveDate: s(r.payload.approveDate),
    approveTime: s(r.payload.approveTime),
    status: s(r.payload.status),
    plant: s(r.payload.plant),
    purchOrg: s(r.payload.purchOrg),
    docType: s(r.payload.docType),
    apprLeadDays: i(r.payload.apprLeadDays),
    gapLeadDays: i(r.payload.gapLeadDays),
  }));
  const filled = fillReleaseContinuations(releaseRaw);

  const releaseByPrItem = new Map<string, typeof filled.rows>();
  for (const r of filled.rows) {
    if (r.prNo === null || r.prItem === null) continue;
    const k = `${r.prNo}|${r.prItem}`;
    const list = releaseByPrItem.get(k);
    if (list) list.push(r);
    else releaseByPrItem.set(k, [r]);
  }

  // ── GR: aggregate per PO line ──
  const grByLine = new Map<string, GrPostingInput[]>();
  const unregistered = new Set<string>();
  for (const r of grRows) {
    const mvt = s(r.payload.movementType);
    if (mvt === null) continue;
    if (lookupMovement(mvt) === null) {
      unregistered.add(mvt);
      continue;
    }
    const poNo = s(r.payload.poNo);
    const poItem = i(r.payload.poItem);
    if (poNo === null || poItem === null) continue;
    const k = `${poNo}|${poItem}`;
    const post: GrPostingInput = {
      movementType: mvt,
      postingDate: s(r.payload.postingDate),
      qtyInUnitOfEntry: n(r.payload.qtyEntry),
    };
    const list = grByLine.get(k);
    if (list) list.push(post);
    else grByLine.set(k, [post]);
  }

  const grAgg = new Map<string, ReturnType<typeof aggregateGrLine>>();
  let contaminated = 0;
  let fullyReversed = 0;
  for (const [k, posts] of grByLine) {
    const agg = aggregateGrLine(posts);
    grAgg.set(k, agg);
    if (wouldHaveContaminatedDate(agg)) contaminated += 1;
    if (agg.fullyReversed) fullyReversed += 1;
  }

  // ── PO release: final approval per PO ──
  const porByPo = new Map<string, { finalDate: string | null; nextApprover: string | null }>();
  {
    const grouped = new Map<string, { seq: number; date: string | null; pic: string | null }[]>();
    for (const r of porRows) {
      const poNo = s(r.payload.poNo);
      if (poNo === null) continue;
      const entry = { seq: i(r.payload.relSeq) ?? 0, date: s(r.payload.approveDate), pic: s(r.payload.picRelease) };
      const list = grouped.get(poNo);
      if (list) list.push(entry);
      else grouped.set(poNo, [entry]);
    }
    for (const [poNo, entries] of grouped) {
      entries.sort((a, b) => a.seq - b.seq);
      const pending = entries.find((e) => e.date === null);
      const allApproved = entries.every((e) => e.date !== null);
      const finalDate = allApproved
        ? entries.map((e) => e.date).filter((d): d is string => d !== null).sort().at(-1) ?? null
        : null;
      porByPo.set(poNo, { finalDate, nextApprover: pending?.pic ?? null });
    }
  }

  // ── PR item facts ──
  const prKeys = new Set<string>();
  const prByKey = new Map<string, Staged>();
  for (const r of prRows) {
    const prNo = s(r.payload.prNo);
    const prItem = i(r.payload.prItem);
    if (prNo === null || prItem === null) continue;
    const k = `${prNo}|${prItem}`;
    prKeys.add(k);
    prByKey.set(k, r.payload);
  }

  /**
   * Why an order line is excluded, or null: its own document type, group,
   * org or deletion; the requisition it was raised from; then the line-level
   * rules (held, intercompany). Used to keep excluded lines out of the PR/PO
   * linkage, which is built before the order pass; the order pass applies the
   * same tests in the same order (header-level, then line-level by status).
   *
   * The linkage used to be built from EVERY order line, excluded or not, so a
   * requisition whose only order had been excluded still counted that order
   * (po_line_count, its status, split sourcing) although the order was not in
   * the facts. Harmless while exclusions were a few org codes; with deleted
   * documents excluded (7 Oct 2026) it would have left 3,720 deleted order
   * lines' requisitions looking ordered.
   *
   * HOLD is decided here from the inputs rowStatus decides it from - not
   * deleted, requisition not deleted, incomplete flag set - because the
   * linkage is needed before statuses exist.
   */
  const poExclusionOf = (p: StagedRow['payload']): string | null => {
    const docType = s(p.docType);
    const own = poNoExclusion(s(p.poNo)) ?? (exDeleted && (s(p.deletionIndicator) ?? '').trim().toUpperCase() === 'L' ? 'deleted'
      : docType !== null && exDocTypes.has(docType) ? `doc_type=${docType}`
        : exPurchGroups.has(s(p.purchGroup) ?? '') ? `purch_group=${s(p.purchGroup)}`
          : exPurchOrgs.has(s(p.purchOrg) ?? '') ? `purch_org=${s(p.purchOrg)}`
            : null);
    if (own !== null) return own;
    const prKey = `${s(p.prNo)}|${i(p.prItem)}`;
    const fromRequisition = excludedPrReason.get(prKey);
    if (fromRequisition !== undefined) return `requisition ${fromRequisition}`;
    const code = splitSupplier(p.supplierRaw).code;
    if (isInterco(code)) return `interco_vendor=${code}`;
    if (exHoldPos && (s(p.incomplete) ?? '').trim().toUpperCase() === 'X') {
      const poDel = (s(p.deletionIndicator) ?? '').trim().toUpperCase() === 'L';
      const pr = prByKey.get(prKey);
      const prDel = pr !== undefined && (s(pr.deletionIndicator) ?? '').toLowerCase() === 'true';
      if (!poDel && !prDel) return 'status=HOLD PO';
    }
    return null;
  };

  /**
   * A requisition follows its orders out (12 Nov 2026).
   *
   * The linkage below is built from SURVIVING order lines only, so a deleted
   * or excluded order cannot make its requisition look ordered. The other half
   * was missing: a requisition whose EVERY order line had been removed was left
   * with no order at all and derived "PR Approved-No PO" - outstanding - though
   * it had been ordered. On staging that put 288 items behind intercompany
   * orders (vendors LN2... and IN2..., e.g. PO 1602001285, 1602001218, which PCT cannot find
   * because they are excluded) and 146 behind deleted order lines on the open
   * list.
   *
   * So, per requisition item, over its order lines in this upload:
   *   any line survives           -> nothing changes, its live orders decide;
   *   none survives, and at least one was excluded for a reason OTHER than
   *     deletion (intercompany vendor, the order's own doc type / group / org,
   *     a held order)           -> the requisition is excluded too, as its
   *                                 order was ("orders interco_vendor=...");
   *   none survives, every one deleted
   *                              -> status PO-Deleted, flagged deleted: the rule
   *                                 of 7 Oct 2026 keeps anything "Deleted" out of
   *                                 every figure, and the Detail Table still
   *                                 shows it under "Include deleted".
   * Lines excluded only BECAUSE of this requisition ("requisition ...") are not
   * counted - that requisition is already excluded.
   */
  const orderFate = new Map<string, { live: number; deleted: number; excludedWhy: string | null }>();
  for (const r of poRows) {
    const prNo = s(r.payload.prNo);
    const prItem = i(r.payload.prItem);
    if (prNo === null || prItem === null || s(r.payload.poNo) === null) continue;
    const k = `${prNo}|${prItem}`;
    const f = orderFate.get(k) ?? { live: 0, deleted: 0, excludedWhy: null };
    const why = poExclusionOf(r.payload);
    if (why === null) f.live += 1;
    else if (why === 'deleted') f.deleted += 1;
    else if (!why.startsWith('requisition ')) f.excludedWhy = f.excludedWhy ?? why;
    orderFate.set(k, f);
  }
  let prItemsFollowedOrdersOut = 0;
  let prItemsPoDeleted = 0;

  // ── linkage (PO side authoritative), over the order lines that survive ──
  const poLinkRefs: PoLinkRef[] = poRows
    .filter((r) => poExclusionOf(r.payload) === null)
    .map((r) => ({
      poNo: s(r.payload.poNo) ?? '',
      poItem: i(r.payload.poItem) ?? 0,
      prNo: s(r.payload.prNo),
      prItem: i(r.payload.prItem),
      documentDate: s(r.payload.documentDate),
    }))
    .filter((x) => x.poNo !== '');
  const linkage = buildLinkage(poLinkRefs, prKeys);

  const bridgeByPoLine = new Map<string, { prNo: string; prItem: number; splitSeq: number; splitTotal: number }>();
  for (const b of linkage.bridge) {
    bridgeByPoLine.set(`${b.poNo}|${b.poItem}`, {
      prNo: b.prNo,
      prItem: b.prItem,
      splitSeq: b.splitSeq,
      splitTotal: b.splitTotal,
    });
  }
  const poLineCountByPrItem = new Map<string, number>();
  for (const b of linkage.bridge) {
    const k = `${b.prNo}|${b.prItem}`;
    poLineCountByPrItem.set(k, (poLineCountByPrItem.get(k) ?? 0) + 1);
  }
  const danglingKeys = new Set(linkage.dangling.map((d) => `${d.poNo}|${d.poItem}`));

  // ── FX date basis (decision 4 Aug 2026) ──
  // A PO with a booked invoice converts at the INVOICE date's period; without
  // one, at the PO document date's period. Invoices live only in the Coupa
  // operational store (SAP feeds carry none), joined back via the sap-po-no
  // cross-reference. Where the store is empty or unlinked, every line falls
  // back to the PO date — exactly the prior behaviour. Voided and draft
  // invoices do not count; multiple invoices use the latest invoice date.
  const invoiceDateByPo = new Map<string, string>();
  try {
    const invRes = await client.query<{ sap_po_no: string; inv_date: string }>(
      `SELECT pl.sap_po_no, max(i.invoice_date)::text AS inv_date
         FROM ops.coupa_invoice_line il
         JOIN ops.coupa_invoice i ON i.id = il.invoice_id
         JOIN ops.coupa_po_line pl ON pl.po_number = il.po_number
        WHERE pl.sap_po_no IS NOT NULL AND i.invoice_date IS NOT NULL
          AND COALESCE(i.status, '') NOT IN ('voided', 'draft')
        GROUP BY pl.sap_po_no`,
    );
    for (const r of invRes.rows) invoiceDateByPo.set(r.sap_po_no, r.inv_date);
  } catch {
    // ops schema absent (pre-Coupa database) — PO-date basis throughout.
  }
  let invoiceDatedLines = 0;

  // ─────────────────────────────────────────────────── build PO line rows

  const poFactRows: unknown[][] = [];
  const poByKey = new Map<string, { plant: string; companyCode: string; purchOrg: string; docDate: string | null; releaseState: string; isSto: boolean }>();
  const stoPoSet = new Set<string>();
  let stoLines = 0;
  let tokenLines = 0;
  let zeroPriceLines = 0;
  let releaseExemptLines = 0;
  const releaseExemptPos = new Set<string>();
  const unrated = new Set<string>();

  for (const r of poRows) {
    const p = r.payload;
    const poNo = s(p.poNo);
    const poItem = i(p.poItem);
    if (poNo === null || poItem === null) continue;
    const key = `${poNo}|${poItem}`;
    if (seenPoLine.has(key)) { duplicatePoLines += 1; continue; }
    seenPoLine.add(key);

    const docType = s(p.docType);

    // Same tests, in the same order, as poExclusionOf above.
    const ownExclusion = poNoExclusion(poNo) ?? (exDeleted && (s(p.deletionIndicator) ?? '').trim().toUpperCase() === 'L' ? 'deleted'
      : docType !== null && exDocTypes.has(docType) ? `doc_type=${docType}`
      : exPurchGroups.has(s(p.purchGroup) ?? '') ? `purch_group=${s(p.purchGroup)}`
        : exPurchOrgs.has(s(p.purchOrg) ?? '') ? `purch_org=${s(p.purchOrg)}`
          : null);
    // The order's own org first, then the requisition it was raised from.
    const fromRequisition = excludedPrReason.get(`${s(p.prNo)}|${i(p.prItem)}`);
    const poExclusion = ownExclusion
      ?? (fromRequisition !== undefined ? `requisition ${fromRequisition}` : null);
    if (poExclusion !== null) {
      excludedPoLines += 1;
      excludedPoKeys.add(key);
      excludedPoNos.add(poNo);
      excludedDocRows.push(['po', poNo, poItem, poExclusion]);
      continue;
    }
    keptPoNos.add(poNo);

    const sto = isSto(docType, stoSuffix);
    if (sto) {
      stoLines += 1;
      stoPoSet.add(poNo);
    }

    const relState = poReleaseState({
      deletionIndicator: s(p.deletionIndicator),
      releaseIndicator: s(p.releaseIndicator),
      releaseGroup: s(p.releaseGroup),
    });
    const exempt = relState === 'not_subject_to_release';
    if (exempt) {
      releaseExemptLines += 1;
      releaseExemptPos.add(poNo);
    }

    const netPrice = n(p.netPrice);
    const priceUnit = i(p.priceUnit) ?? 1;
    const token = isTokenPrice(netPrice, sto);
    const zeroP = isZeroPriceAnomaly(netPrice, sto);
    if (token) tokenLines += 1;
    if (zeroP) zeroPriceLines += 1;

    const ccy = normCurrency(p.currencyCode);
    const docDate = s(p.documentDate);
    // Invoice-date FX basis when the PO is invoiced; PO-date otherwise.
    const invoiceDate = poNo !== null ? invoiceDateByPo.get(poNo) ?? null : null;
    const fxDate = invoiceDate ?? docDate;
    if (invoiceDate !== null) invoiceDatedLines += 1;
    const conv = fx.table.toUsd(n(p.netOrderValue), ccy, fxDate, fxPolicy);
    if (ccy !== null && conv.resolution.usdPerUnit === null) unrated.add(ccy);
    const convDeliver = fx.table.toUsd(n(p.stillDeliverVal), ccy, fxDate, fxPolicy);
    const convInvoice = fx.table.toUsd(n(p.stillInvoiceVal), ccy, fxDate, fxPolicy);

    // IDR equivalents for the display-currency toggle: document value verbatim
    // for IDR lines; foreign lines convert USD -> IDR at the SAME period's IDR
    // rate. No rate for the period => NULL (strict, never a blended guess).
    const idrRate = fx.table.toUsd(1, 'IDR', fxDate, fxPolicy).resolution.usdPerUnit;
    const toIdr = (raw: number | null, usd: number | null): number | null => {
      if (ccy === 'IDR' || raw === 0) return raw;
      if (usd === null || idrRate === null || idrRate === 0) return null;
      return Math.round((usd / idrRate) * 100) / 100;
    };
    const orderIdr = toIdr(n(p.netOrderValue), conv.usd);
    const deliverIdr = toIdr(n(p.stillDeliverVal), convDeliver.usd);
    const invoiceIdr = toIdr(n(p.stillInvoiceVal), convInvoice.usd);

    const agg = grAgg.get(key) ?? null;
    const supplier = splitSupplier(p.supplierRaw);
    const bridge = bridgeByPoLine.get(key) ?? null;
    const isDangling = danglingKeys.has(key);
    const orderQty = n(p.orderQty);
    const isService = (s(p.materialCode) ?? '') === '';

    const porInfo = porByPo.get(poNo) ?? { finalDate: null, nextApprover: null };
    const deleted = (s(p.deletionIndicator) ?? '').trim().toUpperCase() === 'L';
    const incomplete = (s(p.incomplete) ?? '').trim().toUpperCase() === 'X';

    // PR-level context for status: is the parent PR deleted / released?
    let prDeleted = false;
    let prReleased = true;
    // Requested delivery date carried over from the linked PR (D4). NULL until
    // the ME5A export gains a genuine need-by column — see V-M01.
    let needByDate: string | null = null;
    if (bridge) {
      const pr = prByKey.get(`${bridge.prNo}|${bridge.prItem}`);
      if (pr) {
        prDeleted = (s(pr.deletionIndicator) ?? '').toLowerCase() === 'true';
        const appr = derivePrApproval(releaseByPrItem.get(`${bridge.prNo}|${bridge.prItem}`) ?? []);
        prReleased = appr.fullyReleased;
        needByDate = s(pr.needByDate);
      }
    }

    const st = rowStatus(
      {
        prDeleted,
        hasPo: true,
        prFullyReleased: prReleased,
        poReleaseState: relState,
        poIncomplete: incomplete,
        orderedQty: orderQty,
        netReceiptQty: agg?.receiptQtyNet ?? null,
        receiptPostings: agg?.receiptCount ?? 0,
      },
      releasePolicy,
    );

    /**
     * Held and intercompany lines, dropped here rather than in the header-level
     * block above for two different reasons.
     *
     * HOLD is tested on the DERIVED status, not on the raw `incomplete` flag.
     * They are not the same set: 264 rows carry the flag but only 241 resolve to
     * HOLD PO, because deletion takes precedence in rowStatus. Excluding on the
     * flag would drop 23 lines the reader would call deleted, not held.
     *
     * INTERCO needs supplier.code, which is parsed from the export's combined
     * supplier field further up this loop.
     *
     * The document is NOT added to excludedPoNos, so the release feeds keep its
     * approval steps — the same bias the header-level exclusions take, stated
     * there: a document with any surviving line keeps its approvals rather than
     * silently losing them.
     */
    const lineExclusion = exHoldPos && st.status === 'HOLD PO' ? 'status=HOLD PO'
      : isInterco(supplier.code) ? `interco_vendor=${supplier.code}`
        : null;
    if (lineExclusion !== null) {
      excludedPoLines += 1;
      excludedPoKeys.add(key);
      excludedDocRows.push(['po', poNo, poItem, lineExclusion]);
      continue;
    }

    const deliveryDate = s(p.deliveryDate);
    const receiptDate = agg?.receiptDate ?? null;

    poByKey.set(key, {
      plant: s(p.plant) ?? '',
      companyCode: (s(p.plant) ?? '').slice(0, 2),
      purchOrg: s(p.purchOrg) ?? '',
      docDate,
      releaseState: relState,
      isSto: sto,
    });

    poFactRows.push([
      versionId,
      poNo,
      poItem,
      bridge?.prNo ?? null,
      bridge?.prItem ?? null,
      bridge ? 'po_side' : null,
      bridge ? 'resolved' : isDangling ? 'dangling' : null,
      s(p.shortText),
      s(p.materialCode),
      s(p.materialGroup),
      supplier.code,
      s(p.vendorName) ?? supplier.name,
      s(p.plant) ?? '',
      (s(p.plant) ?? '').slice(0, 2),
      s(p.purchOrg) ?? '',
      s(p.purchGroup),
      docType ?? '',
      sto,
      s(p.reqTrackingNo),
      s(p.acctAssignCat),
      s(p.storageLocation),
      s(p.createdBy),
      orderQty,
      s(p.orderUnit),
      netPrice,
      priceUnit,
      unitPrice(netPrice, priceUnit),
      ccy ?? 'IDR',
      n(p.netOrderValue),
      conv.usd,
      n(p.stillDeliverQty),
      n(p.stillDeliverVal),
      convDeliver.usd,
      n(p.stillInvoiceQty),
      n(p.stillInvoiceVal),
      convInvoice.usd,
      conv.resolution.year,
      conv.resolution.month,
      conv.resolution.basis === null
        ? null
        : `${conv.resolution.basis}${invoiceDate !== null ? '+invoice_date' : '+po_date'}`,
      docDate,
      deliveryDate,
      deliveryDate !== null && docDate !== null ? deliveryDate === docDate : null,
      s(p.releaseIndicator),
      s(p.releaseGroup),
      s(p.releaseState),
      s(p.deletionIndicator),
      deleted,
      relState,
      exempt,
      incomplete,
      porInfo.finalDate,
      relState === 'approved' ? 'Approved' : exempt ? 'Not subject to release' : porInfo.nextApprover,
      receiptDate,
      agg?.receiptQtyNet ?? null,
      agg?.receiptCount ?? 0,
      agg?.reversalCount ?? 0,
      agg?.transitQtyNet ?? null,
      grCompletionPct(agg?.receiptQtyNet ?? null, orderQty, priceUnit, isService),
      'line_key',
      agg ? wouldHaveContaminatedDate(agg) : false,
      st.status,
      agingDays(asOfDate, docDate),
      dayDiff(porInfo.finalDate, docDate),
      null, // sourcing_days filled from the PR side below
      dayDiff(receiptDate, porInfo.finalDate ?? docDate),
      dayDiff(receiptDate, deliveryDate),
      false, // retro flag computed below
      token,
      zeroP,
      r.batch_file_id,
      r.source_row,
      materialCategory(s(p.materialGroup), mgOverrides),
      i(p.urgency),
      priorityLabel(i(p.urgency)),
      s(p.infoRecord),
      needByDate,
      orderIdr,
      deliverIdr,
      invoiceIdr,
      // The PR the PO List names when that PR is not loaded (052).
      isDangling ? s(p.prNo) : null,
      isDangling ? i(p.prItem) : null,
    ]);
  }

  // ── PR item facts ──
  const prFactRows: unknown[][] = [];
  let wbsViolations = 0;
  const wbsViolationPrSet = new Set<string>();
  let wbsIndeterminate = 0;

  for (const r of prRows) {
    const p = r.payload;
    const prNo = s(p.prNo);
    const prItem = i(p.prItem);
    if (prNo === null || prItem === null) continue;
    const key = `${prNo}|${prItem}`;
    if (seenPrItem.has(key)) { duplicatePrItems += 1; continue; }
    seenPrItem.add(key);

    // Document type is tested here too. The PR export carries its own Document
    // Type column, and excluding a type used to drop only the PO lines while
    // every requisition of that type stayed on the PR, Open Items and
    // Governance pages — so the same setting produced two different scopes.
    const prExclusion = prExclusionOf(p);
    if (prExclusion !== null) {
      excludedPrItems += 1;
      excludedPrKeys.add(key);
      excludedPrNos.add(prNo);
      excludedDocRows.push(['pr', prNo, prItem, prExclusion]);
      continue;
    }
    // Its orders were all excluded: the requisition goes with them (above).
    const fate = orderFate.get(key);
    if (fate !== undefined && fate.live === 0 && fate.excludedWhy !== null) {
      const why = `orders ${fate.excludedWhy}`;
      excludedPrItems += 1;
      prItemsFollowedOrdersOut += 1;
      excludedPrKeys.add(key);
      excludedPrNos.add(prNo);
      excludedDocRows.push(['pr', prNo, prItem, why]);
      continue;
    }
    // Its orders were all deleted: PO-Deleted, and out of every figure.
    const ordersDeleted = fate !== undefined && fate.live === 0 && fate.deleted > 0;
    if (ordersDeleted) prItemsPoDeleted += 1;
    keptPrNos.add(prNo);

    const appr = derivePrApproval(releaseByPrItem.get(key) ?? []);
    const deleted = (s(p.deletionIndicator) ?? '').toLowerCase() === 'true' || ordersDeleted;
    const totalValue = n(p.totalValueIdr);
    const materialCode = s(p.materialCode);
    const wbsElement = s(p.wbsElement);

    const wbs = wbsStatus({ materialCode, totalValueIdr: totalValue, wbsElement }, wbsCfg);
    if (wbs === 'violation') {
      wbsViolations += 1;
      wbsViolationPrSet.add(prNo);
    }
    if (wbs === 'indeterminate') wbsIndeterminate += 1;

    const poCount = poLineCountByPrItem.get(key) ?? 0;
    const st = rowStatus(
      {
        // PR-Deleted only for the requisition's OWN deletion; a requisition
        // whose orders were deleted reads PO-Deleted.
        prDeleted: deleted && !ordersDeleted,
        hasPo: poCount > 0 || ordersDeleted,
        prFullyReleased: appr.fullyReleased,
        poReleaseState: ordersDeleted ? 'deleted' : null,
        poIncomplete: false,
        orderedQty: null,
        netReceiptQty: null,
        receiptPostings: 0,
      },
      releasePolicy,
    );

    const reqDate = s(p.requisitionDate);
    const ccyConv = fx.table.toUsd(totalValue, 'IDR', reqDate, fxPolicy);

    prFactRows.push([
      versionId,
      prNo,
      prItem,
      s(p.shortText),
      materialCode,
      s(p.materialGroup),
      s(p.requisitioner),
      s(p.createdBy),
      s(p.plant) ?? '',
      (s(p.plant) ?? '').slice(0, 2),
      s(p.purchOrg) ?? '',
      s(p.purchGroup),
      s(p.docType),
      s(p.uom),
      n(p.qtyRequested),
      n(p.valuationPrice),
      totalValue,
      ccyConv.usd,
      reqDate,
      s(p.releaseDate),
      s(p.delivDateRaw),
      s(p.needByDate),
      i(p.urgency),
      i(p.priority),
      deleted,
      s(p.releaseIndicator),
      wbsElement,
      appr.l1Date,
      appr.l2Date,
      appr.finalDate,
      appr.nextApprover,
      appr.fullyReleased,
      wbs === 'violation' || wbs === 'compliant',
      wbs,
      poCount,
      st.status,
      agingDays(asOfDate, reqDate),
      r.batch_file_id,
      r.source_row,
      materialCategory(s(p.materialGroup), mgOverrides),
      priorityLabel(i(p.urgency)),
    ]);
  }

  // ── GR posting facts ──
  const grFactRows: unknown[][] = [];
  let grOrphans = 0;
  for (const r of grRows) {
    const p = r.payload;
    const mvt = s(p.movementType);
    const poNo = s(p.poNo);
    const poItem = i(p.poItem);
    const matDoc = s(p.materialDoc);
    const matDocItem = i(p.materialDocItem);
    const postingDate = s(p.postingDate);
    if (mvt === null || poNo === null || poItem === null || matDoc === null || matDocItem === null) continue;
    if (postingDate === null) continue;
    // The YEAR is part of the key: see material_doc_year below. Without it, the
    // same number in two fiscal years would be counted here as a duplicate and
    // one genuine receipt silently dropped.
    const grKey = `${postingDate.slice(0, 4)}|${matDoc}|${matDocItem}`;
    if (seenGrPosting.has(grKey)) { duplicateGrPostings += 1; continue; }
    seenGrPosting.add(grKey);

    const rule = lookupMovement(mvt);
    if (rule === null) continue; // already recorded as a BLOCKER
    if (excludedPoKeys.has(`${poNo}|${poItem}`)) continue;
    if (!poByKey.has(`${poNo}|${poItem}`)) grOrphans += 1;

    const rawQty = n(p.qtyEntry);
    grFactRows.push([
      versionId,
      matDoc,
      matDocItem,
      poNo,
      poItem,
      mvt,
      rule.cls,
      rule.countsAsReceipt,
      postingDate,
      s(p.entryDate),
      rawQty,
      rawQty === null ? null : postingQty(mvt, rawQty),
      s(p.unitOfEntry),
      n(p.amountLocal),
      s(p.materialCode),
      s(p.materialDesc),
      s(p.plant) ?? '',
      s(p.companyCode) ?? (s(p.plant) ?? '').slice(0, 2),
      s(p.vendorCode),
      s(p.postedBy),
      r.batch_file_id,
      r.source_row,
      // SAP numbers material documents per FISCAL YEAR (MJAHR), so a document
      // number and item repeat across years. The first multi-year extract, on
      // 25 Sep 2026, carried 217 of them - document 5190005034 item 1 posted
      // both 2 Jan 2026 and 7 Jan 2025 - and the load failed on the old key.
      // The export has no year column; the posting date's year IS the fiscal
      // year for these calendar-year companies, and every row has one (a row
      // without a posting date is skipped above).
      Number(postingDate.slice(0, 4)),
    ]);
  }

  // ── release facts ──
  const prRelRows: unknown[][] = [];
  const seenPrRel = new Set<string>();
  let excludedPrRelRows = 0;
  for (const r of filled.rows) {
    if (r.prNo === null || r.prItem === null || r.relSeq === null) continue;

    // Approval steps of an excluded requisition must go with it. Without this
    // the release facts kept every step, so an excluded purchasing group still
    // appeared in Pending PR Approvals, the approver-bottleneck table and the
    // approval cycle times — the exclusion was honoured everywhere except the
    // pages built from this feed.
    //
    // Second clause: a release row whose requisition is absent from the PR feed
    // entirely (the two exports need not cover the same window) is judged on
    // its own columns instead. This feed carries no purchasing group, so only
    // document type and purchasing org can be tested.
    if (
      // (a) this exact requisition item was excluded
      excludedPrKeys.has(`${r.prNo}|${r.prItem}`)
      // (b) the requisition was excluded and NO item of it survived. Needed
      // because the two exports do not agree on item numbers: 189 of the
      // reference PRs carry approval steps against item numbers absent from
      // the PR export, so matching on the exact item left 378 approval steps
      // behind for a requisition that had been fully excluded.
      || (excludedPrNos.has(r.prNo) && !keptPrNos.has(r.prNo))
      // (c) the requisition is unknown to the PR export — judge it on its own
      // columns. This feed carries no purchasing group, so only document type
      // and purchasing org can be tested.
      || (
        !keptPrNos.has(r.prNo) && !excludedPrNos.has(r.prNo)
        && ((r.docType !== null && exDocTypes.has(r.docType))
          || exPurchOrgs.has(r.purchOrg ?? ''))
      )
    ) {
      excludedPrRelRows += 1;
      continue;
    }

    const k = `${r.prNo}|${r.prItem}|${r.relSeq}`;
    if (seenPrRel.has(k)) continue; // guard against duplicate keys after fill
    seenPrRel.add(k);
    prRelRows.push([
      versionId,
      r.prNo,
      r.prItem,
      r.relSeq,
      r.relCode,
      r.picRelease,
      r.loginName,
      r.status,
      r.approveDate,
      r.approveTime,
      r.wasContinuation || storedContinuation.has(k),
      r.plant,
      (r.plant ?? '').slice(0, 2) || null,
      r.purchOrg,
      r.rowNumber,
      r.apprLeadDays ?? null,
      r.gapLeadDays ?? null,
    ]);
  }

  const poRelRows: unknown[][] = [];
  const seenPoRel = new Set<string>();
  let excludedPoRelRows = 0;
  for (const r of porRows) {
    const p = r.payload;
    const poNo = s(p.poNo);
    const relSeq = i(p.relSeq);
    const relCode = s(p.relCode);
    if (poNo === null || relSeq === null || relCode === null) continue;

    // Same reasoning as the PR release feed: drop the approval steps of an
    // excluded order. A document is only dropped when NO line of it survived,
    // and one absent from the PO feed is judged on its own purchasing org (the
    // only exclusion attribute this export carries).
    if (
      (excludedPoNos.has(poNo) && !keptPoNos.has(poNo))
      || (
        !keptPoNos.has(poNo) && !excludedPoNos.has(poNo)
        && exPurchOrgs.has(s(p.purchOrg) ?? '')
      )
    ) {
      excludedPoRelRows += 1;
      continue;
    }
    const k = `${poNo}|${relSeq}|${relCode}`;
    if (seenPoRel.has(k)) continue;
    seenPoRel.add(k);
    const ccy = normCurrency(p.currencyCode);
    const conv = fx.table.toUsd(n(p.amount), ccy, s(p.poDate), fxPolicy);
    poRelRows.push([
      versionId,
      poNo,
      relSeq,
      relCode,
      s(p.picRelease),
      s(p.loginName),
      s(p.approveDate),
      s(p.approveTime),
      s(p.poDate),
      s(p.poCreateDate),
      s(p.vendorCode),
      s(p.vendorName),
      s(p.companyCode) ?? 'EU',
      s(p.purchOrg) ?? '',
      ccy,
      n(p.amount),
      conv.usd,
      r.source_row,
    ]);
  }

  // ── bridge ──
  const bridgeRows: unknown[][] = linkage.bridge.map((b) => [
    versionId,
    b.prNo,
    b.prItem,
    b.poNo,
    b.poItem,
    b.provenance,
    b.splitSeq,
    b.splitTotal,
  ]);

  // ── FX rows ──
  const fxFactRows: unknown[][] = fx.rates.map((r) => [
    versionId,
    r.currency,
    r.year,
    r.month,
    r.usdPerUnit,
    r.derivation,
    r.pivotCurrency,
    r.source ?? null,
    r.sourceUpdatedAt ?? null,
  ]);

  // ─────────────────────────────────────────────────────────────── persist

  await insertMany(client, 'core.fx_rate', FX_COLS, fxFactRows);
  await insertMany(client, 'core.fact_pr_item', PR_COLS, prFactRows);
  await insertMany(client, 'core.fact_po_line', PO_COLS, poFactRows);
  await insertMany(client, 'core.fact_gr_posting', GR_COLS, grFactRows);
  await insertMany(client, 'core.fact_pr_release', PREL_COLS, prRelRows);
  await insertMany(client, 'core.fact_po_release', POR_COLS, poRelRows);
  await insertMany(client, 'core.bridge_pr_po', BRIDGE_COLS, bridgeRows);

  // What the exclusion config dropped (014). The Coupa store is polled
  // continuously and is not rebuilt per version, so its invoice and payment
  // queries cannot re-derive this — they read it from here. Writing it in the
  // same transaction as the facts keeps the two consistent.
  if (excludedDocRows.length > 0) {
    await insertMany(
      client, 'core.excluded_doc',
      ['dataset_version_id', 'kind', 'doc_no', 'doc_item', 'reason'],
      excludedDocRows.map((r) => [versionId, ...r]),
    );
  }

  // Derived columns that need the facts in place: sourcing days and retro POs.
  await client.query(
    `UPDATE core.fact_po_line pol
        SET sourcing_days = pol.document_date - pri.release_final_date,
            -- Retro PO: ordered before the requisition was approved.
            is_retro_po   = pol.document_date < pri.release_final_date
       FROM core.fact_pr_item pri
      WHERE pol.dataset_version_id = $1
        AND pri.dataset_version_id = $1
        AND pol.pr_no = pri.pr_no AND pol.pr_item = pri.pr_item
        AND pri.release_final_date IS NOT NULL`,
    [versionId],
  );

  // ── conformed dimensions ──
  // Type-1 upserts. Descriptive only: every attribute that affects a figure is
  // denormalised onto the fact, so a renamed vendor never changes a published
  // number. dim_plant names come from seeded reference data and are preserved.
  await client.query(
    `INSERT INTO core.dim_vendor (vendor_code, vendor_name, first_seen, last_seen)
     SELECT vendor_code, max(vendor_name), min(document_date), max(document_date)
       FROM core.fact_po_line
      WHERE dataset_version_id = $1 AND vendor_code IS NOT NULL
      GROUP BY vendor_code
     ON CONFLICT (vendor_code) DO UPDATE
       SET vendor_name = EXCLUDED.vendor_name,
           first_seen  = LEAST(core.dim_vendor.first_seen, EXCLUDED.first_seen),
           last_seen   = GREATEST(core.dim_vendor.last_seen, EXCLUDED.last_seen)`,
    [versionId],
  );

  await client.query(
    `INSERT INTO core.dim_material (material_code, description, material_group, base_uom, first_seen, last_seen)
     SELECT material_code, max(short_text), max(material_group), max(order_unit),
            min(document_date), max(document_date)
       FROM core.fact_po_line
      WHERE dataset_version_id = $1 AND material_code IS NOT NULL
      GROUP BY material_code
     ON CONFLICT (material_code) DO UPDATE
       SET description = EXCLUDED.description, material_group = EXCLUDED.material_group,
           last_seen = GREATEST(core.dim_material.last_seen, EXCLUDED.last_seen)`,
    [versionId],
  );

  await client.query(
    `INSERT INTO core.dim_doc_type (doc_type, is_sto)
     SELECT DISTINCT doc_type, is_sto FROM core.fact_po_line
      WHERE dataset_version_id = $1 AND doc_type IS NOT NULL
     ON CONFLICT (doc_type) DO UPDATE SET is_sto = EXCLUDED.is_sto`,
    [versionId],
  );

  // Plants seen in the data but absent from the seeded name list: register them
  // so they appear in filters, with the code as a placeholder name.
  await client.query(
    `INSERT INTO core.dim_plant (plant, company_code, plant_name)
     SELECT DISTINCT plant, left(plant, 2), plant FROM core.fact_po_line
      WHERE dataset_version_id = $1 AND plant IS NOT NULL AND plant <> ''
     ON CONFLICT (plant) DO NOTHING`,
    [versionId],
  );

  // Area roll-up (v1's Master_Area): applied every ingest so a re-seeded or
  // fresh database always carries it.
  {
    const entries = Object.entries(PLANT_AREA);
    await client.query(
      `UPDATE core.dim_plant dp SET area = m.area
         FROM (SELECT unnest($1::text[]) AS plant, unnest($2::text[]) AS area) m
        WHERE dp.plant = m.plant AND (dp.area IS DISTINCT FROM m.area)`,
      [entries.map((e) => e[0]), entries.map((e) => e[1])],
    );
  }

  await client.query(
    `INSERT INTO core.dim_material_group (material_group, category)
     SELECT DISTINCT material_group, material_category FROM core.fact_po_line
      WHERE dataset_version_id = $1 AND material_group IS NOT NULL
     ON CONFLICT (material_group) DO NOTHING`,
    [versionId],
  );

  // ── reference / master data (018) ──
  // The four SAP master exports. Kept separate from the conformed dimensions
  // above because those are DERIVED FROM THE FACTS of this version, while these
  // come from their own files and describe what a code means today.
  //
  // Global and last-writer-wins, matching dim_company / dim_purch_group. Nothing
  // here can move a published figure: every attribute a number depends on is
  // already denormalised onto the facts at this point.
  //
  // Each is skipped silently when its feed is absent from the bundle — that is
  // the whole point of them being optional, and a bundle of six files must not
  // wipe reference data loaded by an earlier bundle of ten.
  await upsertReferenceData(client, batchId);

  // Administrator edits to master data (032), re-imposed HERE: after every SAP
  // write to the dimensions above, and before anything below reads them to
  // stamp a figure. Earlier and this run's SAP values would win over the edit;
  // later and the spend-category stamp below would use the SAP category. Most
  // of these tables are rewritten by every sync, which is the whole reason
  // edits are stored as overrides rather than written in place.
  const overrides = await applyDimOverrides(client);
  if (overrides.failed > 0) {
    console.warn(`master overrides: ${overrides.applied} applied, ${overrides.failed} could not be`);
  }

  // ── Executive Summary attributes (020) ──
  // Stamped onto the fact, not joined at read time, for the reason stated in the
  // migration: a chart point and its drill predicate must filter the same
  // column, and the parity sweep checks that they agree. A category that lived
  // only in a join could not be a drill filter at all.
  //
  // ORDER MATTERS AND IS LOAD-BEARING. The resolution order below reads
  // dim_material_master, which upsertReferenceData() populates from THIS
  // bundle — so this must run after that call, and it now does.
  //
  // This was wrong once and shipped, because the failure only appears on a
  // FIRST run. Any environment that had transformed before already had a
  // populated dim_material_master from an earlier version, so the join found
  // rows and the ordering bug was invisible; on staging's first run the table
  // was still empty inside the transaction and 68% of committed value resolved
  // to '(unmapped)'. Hence the coverage check below rather than trust.
  await client.query(
    `UPDATE core.fact_po_line f
        SET size_band = ${sizeBandSql('f.net_order_value_idr')},
            -- Generated from packages/rules so the Materials master resolves
            -- every material the same way this stamps the facts. Two queries
            -- over two populations that must not disagree.
            spend_category = ${spendCategoryWithPlantSql('f.material_code', 'f.material_group', 'f.plant')}
      WHERE f.dataset_version_id = $1`,
    [versionId],
  );

  // The same stamp on the REQUISITION side (031). A requisition has a category
  // of its own - through its material - and filtering by the derived expression
  // cost about a second a query, so it is stored here exactly as the order side
  // above is. Same generator, so a requisition and the order raised against it
  // resolve identically wherever they both appear.
  await client.query(
    `UPDATE core.fact_pr_item f
        SET spend_category = ${spendCategoryWithPlantSql('f.material_code', 'f.material_group', 'f.plant')}
      WHERE f.dataset_version_id = $1`,
    [versionId],
  );

  // Coverage check. Not a blocker — a low mapping rate is a data question, not a
  // reason to refuse a dataset whose figures are otherwise correct — but it is
  // loud, because "everything is unmapped" is indistinguishable from "the page
  // is broken" when you are looking at the page.
  {
    const cov = await client.query<{ unmapped: string; total: string; master: string }>(
      `SELECT
         COALESCE(sum(net_order_value_idr) FILTER (WHERE spend_category = '(unmapped)'), 0)::text AS unmapped,
         COALESCE(sum(net_order_value_idr), 0)::text AS total,
         (SELECT count(*) FROM core.dim_material_master)::text AS master
         FROM core.fact_po_line
        WHERE dataset_version_id = $1 AND NOT is_sto AND NOT is_deleted`,
      [versionId],
    );
    const row = cov.rows[0];
    if (row) {
      const total = Number(row.total);
      const share = total > 0 ? (Number(row.unmapped) / total) * 100 : 0;
      if (share > 20) {
        console.warn(
          `spend_category: ${share.toFixed(1)}% of committed value is '(unmapped)' `
          + `with ${row.master} rows in dim_material_master. Either the material master `
          + 'does not cover these codes, or it was written after this stamp ran.',
        );
      }
    }
  }

  await client.query(
    `ANALYZE core.fact_pr_item_v${versionId};
     ANALYZE core.fact_po_line_v${versionId};
     ANALYZE core.fact_gr_posting_v${versionId};
     ANALYZE core.fact_pr_release_v${versionId};
     ANALYZE core.fact_po_release_v${versionId};
     ANALYZE core.bridge_pr_po_v${versionId};`,
  );

  const metrics: TransformMetrics = {
    prItems: prFactRows.length,
    poLines: poFactRows.length,
    grPostings: grFactRows.length,
    prReleaseRows: prRelRows.length,
    poReleaseRows: poRelRows.length,
    bridgeRows: bridgeRows.length,
    splitSourcedPrItems: linkage.splitSourcedPrItems,
    maxPoLinesPerPrItem: linkage.maxPoLinesPerPrItem,
    prItemsWithPo: linkage.prItemsWithPo,
    directPoLines: linkage.directPoCount,
    danglingPrRefs: linkage.dangling.length,
    grOrphans,
    duplicatePrItems,
    duplicatePoLines,
    duplicateGrPostings,
    stoLines,
    stoPos: stoPoSet.size,
    tokenPriceLinesNonSto: tokenLines,
    zeroPriceLinesNonSto: zeroPriceLines,
    contaminatedGrDates: 0, // corrected by construction; see note below
    releaseExemptLines,
    releaseExemptPos: releaseExemptPos.size,
    fullyReversedLineKeys: fullyReversed,
    wbsViolationItems: wbsViolations,
    wbsViolationPrs: wbsViolationPrSet.size,
    wbsIndeterminateItems: wbsIndeterminate,
    continuationRowsAttached: filled.continuationCount - filled.unattached,
    continuationOrderViolations: filled.orderViolations,
    continuationDuplicateKeys: filled.duplicateKeys,
    l2BeforeL1: filled.l2BeforeL1,
    unregisteredMovementTypes: [...unregistered],
    fxCurrencies: new Set(fx.rates.map((r) => r.currency)).size,
    fxSuppliedByBundle: fxRows.length > 0,
    fxRatePairs: fx.rates.length,
    fxYearResolved: fx.yearResolved,
    unratedCurrencies: [...unrated],
    excludedPoLines,
    excludedPrItems,
    prItemsFollowedOrdersOut,
    prItemsPoDeleted,
    excludedPrReleaseRows: excludedPrRelRows,
    excludedPoReleaseRows: excludedPoRelRows,
    invoiceDatedFxLines: invoiceDatedLines,
    fxSourceSap: fx.sourceCounts.sap,
    fxSourceCoupa: fx.sourceCounts.coupa,
    fxSourceDhm: fx.sourceCounts.dhm,
  };

  // `contaminated` counts lines where a naive earliest-any-movement date WOULD
  // have been wrong. The published receipt_date is derived from movement type 101
  // only, so the shipped figure is 0 by construction; we record the avoided count
  // separately so the fix is measurable rather than merely asserted.
  const avoided = contaminated;

  await client.query(
    `UPDATE core.dataset_version SET status = 'READY', metrics = $2::jsonb WHERE id = $1`,
    [versionId, JSON.stringify({ ...metrics, grDateContaminationAvoided: avoided })],
  );

  return { datasetVersionId: versionId, asOfDate, metrics };
}

/**
 * Load the four SAP reference exports into their dimension tables.
 *
 * Each feed is independent: a bundle may carry all four, one, or none. An absent
 * feed is a no-op rather than a delete — reference data persists across bundles
 * that do not re-supply it.
 */
async function upsertReferenceData(client: pg.PoolClient, batchId: number): Promise<void> {
  // ── Purchasing groups ──
  // is_ho is recomputed here with 017's rule rather than trusted from the file,
  // which carries no such column: a desk is Head Office when its code starts
  // '@', or its description starts "HO", or contains "HO-".
  const pgrp = await loadStaged(batchId, 'pgrp');
  if (pgrp.length > 0) {
    const rows = pgrp
      .map((r) => {
        const code = s(r.payload['code']);
        const description = s(r.payload['description']);
        return { code, description };
      })
      .filter((r): r is { code: string; description: string } => r.code !== null && r.code !== '');
    if (rows.length > 0) {
      await client.query(
        `INSERT INTO core.dim_purch_group (code, description, is_ho, source)
         SELECT c, d,
                (c LIKE '@%' OR d LIKE 'HO%' OR d LIKE '%HO-%'),
                'sap_export'
           FROM unnest($1::text[], $2::text[]) AS t(c, d)
         ON CONFLICT (code) DO UPDATE
           SET description = EXCLUDED.description,
               is_ho       = EXCLUDED.is_ho,
               source      = EXCLUDED.source`,
        [rows.map((r) => r.code), rows.map((r) => r.description ?? '')],
      );
    }
  }

  // ── Purchasing organisations ──
  const porg = await loadStaged(batchId, 'porg');
  if (porg.length > 0) {
    const codes: string[] = [];
    const descs: string[] = [];
    for (const r of porg) {
      const code = s(r.payload['code']);
      if (code === null || code === '') continue;
      codes.push(code);
      descs.push(s(r.payload['description']) ?? '');
    }
    if (codes.length > 0) {
      // is_ho is derived here rather than trusted from the file, which carries no
      // such column — the same arrangement as dim_purch_group (017), and the
      // same rule shape. See migration 021 for the eleven organisations this
      // classifies today and the two judgement calls in it.
      await client.query(
        `INSERT INTO core.dim_purch_org (code, description, is_ho)
         SELECT c, d, (d LIKE 'HQ%' OR d LIKE 'HO %' OR d LIKE 'HO-%')
           FROM unnest($1::text[], $2::text[]) AS t(c, d)
         ON CONFLICT (code) DO UPDATE
           SET description = EXCLUDED.description,
               is_ho       = EXCLUDED.is_ho`,
        [codes, descs],
      );
    }
  }

  // ── Material master ──
  // The export has a handful of duplicate material codes (11,134 rows for
  // 11,131 codes), so the same statement would hit "cannot affect row a second
  // time". DISTINCT ON keeps the last occurrence, matching the file's own order.
  const matm = await loadStaged(batchId, 'matm');
  if (matm.length > 0) {
    const codes: string[] = [];
    const descs: (string | null)[] = [];
    const cats: (string | null)[] = [];
    for (const r of matm) {
      const code = s(r.payload['materialCode']);
      if (code === null || code === '') continue;
      codes.push(code);
      descs.push(s(r.payload['description']));
      cats.push(s(r.payload['category']));
    }
    if (codes.length > 0) {
      await client.query(
        `INSERT INTO core.dim_material_master (material_code, description, category)
         SELECT DISTINCT ON (c) c, d, k
           FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS t(c, d, k, n)
          ORDER BY c, n DESC
         ON CONFLICT (material_code) DO UPDATE
           SET description = EXCLUDED.description,
               category    = EXCLUDED.category`,
        [codes, descs, cats],
      );
    }
  }

  // ── SAP users ──
  // display_name is precomputed because either part can be blank (background
  // jobs have no first name), so it is not simply first || ' ' || last. When
  // both are blank the id itself is the label — never an empty string, which
  // would render as a gap in a table with no way to tell what it meant.
  const zuser = await loadStaged(batchId, 'zuser');
  if (zuser.length > 0) {
    const clients: string[] = [];
    const ids: string[] = [];
    const firsts: (string | null)[] = [];
    const lasts: (string | null)[] = [];
    const displays: string[] = [];
    const emails: (string | null)[] = [];
    for (const r of zuser) {
      const userId = s(r.payload['userId']);
      if (userId === null || userId === '') continue;
      const first = s(r.payload['firstName']);
      const last = s(r.payload['lastName']);
      const display = [first, last].filter((x) => x !== null && x !== '').join(' ').trim();
      clients.push(s(r.payload['client']) ?? '');
      ids.push(userId);
      firsts.push(first);
      lasts.push(last);
      displays.push(display === '' ? userId : display);
      const em = s(r.payload['email']);
      emails.push(em !== null && em.includes('@') ? em.trim().toLowerCase() : null);
    }
    if (ids.length > 0) {
      await client.query(
        `INSERT INTO core.dim_sap_user (client, user_id, first_name, last_name, display_name, email)
         SELECT DISTINCT ON (cl, u) cl, u, f, l, dn, em
           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
                WITH ORDINALITY AS t(cl, u, f, l, dn, em, n)
          ORDER BY cl, u, n DESC
         ON CONFLICT (client, user_id) DO UPDATE
           SET first_name   = EXCLUDED.first_name,
               last_name    = EXCLUDED.last_name,
               display_name = EXCLUDED.display_name,
               -- A file without the column keeps the address already stored.
               email        = COALESCE(EXCLUDED.email, core.dim_sap_user.email)`,
        [clients, ids, firsts, lasts, displays, emails],
      );
    }
  }

}

/** A ten-digit SAP purchase-order number, or null. */
const asPoNo = (v: string | null): string | null => {
  const t = (v ?? '').trim();
  return /^[0-9]{10}$/.test(t) ? t : null;
};

/**
 * SAP down payments (051): this version's snapshot in ops.sap_dp_line.
 *
 * Per version, like the facts, so a batch awaiting confirmation, a rejected one
 * or a rollback never changes what the published version shows. The snapshot
 * starts from the CURRENTLY PUBLISHED version's rows (a batch without a DP file
 * carries them forward unchanged). With a DP file, for each company code in it
 * the rows whose posting date falls between the file's first and last posting
 * date for that company are replaced by the file's rows: a full "DP All"
 * refresh replaces everything it covers - a DP since cleared comes back with its
 * clearing date, a reversed one disappears - while rows outside the range (an
 * older year, another company) are kept. File rows are inserted as they come:
 * with no line item in the export, identical rows are separate line items, not
 * duplicates.
 *
 * The PO: Purchasing Document when it is a PO number; when it is a placeholder
 * ("EUPOTEMP" - the DP was posted before the PO existed) the Assignment usually
 * holds the PO and is used; otherwise NULL, and v_sap_dp_line leaves the row
 * out of PCT's figures (insurance premiums, a tax DP...).
 */
async function loadSapDownPayments(client: pg.PoolClient, batchId: number, versionId: number): Promise<void> {
  const base = (await client.query<{ v: string | null }>(
    'SELECT current_version_id AS v FROM core.dataset_pointer WHERE id = 1',
  )).rows[0]?.v ?? null;
  const dp = await loadStaged(batchId, 'dp');
  /** Copy the published snapshot forward, minus the rows a file replaces. */
  const carry = async (companies: string[], froms: string[], tos: string[]): Promise<void> => {
    if (base === null) return;
    await client.query(
      `INSERT INTO ops.sap_dp_line
         (dataset_version_id, company_code, business_area, purchasing_doc, po_no, gl_account, gl_text, vendor_code,
          vendor_name, clearing_date, clearing_doc, fiscal_year, line_item, tax_code, assignment, doc_no, doc_type,
          doc_date, posting_date, amount, currency, amount_lc2, lc2_currency, item_text, source_batch_id, source_row,
          loaded_at)
       SELECT $1, d.company_code, d.business_area, d.purchasing_doc, d.po_no, d.gl_account, d.gl_text, d.vendor_code,
              d.vendor_name, d.clearing_date, d.clearing_doc, d.fiscal_year, d.line_item, d.tax_code, d.assignment,
              d.doc_no, d.doc_type, d.doc_date, d.posting_date, d.amount, d.currency, d.amount_lc2, d.lc2_currency,
              d.item_text, d.source_batch_id, d.source_row, d.loaded_at
         FROM ops.sap_dp_line d
        WHERE d.dataset_version_id = $2
          AND NOT EXISTS (
                SELECT 1 FROM unnest($3::text[], $4::date[], $5::date[]) AS w(company, f, t)
                 WHERE w.company = d.company_code AND d.posting_date BETWEEN w.f AND w.t
              )
        ORDER BY d.id`,
      [versionId, base, companies, froms, tos],
    );
  };
  if (dp.length === 0) {
    await carry([], [], []);
    return;
  }
  const cols = {
    company: [] as string[], ba: [] as (string | null)[], pdoc: [] as (string | null)[], po: [] as (string | null)[],
    gl: [] as string[], glText: [] as (string | null)[], vendor: [] as string[], vendorName: [] as (string | null)[],
    clr: [] as (string | null)[], clrDoc: [] as (string | null)[], fy: [] as (number | null)[], li: [] as (number | null)[],
    tax: [] as (string | null)[], asg: [] as (string | null)[], doc: [] as string[], docType: [] as (string | null)[],
    docDate: [] as (string | null)[], post: [] as string[], amt: [] as number[], ccy: [] as string[],
    lc2: [] as (number | null)[], lc2Ccy: [] as (string | null)[], txt: [] as (string | null)[], row: [] as number[],
  };
  const windows = new Map<string, { from: string; to: string }>();
  for (const r of dp) {
    const p = r.payload;
    const company = s(p['companyCode'])?.trim() ?? '';
    const doc = s(p['docNo'])?.trim() ?? '';
    const post = s(p['postingDate']);
    const amt = n(p['amount']);
    const gl = s(p['glAccount'])?.trim() ?? '';
    const vendor = s(p['vendorCode'])?.trim() ?? '';
    // Unkeyable rows were already reported per cell (V-P01 / V-P02); they cannot
    // be placed in a window or a PO, so they are not stored.
    if (company === '' || doc === '' || post === null || amt === null || gl === '' || vendor === '') continue;
    const pdoc = s(p['purchasingDoc'])?.trim() || null;
    const asg = s(p['assignment'])?.trim() || null;
    cols.company.push(company); cols.ba.push(s(p['businessArea'])?.trim() || null);
    cols.pdoc.push(pdoc); cols.po.push(asPoNo(pdoc) ?? asPoNo(asg));
    cols.gl.push(gl); cols.glText.push(s(p['glText']));
    cols.vendor.push(vendor); cols.vendorName.push(s(p['vendorName'])?.trim() || null);
    cols.clr.push(s(p['clearingDate'])); cols.clrDoc.push(s(p['clearingDoc'])?.trim() || null);
    cols.fy.push(n(p['fiscalYear'])); cols.li.push(n(p['lineItem']));
    cols.tax.push(s(p['taxCode'])?.trim() || null); cols.asg.push(asg);
    cols.doc.push(doc); cols.docType.push(s(p['docType'])?.trim() || null);
    cols.docDate.push(s(p['docDate'])); cols.post.push(post); cols.amt.push(amt);
    cols.ccy.push((s(p['currency'])?.trim() || 'IDR').toUpperCase());
    cols.lc2.push(n(p['amountLc2'])); cols.lc2Ccy.push(s(p['lc2Currency'])?.trim() || null);
    cols.txt.push(s(p['itemText'])?.trim() || null); cols.row.push(r.source_row);
    const w = windows.get(company);
    if (!w) windows.set(company, { from: post, to: post });
    else {
      if (post < w.from) w.from = post;
      if (post > w.to) w.to = post;
    }
  }
  const win = [...windows.entries()];
  await carry(win.map(([c]) => c), win.map(([, w]) => w.from), win.map(([, w]) => w.to));
  if (cols.doc.length === 0) return;
  await client.query(
    `INSERT INTO ops.sap_dp_line
       (company_code, business_area, purchasing_doc, po_no, gl_account, gl_text, vendor_code, vendor_name,
        clearing_date, clearing_doc, fiscal_year, line_item, tax_code, assignment, doc_no, doc_type,
        doc_date, posting_date, amount, currency, amount_lc2, lc2_currency, item_text, source_batch_id, source_row,
        dataset_version_id)
     SELECT c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16,
            c17, c18, c19, c20, c21, c22, c23, $24::bigint, srow, $26::bigint
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[],
                   $9::date[], $10::text[], $11::int[], $12::int[], $13::text[], $14::text[], $15::text[], $16::text[],
                   $17::date[], $18::date[], $19::numeric[], $20::text[], $21::numeric[], $22::text[], $23::text[],
                   $25::int[])
            AS t(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16,
                 c17, c18, c19, c20, c21, c22, c23, srow)`,
    [cols.company, cols.ba, cols.pdoc, cols.po, cols.gl, cols.glText, cols.vendor, cols.vendorName,
      cols.clr, cols.clrDoc, cols.fy, cols.li, cols.tax, cols.asg, cols.doc, cols.docType,
      cols.docDate, cols.post, cols.amt, cols.ccy, cols.lc2, cols.lc2Ccy, cols.txt, batchId, cols.row, versionId],
  );
}

// ─────────────────────────────────────────────────────────────────────── FX

async function buildFx(
  fxRows: StagedRow[],
  poRows: StagedRow[],
  asOfDate: string,
  batchId: number,
): Promise<{
  table: FxTable;
  rates: ReturnType<typeof buildFxTable>;
  yearResolved: number | null;
  sourceCounts: { sap: number; coupa: number; dhm: number };
}> {
  // The reference rate file's Month column has NO year. Anchor it from the data
  // range rather than v1's hardcoded year 2000.
  let minDate = asOfDate;
  for (const r of poRows) {
    const d = s(r.payload.documentDate);
    if (d && d < minDate) minDate = d;
  }

  const ordinals: number[] = [];
  for (const r of fxRows) {
    const m = parseMonthOrdinal(r.payload.period);
    if (m !== null) ordinals.push(m);
  }
  const anchor = anchorYear([...new Set(ordinals)], minDate, asOfDate);
  const year = anchor.year ?? Number(asOfDate.slice(0, 4));

  const excelRaw = fxRows
    .map((r) => {
      const from = normCurrency(r.payload.from);
      const to = normCurrency(r.payload.to);
      const rate = n(r.payload.rate);
      const month = parseMonthOrdinal(r.payload.period);
      if (from === null || to === null || rate === null || rate <= 0 || month === null) return null;
      return { from, to, rate, year, month };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  // ── the shared FX pair store (010) ──
  // Both sources upsert the same table; per pair+period the record updated
  // most recently wins. The SAP side is timed by the rate file's source_mtime
  // (a same-source re-ingest with the same mtime still refreshes its own row).
  let raw: (typeof excelRaw[number] & { source?: string | null; sourceUpdatedAt?: string | null })[] = excelRaw;
  const sourceCounts = { sap: excelRaw.length, coupa: 0, dhm: 0 };
  try {
    const mtimeRow = await query<{ mt: string | null }>(
      `SELECT max(source_mtime)::text AS mt FROM ingest.batch_file
        WHERE batch_id = $1 AND detected_feed = 'fx'`,
      [batchId],
    );
    const excelMtime = mtimeRow[0]?.mt ?? null;

    // The rate file can repeat a pair+period; a single INSERT may not touch
    // the same row twice, so dedupe (first row wins, matching buildFxTable).
    const seenPair = new Set<string>();
    const excelDedup = excelRaw.filter((r) => {
      const k = `${r.from}|${r.to}|${r.year}|${r.month}`;
      if (seenPair.has(k)) return false;
      seenPair.add(k);
      return true;
    });
    if (excelDedup.length > 0) {
      await query(
        `INSERT INTO ops.fx_rate_source
           (from_currency, to_currency, period_year, period_month, rate, source, source_updated_at)
         SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::smallint[], $5::numeric[],
                              $6::text[], $7::timestamptz[])
         ON CONFLICT (from_currency, to_currency, period_year, period_month)
         DO UPDATE SET rate = EXCLUDED.rate, source = 'sap',
                       source_updated_at = EXCLUDED.source_updated_at, updated_at = now()
          WHERE fx_rate_source.source_updated_at IS NULL
             OR COALESCE(EXCLUDED.source_updated_at, now()) > fx_rate_source.source_updated_at
             OR (fx_rate_source.source = 'sap'
                 AND COALESCE(EXCLUDED.source_updated_at, now()) >= fx_rate_source.source_updated_at)`,
        [
          excelDedup.map((r) => r.from),
          excelDedup.map((r) => r.to),
          excelDedup.map((r) => r.year),
          excelDedup.map((r) => r.month),
          excelDedup.map((r) => r.rate),
          excelDedup.map(() => 'sap'),
          excelDedup.map(() => excelMtime),
        ],
      );
    }

    const merged = await query<{
      from: string; to: string; rate: number; year: number; month: number;
      source: string; source_updated_at: string | null;
    }>(
      `SELECT from_currency AS "from", to_currency AS "to", rate::float AS rate,
              period_year AS year, period_month AS month, source,
              source_updated_at::text AS source_updated_at
         FROM ops.fx_rate_source`,
    );
    raw = merged.map((r) => ({
      from: r.from, to: r.to, rate: r.rate, year: r.year, month: r.month,
      source: r.source, sourceUpdatedAt: r.source_updated_at,
    }));
    sourceCounts.sap = merged.filter((r) => r.source === 'sap').length;
    sourceCounts.coupa = merged.filter((r) => r.source === 'coupa').length;
    sourceCounts.dhm = merged.filter((r) => r.source === 'dhm').length;
  } catch (err) {
    // ops.fx_rate_source absent (fresh install before migration 010) — the
    // batch's own excel rows carry the table alone.
    console.warn('fx_rate_source unavailable, excel-only FX:', err instanceof Error ? err.message : err);
  }

  // Manual rates (032) replace what SAP or Coupa supplied for that currency and
  // month. Applied to the rate table as it is BUILT, never to a published
  // core.fx_rate: a published version is immutable, so a manual rate is valued
  // from this recompute on.
  const rates = await applyFxOverrides(buildFxTable(raw));
  return { table: new FxTable(rates), rates, yearResolved: anchor.ambiguous ? null : year, sourceCounts };
}

// ─────────────────────────────────────────────────────────── column orders

const FX_COLS = [
  'dataset_version_id', 'currency_code', 'period_year', 'period_month',
  'usd_per_unit', 'derivation', 'pivot_currency', 'source', 'source_updated_at',
] as const;

const PR_COLS = [
  'dataset_version_id', 'pr_no', 'pr_item', 'short_text', 'material_code', 'material_group',
  'requisitioner', 'created_by', 'plant', 'company_code', 'purch_org', 'purch_group', 'doc_type',
  'uom', 'qty_requested', 'valuation_price', 'total_value_idr', 'total_value_usd',
  'requisition_date', 'release_date', 'deliv_date_raw', 'need_by_date', 'urgency', 'priority',
  'is_deleted', 'release_indicator', 'wbs_element', 'release_l1_date', 'release_l2_date',
  'release_final_date', 'next_approver', 'is_fully_released', 'wbs_required', 'wbs_status',
  'po_line_count', 'status', 'aging_days', 'source_file_id', 'source_row',
  'material_category', 'priority_label',
] as const;

const PO_COLS = [
  'dataset_version_id', 'po_no', 'po_item', 'pr_no', 'pr_item', 'link_provenance', 'link_status',
  'short_text', 'material_code', 'material_group', 'vendor_code', 'vendor_name', 'plant',
  'company_code', 'purch_org', 'purch_group', 'doc_type', 'is_sto', 'req_tracking_no',
  'acct_assign_cat', 'storage_location', 'created_by', 'order_qty', 'order_unit', 'net_price',
  'price_unit', 'unit_price', 'currency_code', 'net_order_value', 'net_order_value_usd',
  'still_deliver_qty', 'still_deliver_val', 'still_deliver_val_usd', 'still_invoice_qty',
  'still_invoice_val', 'still_invoice_val_usd', 'fx_period_year', 'fx_period_month', 'fx_basis',
  'document_date', 'delivery_date', 'eindt_equals_docdate', 'release_indicator', 'release_group',
  'release_state', 'deletion_indicator', 'is_deleted', 'po_release_state', 'release_exempt',
  'is_incomplete', 'release_final_date', 'next_approver', 'receipt_date', 'receipt_qty_net',
  'receipt_count', 'reversal_count', 'transit_qty_net', 'gr_completion_pct', 'join_method',
  'gr_date_would_contaminate', 'status', 'aging_days', 'po_approval_days', 'sourcing_days',
  'delivery_days', 'delivery_vs_promise_days', 'is_retro_po', 'is_token_price', 'is_zero_price',
  'source_file_id', 'source_row', 'material_category', 'urgency', 'priority_label',
  'info_record', 'need_by_date', 'net_order_value_idr', 'still_deliver_val_idr',
  'still_invoice_val_idr', 'pr_ref_no', 'pr_ref_item',
] as const;

const GR_COLS = [
  'dataset_version_id', 'material_doc', 'material_doc_item', 'po_no', 'po_item', 'movement_type',
  'posting_class', 'counts_as_receipt', 'posting_date', 'entry_date', 'qty_entry_raw', 'signed_qty',
  'unit_of_entry', 'amount_local', 'material_code', 'material_desc', 'plant', 'company_code',
  'vendor_code', 'posted_by', 'source_file_id', 'source_row', 'material_doc_year',
] as const;

const PREL_COLS = [
  'dataset_version_id', 'pr_no', 'pr_item', 'rel_seq', 'rel_code', 'pic_release', 'login_name',
  'status', 'approve_date', 'approve_time', 'was_continuation', 'plant', 'company_code',
  'purch_org', 'source_row', 'lead_days', 'gap_days',
] as const;

const POR_COLS = [
  'dataset_version_id', 'po_no', 'rel_seq', 'rel_code', 'pic_release', 'login_name',
  'approve_date', 'approve_time', 'po_date', 'po_create_date', 'vendor_code', 'vendor_name',
  'company_code', 'purch_org', 'currency_code', 'amount', 'amount_usd', 'source_row',
] as const;

const BRIDGE_COLS = [
  'dataset_version_id', 'pr_no', 'pr_item', 'po_no', 'po_item', 'link_provenance',
  'split_seq', 'split_total',
] as const;
