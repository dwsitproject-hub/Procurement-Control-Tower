/**
 * The All / Procurement / Project switch (10 Dec 2026, feedback 09 Dec: "a
 * toggle to display All / Procurement / Project; Project shows only PRO2 and
 * PRO3").
 *
 * PRO2 and PRO3 are PURCHASING ORGANISATIONS in the data (the request said
 * purchasing group; no purchasing group carries those codes). The list is a
 * rule, `segments.project_purch_orgs`, editable in Admin -> Rules, and read in
 * SQL at query time so every page, figure and drill uses the list in force
 * without a reload. Procurement is everything that is not Project.
 *
 * A requisition is Project by its own org. An order line is Project by its own
 * org OR by the requisition it was raised from - PRO2 raises requisitions and
 * never orders, so its orders carry another org. A goods receipt follows its
 * order line. The Detail view's org is the requisition's on a linked row, so
 * it checks the order line too.
 */
import type { FactKind } from './globalfilter.js';

export type Segment = 'project' | 'procurement';

export function parseSegment(v: unknown): Segment | null {
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'project' || s === 'procurement' ? s : null;
}

/** The project orgs in force, as a one-column set. Uncorrelated: evaluated once. */
export const PROJECT_ORGS_SQL = `(SELECT jsonb_array_elements_text(COALESCE(
    (SELECT _rc.rule_value FROM app.rule_config _rc
      WHERE _rc.rule_key = 'segments.project_purch_orgs' AND _rc.effective_from <= CURRENT_DATE
      ORDER BY _rc.effective_from DESC LIMIT 1),
    '["PRO2","PRO3"]'::jsonb)))`;

/**
 * `o` is the outer row's qualifier WITH its dot ('pol.', 'f.') or '' for an
 * unaliased spec. The order-line and receipt forms are written as row-value
 * IN over an uncorrelated subquery, so they need no outer qualifier: a spec
 * that aliases its table (`FROM core.fact_po_line f`) and is filtered with ''
 * would reject `core.fact_po_line.pr_no` (sweep, 10 Dec 2026).
 */
function projectSql(kind: FactKind | 'detail', o: string): string {
  const org = (q: string) => `COALESCE(${q}purch_org, '') IN ${PROJECT_ORGS_SQL}`;
  const projectPrKeys = `(SELECT _sg.dataset_version_id, _sg.pr_no, _sg.pr_item FROM core.fact_pr_item _sg
                           WHERE ${org('_sg.')})`;
  switch (kind) {
    case 'pr_item':
    case 'pr_release':
    case 'po_release':
      return org(o);
    case 'po_line':
      return `(${org(o)} OR (${o}dataset_version_id, ${o}pr_no, ${o}pr_item) IN ${projectPrKeys})`;
    case 'gr_posting':
      return `(${o}dataset_version_id, ${o}po_no, ${o}po_item) IN
                (SELECT _sp.dataset_version_id, _sp.po_no, _sp.po_item FROM core.fact_po_line _sp
                  WHERE ${org('_sp.')} OR (_sp.dataset_version_id, _sp.pr_no, _sp.pr_item) IN ${projectPrKeys})`;
    case 'detail':
      return `(${org(o)} OR (${o}dataset_version_id, ${o}po_no, ${o}po_item) IN
                (SELECT _sp.dataset_version_id, _sp.po_no, _sp.po_item FROM core.fact_po_line _sp WHERE ${org('_sp.')}))`;
    default:
      return 'TRUE';
  }
}

export function segmentSql(kind: FactKind | 'detail', o: string, seg: Segment): string {
  const p = projectSql(kind, o);
  return seg === 'project' ? p : `NOT ${p}`;
}
