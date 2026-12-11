/**
 * Vendor delivery reminders (11 Dec 2026, decision on the feedback of 03 Dec).
 *
 * Every day, each open PO line due within N days (7 by default) is reminded
 * ONCE per delivery date: one email per PO to the vendor's PO address in Coupa,
 * sent as the purchasing group (buyer desk) that handles the PO, with the desk
 * copied and as the reply-to. Automatic, and SWITCHED OFF until the procurement
 * team is ready (`notify.vendor_reminder_enabled`); while it is off, Admin ->
 * Notifications shows exactly what it would send.
 *
 * Guards, because this writes to people outside the company:
 *  - stale data: the dataset must be recent (2 days by default), or a vendor
 *    could be chased for goods already received after the export;
 *  - one send per line per delivery date, enforced by a unique index;
 *  - a cap per run;
 *  - no sender for the desk or no vendor address: skipped and said why.
 */
import { query, queryOne } from '../../db/client.js';
import { loadRuleSnapshot } from '../admin/rules.js';
import { loadEnv } from '../../config/env.js';
import { trackJob } from '../ops/watchdog.js';
import { isEmail, notify } from './mailer.js';

const env = loadEnv();

export interface ReminderSettings {
  enabled: boolean;
  daysBefore: number;
  hour: number;
  maxPerRun: number;
  maxDataAgeDays: number;
}

export async function reminderSettings(): Promise<ReminderSettings> {
  const r = await loadRuleSnapshot();
  const num = (k: string, d: number, lo: number, hi: number) => {
    const n = Number(r[k]);
    return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), lo), hi) : d;
  };
  return {
    enabled: r['notify.vendor_reminder_enabled'] === true || r['notify.vendor_reminder_enabled'] === 'true',
    daysBefore: num('notify.vendor_reminder_days', 7, 1, 60),
    hour: num('notify.vendor_reminder_hour', 7, 0, 23),
    maxPerRun: num('notify.vendor_reminder_max_per_run', 300, 1, 2000),
    maxDataAgeDays: num('notify.vendor_reminder_max_data_age_days', 2, 0, 30),
  };
}

export type ReminderLine = {
  poNo: string; poItem: number; deliveryDate: string; vendorCode: string | null; vendorName: string | null;
  plant: string | null; shortText: string | null; outstandingQty: number | null; unit: string | null;
  purchGroup: string | null; vendorEmail: string | null; teamEmail: string | null; teamName: string | null;
};

/** A PO's reminder: its lines, who it goes to, who sends it, or why it would not go. */
export interface ReminderPo {
  poNo: string; vendorCode: string | null; vendorName: string | null;
  to: string | null; from: string | null; fromName: string | null; purchGroup: string | null;
  firstDue: string; lines: ReminderLine[];
  skip: string | null;
}

/** The published dataset's as-of date, and how many days old it is (Jakarta). */
async function dataAge(): Promise<{ versionId: number | null; asOf: string | null; ageDays: number | null; today: string }> {
  const r = await queryOne<{ id: number; as_of: string; age: number; today: string }>(
    `SELECT v.id, v.as_of_date::text AS as_of,
            ((now() AT TIME ZONE 'Asia/Jakarta')::date - v.as_of_date)::int AS age,
            ((now() AT TIME ZONE 'Asia/Jakarta')::date)::text AS today
       FROM core.dataset_pointer p JOIN core.dataset_version v ON v.id = p.current_version_id WHERE p.id = 1`,
  );
  const today = r?.today ?? (await queryOne<{ d: string }>(`SELECT ((now() AT TIME ZONE 'Asia/Jakarta')::date)::text AS d`))?.d ?? '';
  return { versionId: r?.id ?? null, asOf: r?.as_of ?? null, ageDays: r?.age ?? null, today };
}

