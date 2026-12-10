/**
 * The late-delivery tolerance (10 Dec 2026, feedback 09 Dec: "a setting for
 * the late delivery tolerance, which decides the late status").
 *
 * A receipt up to N days after the PO delivery date counts as on time. Before
 * this the vendor pages used 7 days and the on-time KPI 0, so one vendor could
 * be on time on one page and late on another. One rule now,
 * `delivery.late_tolerance_days` (Admin -> Rules), read in SQL at query time so
 * every figure uses the value in force.
 */
import { query } from '../../db/client.js';

/** The tolerance in days, as an SQL scalar. Uncorrelated: evaluated once per query. */
export const LATE_TOL_SQL = `(SELECT COALESCE(
    (SELECT LEAST(GREATEST((_lt.rule_value #>> '{}')::int, 0), 365) FROM app.rule_config _lt
      WHERE _lt.rule_key = 'delivery.late_tolerance_days' AND _lt.effective_from <= CURRENT_DATE
      ORDER BY _lt.effective_from DESC LIMIT 1), 7))`;

/** The same value for text: notes and labels. */
export async function lateToleranceDays(): Promise<number> {
  const [r] = await query<{ d: number }>(`SELECT ${LATE_TOL_SQL} AS d`);
  return Number(r?.d ?? 7);
}
