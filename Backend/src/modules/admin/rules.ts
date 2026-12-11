/**
 * Business-rule configuration — PRD §12, decisions D1-D3.
 *
 * Values are administrator-editable at runtime with an effective date and an
 * author. Each dataset version stores the snapshot in force when it was built,
 * so editing a threshold never changes a figure that has already been published.
 */

import { query } from '../../db/client.js';

export type RuleSnapshot = Record<string, unknown>;

export const RULE_DEFAULTS: RuleSnapshot = {
  'wbs.material_threshold_idr': 30_000_000,
  'wbs.service_threshold_idr': 150_000_000,
  'wbs.basis': 'per_item',
  'sto.doctype_suffix': '70',
  'aging.threshold_days': 60,
  'fx.policy': 'period_matched',
  'release.no_strategy_policy': 'flag_only',
  'asof.source': 'data_max',
  'freshness.ageing_days': 3,
  'freshness.stale_days': 7,
  'kpi.min_sample': 30,
  // Email notifications. Recipients and toggles are admin-editable; the SMTP
  // server and its password stay in the environment.
  'notify.recipients': [],
  'notify.on_ingest_success': true,
  'notify.on_ingest_failure': true,
  'notify.on_coupa_error': true,
  // Scheduled share-folder ingest. Admin-configurable at runtime; the env
  // values are only the initial defaults (SHARE_PATH is still env-only,
  // because the container has to be able to see the mount).
  'ingest.autopoll_enabled': false,
  'ingest.poll_interval_minutes': 30,
  'ingest.file_patterns': [],
  // SAP uploads merge into what is loaded (035): new records are added,
  // changed ones updated, nothing missing from a file is removed. false
  // restores the old full-replace load, where every upload must carry all five
  // exports and is the whole dataset on its own.
  'ingest.merge_enabled': true,
  // Partial loads (5 Nov 2026): a bad ROW is set aside and filed to failed,
  // and the rest of its file still loads; a file is set aside whole only when
  // none of it is usable (empty, no template, a required column missing).
  // Needs merging, which carries a set-aside feed forward. false restores
  // all-or-nothing: any blocker fails the whole run.
  'ingest.partial_load': true,
  // Deleted PRs and PO lines (and the orders of a deleted PR) are left out of
  // every fact at load time (7 Oct 2026). false keeps them, flagged, as before.
  'exclusions.deleted_docs': true,
  // PO numbers containing any of these texts are left out (10 Dec 2026):
  // temporary placeholder orders (SCPOTEMP...). Matched case-insensitively.
  'exclusions.po_no_contains': ['POTEMP'],
  // The Project segment of the All / Procurement / Project switch (10 Dec
  // 2026): these purchasing organisations. Read in SQL (segment.ts).
  'segments.project_purch_orgs': ['PRO2', 'PRO3'],
  // Days after the PO delivery date a receipt still counts as on time (10 Dec
  // 2026, feedback 09 Dec). The vendor pages used 7, the on-time KPI 0; one
  // rule now sets both.
  'delivery.late_tolerance_days': 7,
  // PR follow-up (11 Dec 2026): email the PR creator when the procurement team
  // sets Need Info or On hold. Needs the email in the SAP Users file.
  'notify.pr_followup_emails': true,
  // Vendor delivery reminders (11 Dec 2026). OFF until the procurement team is
  // ready; Admin -> Notifications previews what would be sent.
  'notify.vendor_reminder_enabled': false,
  'notify.vendor_reminder_days': 7,
  'notify.vendor_reminder_hour': 7,
  'notify.vendor_reminder_max_per_run': 300,
  'notify.vendor_reminder_max_data_age_days': 2,
  // Coupa poller (TECH_04 §3.4). Credentials are env-only, never here.
  'coupa.sync_enabled': false,
  'coupa.sync_interval_minutes': 10,
  'coupa.lookback_minutes': 15,
  'coupa.page_limit': 50,
};

/**
 * The rules in force on a given date: the latest row per key whose
 * effective_from is on or before that date.
 */
export async function loadRuleSnapshot(onDate?: string): Promise<RuleSnapshot> {
  const asOf = onDate ?? new Date().toISOString().slice(0, 10);
  const rows = await query<{ rule_key: string; rule_value: unknown; effective_from: string }>(
    `SELECT DISTINCT ON (rule_key) rule_key, rule_value, effective_from
       FROM app.rule_config
      WHERE effective_from <= $1::date
      ORDER BY rule_key, effective_from DESC`,
    [asOf],
  );

  const snapshot: RuleSnapshot = { ...RULE_DEFAULTS };
  for (const r of rows) snapshot[r.rule_key] = r.rule_value;
  // Recorded so the UI can show "effective <date>" next to affected figures.
  snapshot['_effectiveFrom'] = rows.reduce<string | null>(
    (max, r) => (max === null || r.effective_from > max ? r.effective_from : max),
    null,
  );
  return snapshot;
}

export async function listRuleHistory(ruleKey: string) {
  return query(
    `SELECT rc.rule_key, rc.rule_value, rc.effective_from, rc.note, rc.created_at, u.email AS created_by
       FROM app.rule_config rc
       LEFT JOIN app.app_user u ON u.id = rc.created_by
      WHERE rc.rule_key = $1
      ORDER BY rc.effective_from DESC`,
    [ruleKey],
  );
}

export async function setRule(
  ruleKey: string,
  value: unknown,
  effectiveFrom: string,
  note: string | null,
  userId: string | null,
): Promise<void> {
  if (!Object.hasOwn(RULE_DEFAULTS, ruleKey)) {
    throw new Error(`unknown rule key: ${ruleKey}`);
  }
  await query(
    `INSERT INTO app.rule_config (rule_key, rule_value, effective_from, note, created_by)
     VALUES ($1, $2::jsonb, $3::date, $4, $5)
     ON CONFLICT (rule_key, effective_from)
       DO UPDATE SET rule_value = EXCLUDED.rule_value, note = EXCLUDED.note, created_by = EXCLUDED.created_by`,
    [ruleKey, JSON.stringify(value), effectiveFrom, note, userId],
  );
}

/** Human label for the WBS threshold in force. Must appear wherever the number does. */
export function wbsLabel(rules: RuleSnapshot): string {
  const mat = Number(rules['wbs.material_threshold_idr']) / 1_000_000;
  const svc = Number(rules['wbs.service_threshold_idr']) / 1_000_000;
  const basis = rules['wbs.basis'] === 'per_item' ? 'per item' : 'per PR total';
  const eff = rules['_effectiveFrom'] ? ` · effective ${rules['_effectiveFrom']}` : '';
  return `≥ IDR ${mat}M material / ≥ IDR ${svc}M service · ${basis}${eff}`;
}