/** The open PO lines due within the window that have not been reminded for that date. */
export async function reminderCandidates(daysBefore: number): Promise<{ pos: ReminderPo[]; asOf: string | null; ageDays: number | null; today: string }> {
  const age = await dataAge();
  if (age.versionId === null) return { pos: [], asOf: null, ageDays: null, today: age.today };
  const rows = await query<ReminderLine>(
    `SELECT pol.po_no AS "poNo", pol.po_item AS "poItem", pol.delivery_date::text AS "deliveryDate",
            pol.vendor_code AS "vendorCode", pol.vendor_name AS "vendorName", pol.plant,
            pol.short_text AS "shortText", pol.still_deliver_qty::float AS "outstandingQty", pol.order_unit AS unit,
            pol.purch_group AS "purchGroup", sup.po_email AS "vendorEmail",
            COALESCE(pgc.email, (SELECT max(u.email) FROM core.dim_sap_user u WHERE u.user_id = pol.created_by)) AS "teamEmail",
            COALESCE(pgc.name, (SELECT max(_dg.description) FROM core.dim_purch_group _dg WHERE _dg.code = pol.purch_group)) AS "teamName"
       FROM core.fact_po_line pol
       LEFT JOIN LATERAL (
         SELECT c.po_email FROM ops.coupa_supplier c
          WHERE c.number = pol.vendor_code ORDER BY c.updated_at DESC NULLS LAST LIMIT 1
       ) sup ON true
       LEFT JOIN app.purch_group_contact pgc ON pgc.code = pol.purch_group
      WHERE pol.dataset_version_id = $1
        AND pol.status IN ('PO-No GR', 'Partially Delivered')
        AND NOT pol.is_sto AND NOT pol.is_deleted
        AND pol.delivery_date BETWEEN $2::date AND $2::date + $3::int
        AND NOT EXISTS (SELECT 1 FROM ops.vendor_reminder r
                         WHERE r.status = 'sent' AND r.po_no = pol.po_no AND r.po_item = pol.po_item
                           AND r.delivery_date = pol.delivery_date)
      ORDER BY pol.delivery_date, pol.po_no, pol.po_item`,
    [age.versionId, age.today, daysBefore],
  );
  const byPo = new Map<string, ReminderPo>();
  for (const l of rows) {
    let po = byPo.get(l.poNo);
    if (!po) {
      const to = l.vendorEmail && isEmail(l.vendorEmail) ? l.vendorEmail.trim() : null;
      const from = l.teamEmail && isEmail(l.teamEmail) ? l.teamEmail.trim() : null;
      po = {
        poNo: l.poNo, vendorCode: l.vendorCode, vendorName: l.vendorName, to, from,
        fromName: l.teamName, purchGroup: l.purchGroup, firstDue: l.deliveryDate, lines: [],
        skip: to === null ? 'no PO email for this vendor in Coupa'
          : from === null ? `no sender email for purchasing group ${l.purchGroup ?? '(none)'} (Admin → Vendor Reminders)`
            : null,
      };
      byPo.set(l.poNo, po);
    }
    po.lines.push(l);
  }
  return { pos: [...byPo.values()], asOf: age.asOf, ageDays: age.ageDays, today: age.today };
}

function reminderMail(po: ReminderPo): { subject: string; body: string } {
  const lines = po.lines.map((l) =>
    `  - Item ${l.poItem}: ${l.shortText ?? ''} — outstanding ${l.outstandingQty ?? '?'} ${l.unit ?? ''}, due ${l.deliveryDate}${l.plant ? `, plant ${l.plant}` : ''}`);
  const team = po.fromName ?? 'Procurement';
  return {
    subject: `Delivery reminder: PO ${po.poNo} due ${po.firstDue}`,
    body: [
      `Dear ${po.vendorName ?? 'Supplier'},`,
      '',
      `This is a reminder that the following items on our purchase order ${po.poNo} are due for delivery:`,
      ...lines,
      '',
      'Please confirm that you will deliver on time, or let us know as soon as possible if the delivery will be late, by replying to this email.',
      '',
      '— Bahasa Indonesia —',
      `Dengan hormat, kami mengingatkan bahwa item berikut pada PO ${po.poNo} jatuh tempo pengiriman sesuai tanggal di atas.`,
      'Mohon konfirmasi pengiriman tepat waktu, atau beri tahu kami secepatnya bila akan terlambat, dengan membalas email ini.',
      '',
      'Regards / Hormat kami,',
      team,
    ].join('\n'),
  };
}

let running = false;

export interface ReminderRunResult {
  outcome: 'ran' | 'disabled' | 'stale_data' | 'busy';
  candidates: number; sent: number; failed: number; skipped: number; note?: string;
}

