/**
 * PR follow-up (11 Dec 2026, decisions on the feedback of 09 Dec 2026).
 *
 * The procurement team marks a requisition "Need Info", "On hold" or "Proceed"
 * when its information or specification has to be completed, and marks blanket
 * PRs (blanket and non-blanket share one SAP document type). The requester can
 * answer, so every PR keeps a history. A status that is not Proceed emails the
 * PR's creator - the SAP user in created_by, whose address comes from the SAP
 * Users file.
 *
 * Flagging only: a status changes no figure. The outstanding PRs are broken
 * down by it on Open Items.
 *
 * Who may do what follows the page-permission matrix: Open Items at `edit` is
 * the procurement team (status, blanket, comment); at `view` a requester (BUH,
 * Store) may comment.
 */
import { pool, query, queryOne } from '../../db/client.js';
import { loadEnv } from '../../config/env.js';
import { loadRuleSnapshot } from '../admin/rules.js';
import { isEmail, notify } from '../notify/mailer.js';
import { DETAIL_SCOPE_COLUMNS, mintScopedQuery, scopeSql, type ScopeEntry } from '../authz/scope.js';
import { clearResultCache } from '../analytics/cache.js';

export type FollowupStatus = 'need_info' | 'on_hold' | 'proceed';
export const FOLLOWUP_STATUSES: FollowupStatus[] = ['need_info', 'on_hold', 'proceed'];
export const FOLLOWUP_LABEL: Record<FollowupStatus | 'none', string> = {
  need_info: 'Need Info',
  on_hold: 'On hold',
  proceed: 'Proceed',
  none: 'No status',
};

export function parseFollowupStatus(v: unknown): FollowupStatus | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const s = String(v);
  return (FOLLOWUP_STATUSES as string[]).includes(s) ? (s as FollowupStatus) : undefined;
}

export interface FollowupView {
  prNo: string;
  status: FollowupStatus | null;
  statusBy: string | null;
  statusAt: string | null;
  blanket: boolean;
  blanketBy: string | null;
  blanketAt: string | null;
  /** The PR's lines in the current dataset, within the reader's scope. */
  lines: { prItem: number | null; descr: string | null; status: string | null; plant: string | null; poNo: string | null }[];
  /** The SAP users who created the PR, and whether an email is on file. */
  requesters: { userId: string; name: string | null; email: string | null }[];
  notes: {
    id: number; kind: string; status: string | null; body: string | null;
    authorEmail: string | null; authorSide: string | null; createdAt: string;
  }[];
}

/** The PR's lines the reader can see. Empty = not in the data or out of scope. */
async function prLines(versionId: number, scope: readonly ScopeEntry[], prNo: string) {
  const params: unknown[] = [versionId];
  const s = scopeSql(mintScopedQuery('followup', scope), 'd', params, DETAIL_SCOPE_COLUMNS);
  params.push(prNo);
  return query<{ pr_item: number | null; descr: string | null; status: string | null; plant: string | null; po_no: string | null }>(
    `SELECT d.pr_item, d.descr, d.status, d.plant, d.po_no
       FROM core.v_detail d
      WHERE d.dataset_version_id = $1 AND ${s} AND d.pr_no = $${params.length}
      ORDER BY d.pr_item, d.po_no LIMIT 200`,
    params,
  );
}

export async function getFollowup(
  versionId: number, scope: readonly ScopeEntry[], prNo: string,
): Promise<FollowupView | null> {
  const lines = await prLines(versionId, scope, prNo);
  if (lines.length === 0) return null;
  const f = await queryOne<{
    status: FollowupStatus | null; status_by: string | null; status_at: string | null;
    blanket: boolean; blanket_by: string | null; blanket_at: string | null;
  }>(`SELECT status, status_by, status_at, blanket, blanket_by, blanket_at FROM app.pr_followup WHERE pr_no = $1`, [prNo]);
  const requesters = await query<{ user_id: string; name: string | null; email: string | null }>(
    `SELECT DISTINCT pri.created_by AS user_id,
            (SELECT max(u.display_name) FROM core.dim_sap_user u WHERE u.user_id = pri.created_by) AS name,
            (SELECT max(u.email) FROM core.dim_sap_user u WHERE u.user_id = pri.created_by) AS email
       FROM core.fact_pr_item pri
      WHERE pri.dataset_version_id = $1 AND pri.pr_no = $2 AND COALESCE(pri.created_by, '') <> ''`,
    [versionId, prNo],
  );
  const notes = await query<FollowupView['notes'][number]>(
    `SELECT id, kind, status, body, author_email AS "authorEmail", author_side AS "authorSide", created_at AS "createdAt"
       FROM app.pr_followup_note WHERE pr_no = $1 ORDER BY created_at DESC, id DESC LIMIT 200`,
    [prNo],
  );
  return {
    prNo,
    status: f?.status ?? null,
    statusBy: f?.status_by ?? null,
    statusAt: f?.status_at ?? null,
    blanket: f?.blanket ?? false,
    blanketBy: f?.blanket_by ?? null,
    blanketAt: f?.blanket_at ?? null,
    lines: lines.map((l) => ({ prItem: l.pr_item, descr: l.descr, status: l.status, plant: l.plant, poNo: l.po_no })),
    requesters: requesters.map((r) => ({ userId: r.user_id, name: r.name, email: r.email })),
    notes,
  };
}

export interface FollowupChange {
  /** undefined = unchanged; null = cleared. */
  status?: FollowupStatus | null;
  blanket?: boolean;
  comment?: string;
}

/**
 * Apply a change. The caller has checked who may make which part of it.
 * Returns what was emailed, so the panel can say so.
 */