/** One run. Sends only when switched on; otherwise records nothing and says why. */
export async function runVendorReminders(trigger: 'scheduled' | 'manual'): Promise<ReminderRunResult> {
  const st = await reminderSettings();
  const empty = { candidates: 0, sent: 0, failed: 0, skipped: 0 };
  if (!st.enabled) return { outcome: 'disabled', ...empty, note: 'Vendor reminders are switched off.' };
  if (running) return { outcome: 'busy', ...empty };
  running = true;
  try {
    const c = await reminderCandidates(st.daysBefore);
    if (c.ageDays === null || c.ageDays > st.maxDataAgeDays) {
      const note = `The published data is as of ${c.asOf ?? 'nothing'} (${c.ageDays ?? '?'} days old, limit ${st.maxDataAgeDays}): not sent, so a vendor is not chased for goods received since.`;
      // Recorded as 'scheduled_stale', not 'scheduled': the day is not used up,
      // so a fresh load later the same day still gets its reminders out.
      await query(
        `INSERT INTO ops.vendor_reminder_run (trigger, enabled, candidates, note) VALUES ($1, true, $2, $3)`,
        [trigger === 'scheduled' ? 'scheduled_stale' : trigger, c.pos.length, note],
      );
      return { outcome: 'stale_data', ...empty, candidates: c.pos.length, note };
    }
    const run = await queryOne<{ id: number }>(
      `INSERT INTO ops.vendor_reminder_run (trigger, enabled, candidates) VALUES ($1, true, $2) RETURNING id`,
      [trigger, c.pos.length],
    );
    const runId = run?.id ?? null;
    let sent = 0; let failed = 0; let skipped = 0;
    const record = async (po: ReminderPo, status: 'sent' | 'failed' | 'skipped', reason: string | null) => {
      for (const l of po.lines) {
        await query(
          `INSERT INTO ops.vendor_reminder (run_id, po_no, po_item, delivery_date, vendor_code, to_email, from_email, status, reason)
           VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
          [runId, po.poNo, l.poItem, l.deliveryDate, po.vendorCode, po.to, po.from, status, reason],
        );
      }
    };
    for (const po of c.pos) {
      if (sent >= st.maxPerRun) { skipped += 1; continue; }
      if (po.skip) { skipped += 1; await record(po, 'skipped', po.skip); continue; }
      const m = reminderMail(po);
      const r = await notify('vendor.reminder', m.subject, m.body, {
        to: [po.to!],
        from: po.fromName ? `"${po.fromName.replace(/"/g, '')}" <${po.from}>` : po.from!,
        replyTo: po.from!, cc: [po.from!], ignoreToggles: true, rateExempt: true,
      });
      if (r.status === 'sent') { sent += 1; await record(po, 'sent', null); }
      else if (r.status === 'failed') { failed += 1; await record(po, 'failed', r.reason ?? null); }
      else { skipped += 1; await record(po, 'skipped', r.reason ?? 'suppressed'); }
    }
    await query(`UPDATE ops.vendor_reminder_run SET sent = $2, failed = $3, skipped = $4 WHERE id = $1`, [runId, sent, failed, skipped]);
    return { outcome: 'ran', candidates: c.pos.length, sent, failed, skipped };
  } finally {
    running = false;
  }
}

let started = false;

/** Hourly check; runs once a day at or after the configured hour (Jakarta), only when switched on. */
export function startVendorReminderPoller(log: (msg: string) => void): void {
  if (started) return;
  started = true;
  const tick = async (): Promise<void> => {
    if (process.uptime() < env.BACKGROUND_START_DELAY_SECONDS) return;
    try {
      const st = await reminderSettings();
      if (!st.enabled) return;
      const due = await queryOne<{ due: boolean }>(
        `SELECT extract(hour FROM now() AT TIME ZONE 'Asia/Jakarta') >= $1
                AND NOT EXISTS (SELECT 1 FROM ops.vendor_reminder_run
                                 WHERE trigger = 'scheduled' AND run_on = (now() AT TIME ZONE 'Asia/Jakarta')::date) AS due`,
        [st.hour],
      );
      if (!due?.due) return;
      const r = await trackJob('vendor reminders', runVendorReminders('scheduled'));
      log(`vendor reminders (${r.outcome}): ${r.candidates} POs, ${r.sent} sent, ${r.failed} failed, ${r.skipped} skipped${r.note ? ` - ${r.note}` : ''}`);
    } catch (e) {
      log(`vendor reminder poller error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  setInterval(() => { void tick(); }, 60 * 60_000).unref();
  setTimeout(() => { void tick(); }, (env.BACKGROUND_START_DELAY_SECONDS + 60) * 1000).unref();
}