export async function setFollowup(
  versionId: number, prNo: string, change: FollowupChange,
  actor: { email: string; side: 'procurement' | 'requester' },
): Promise<{ emailed: { to: string[]; status: string; reason?: string } | null }> {
  const client = await pool.connect();
  let statusChangedTo: FollowupStatus | null | undefined;
  try {
    await client.query('BEGIN');
    const cur = (await client.query<{ status: FollowupStatus | null; blanket: boolean }>(
      `SELECT status, blanket FROM app.pr_followup WHERE pr_no = $1 FOR UPDATE`, [prNo],
    )).rows[0];
    if (change.status !== undefined && change.status !== (cur?.status ?? null)) {
      await client.query(
        `INSERT INTO app.pr_followup (pr_no, status, status_by, status_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (pr_no) DO UPDATE SET status = EXCLUDED.status, status_by = EXCLUDED.status_by, status_at = now()`,
        [prNo, change.status, actor.email],
      );
      await client.query(
        `INSERT INTO app.pr_followup_note (pr_no, kind, status, body, author_email, author_side)
         VALUES ($1, 'status', $2, $3, $4, $5)`,
        [prNo, change.status, change.comment?.trim() || null, actor.email, actor.side],
      );
      statusChangedTo = change.status;
    } else if (change.comment && change.comment.trim() !== '') {
      await client.query(
        `INSERT INTO app.pr_followup_note (pr_no, kind, body, author_email, author_side) VALUES ($1, 'comment', $2, $3, $4)`,
        [prNo, change.comment.trim().slice(0, 4000), actor.email, actor.side],
      );
    }
    if (change.blanket !== undefined && change.blanket !== (cur?.blanket ?? false)) {
      await client.query(
        `INSERT INTO app.pr_followup (pr_no, blanket, blanket_by, blanket_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (pr_no) DO UPDATE SET blanket = EXCLUDED.blanket, blanket_by = EXCLUDED.blanket_by, blanket_at = now()`,
        [prNo, change.blanket, actor.email],
      );
      await client.query(
        `INSERT INTO app.pr_followup_note (pr_no, kind, body, author_email, author_side) VALUES ($1, 'blanket', $2, $3, $4)`,
        [prNo, change.blanket ? 'Marked as a blanket PR' : 'Blanket mark removed', actor.email, actor.side],
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  // Breakdowns and Detail columns read these live; cached pages must not hold the old answer.
  clearResultCache();

  // A status that is not Proceed asks the requester for something: tell them.
  if (statusChangedTo === 'need_info' || statusChangedTo === 'on_hold') {
    const emailed = await emailRequesters(versionId, prNo, statusChangedTo, change.comment ?? '', actor.email);
    return { emailed };
  }
  return { emailed: null };
}

async function emailRequesters(
  versionId: number, prNo: string, status: FollowupStatus, comment: string, by: string,
): Promise<{ to: string[]; status: string; reason?: string }> {
  const rules = await loadRuleSnapshot();
  const on = rules['notify.pr_followup_emails'];
  if (on === false || on === 'false') {
    await note(prNo, 'Email not sent: PR follow-up emails are switched off (Admin → Vendor Reminders).');
    return { to: [], status: 'suppressed', reason: 'switched off' };
  }
  const rows = await query<{ email: string | null; user_id: string }>(
    `SELECT DISTINCT pri.created_by AS user_id,
            (SELECT max(u.email) FROM core.dim_sap_user u WHERE u.user_id = pri.created_by) AS email
       FROM core.fact_pr_item pri
      WHERE pri.dataset_version_id = $1 AND pri.pr_no = $2 AND COALESCE(pri.created_by, '') <> ''`,
    [versionId, prNo],
  );
  const to = [...new Set(rows.map((r) => (r.email ?? '').trim()).filter((e) => e !== '' && isEmail(e)))];
  if (to.length === 0) {
    const who = rows.map((r) => r.user_id).join(', ') || 'unknown';
    await note(prNo, `Email not sent: no email on file for the PR creator (${who}). Add it to the SAP Users file.`);
    return { to: [], status: 'skipped', reason: 'no email on file' };
  }
  const base = loadEnv().APP_BASE_URL.replace(/\/+$/, '');
  const label = FOLLOWUP_LABEL[status];
  const subject = `[PCT] PR ${prNo}: ${label}`;
  const body = [
    `Your purchase requisition ${prNo} has been marked "${label}" by the procurement team (${by}).`,
    '',
    comment.trim() !== '' ? `Their note:\n${comment.trim()}\n` : '',
    status === 'need_info'
      ? 'The procurement team needs more information or a clearer specification before they can proceed.'
      : 'The procurement team has put this requisition on hold.',
    `Please reply in PCT, where the history of this PR is kept: ${base}/open-items?pr=${encodeURIComponent(prNo)}`,
    '',
    '--',
    `Requisisi ${prNo} ditandai "${label}" oleh tim procurement. Mohon lengkapi informasi/spesifikasi dan balas di PCT: ${base}/open-items?pr=${encodeURIComponent(prNo)}`,
  ].filter((x) => x !== '').join('\n');
  const r = await notify('pr.followup', subject, body, { to, ignoreToggles: true, rateExempt: true, replyTo: isEmail(by) ? by : undefined });
  await note(prNo, r.status === 'sent'
    ? `Emailed ${to.join(', ')}.`
    : `Email ${r.status} (${r.reason ?? 'unknown'}) to ${to.join(', ')}.`);
  return { to, status: r.status, ...(r.reason ? { reason: r.reason } : {}) };
}

async function note(prNo: string, body: string): Promise<void> {
  await query(
    `INSERT INTO app.pr_followup_note (pr_no, kind, body, author_side) VALUES ($1, 'email', $2, 'system')`,
    [prNo, body],
  ).catch(() => undefined);
}
