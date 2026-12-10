/**
 * Admin → Vendor Reminders (11 Dec 2026, decision on the feedback of 03 Dec).
 *
 * Delivery reminders to vendors, N days (7) before the PO delivery date, sent
 * automatically as the purchasing group (buyer desk) that handles the PO.
 * Built switched OFF: while it is off, this panel shows exactly what would be
 * sent, so the procurement team can check the senders and vendor addresses
 * before it goes live.
 */
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { formatNumber } from '../lib/format';

interface Settings { enabled: boolean; daysBefore: number; hour: number; maxPerRun: number; maxDataAgeDays: number }
interface PreviewPo {
  poNo: string; vendorCode: string | null; vendorName: string | null; to: string | null; from: string | null;
  fromName: string | null; purchGroup: string | null; firstDue: string; skip: string | null;
  lines: { poItem: number; deliveryDate: string; shortText: string | null; outstandingQty: number | null; unit: string | null }[];
}
interface Contact { code: string; description: string | null; email: string | null; name: string | null; updatedBy: string | null; openPos: number }
interface Data {
  settings: Settings; notifyEnabled: boolean; asOf: string | null; dataAgeDays: number | null; today: string;
  preview: PreviewPo[]; previewTotal: number; previewSendable: number;
  contacts: Contact[];
  runs: { id: number; runAt: string; trigger: string; candidates: number; sent: number; failed: number; skipped: number; note: string | null }[];
  recent: { poNo: string; poItem: number; deliveryDate: string; to: string | null; from: string | null; status: string; reason: string | null; at: string }[];
}

export function VendorRemindersPanel({ isAdmin }: { isAdmin: boolean }) {
  const [d, setD] = useState<Data | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [days, setDays] = useState('7');
  const [hour, setHour] = useState('7');
  const [edit, setEdit] = useState<Record<string, { email: string; name: string }>>({});
  const [prEmails, setPrEmails] = useState<boolean | null>(null);

  const load = () => api.get<Data>('/api/v1/admin/vendor-reminders')
    .then((r) => { setD(r); setDays(String(r.settings.daysBefore)); setHour(String(r.settings.hour)); })
    .catch((e: Error) => setMsg(e.message));
  useEffect(() => {
    void load();
    api.get<{ rules: Record<string, unknown> }>('/api/v1/admin/rules')
      .then((r) => setPrEmails(r.rules['notify.pr_followup_emails'] !== false))
      .catch(() => setPrEmails(null));
  }, []);

  const put = async (body: Record<string, unknown>, done: string) => {
    setBusy(true); setMsg(null);
    try {
      await api.put('/api/v1/admin/vendor-reminders/settings', body);
      setMsg(done);
      await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'save failed');
    } finally { setBusy(false); }
  };

  const saveContact = async (code: string) => {
    const e = edit[code];
    if (!e) return;
    setBusy(true); setMsg(null);
    try {
      await api.put(`/api/v1/admin/purch-group-contacts/${encodeURIComponent(code)}`, { email: e.email, name: e.name });
      setEdit((cur) => { const n = { ...cur }; delete n[code]; return n; });
      setMsg(`Sender for ${code} saved.`);
      await load();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'save failed');
    } finally { setBusy(false); }
  };

  if (!d) return <div className="panel">{msg ? <p className="err">{msg}</p> : <div className="spinner" />}</div>;
  const st = d.settings;
  return (
    <div className="panel">
      <h2>📨 Vendor delivery reminders</h2>
      <p className="note">
        Every day after {st.hour}:00 (Jakarta), each open PO line (PO-No GR or Partially Delivered, not STO) due
        within <strong>{st.daysBefore} days</strong> is reminded <strong>once</strong> per delivery date: one email
        per PO to the vendor&apos;s PO email in Coupa, sent as the purchasing group that handles the PO (that desk is
        copied and receives the replies). Nothing goes out when the published data is more than {st.maxDataAgeDays}{' '}
        days old, so a vendor is not chased for goods already received.
      </p>
      <div className={`vr-state ${st.enabled ? 'on' : 'off'}`}>
        <strong>{st.enabled ? 'ON - sending automatically' : 'OFF - nothing is sent'}</strong>
        {!d.notifyEnabled && st.enabled && <span> · but email is switched off on this server (NOTIFY_ENABLED)</span>}
        <span className="spacer" />
        {isAdmin && (
          <button className="dt-btn" disabled={busy}
            onClick={() => void put({ enabled: !st.enabled }, st.enabled ? 'Vendor reminders switched off.' : 'Vendor reminders switched on.')}>
            {st.enabled ? 'Switch off' : 'Switch on'}
          </button>
        )}
      </div>
      {isAdmin && (
        <div className="vr-row">
          <label className="cu-field">Days before due
            <input className="gf-search-in" type="number" min={1} max={60} value={days} onChange={(e) => setDays(e.target.value)} />
          </label>
          <label className="cu-field">Send after (hour, Jakarta)
            <input className="gf-search-in" type="number" min={0} max={23} value={hour} onChange={(e) => setHour(e.target.value)} />
          </label>
          <button className="dt-btn" disabled={busy}
            onClick={() => void put({ daysBefore: Number(days), hour: Number(hour) }, 'Saved.')}>Save</button>
          {prEmails !== null && (
            <label className="dt-check" style={{ marginLeft: '1rem' }}
              title="Email the PR creator when the procurement team sets Need Info or On hold">
              <input type="checkbox" checked={prEmails} disabled={busy}
                onChange={(e) => { setPrEmails(e.target.checked); void put({ prFollowupEmails: e.target.checked }, 'Saved.'); }} />
              Email the PR creator on Need Info / On hold
            </label>
          )}
        </div>
      )}
      {msg && <p className="note">{msg}</p>}

      <h3 className="vr-h">Senders: purchasing group emails</h3>
      <p className="note">
        The address each buyer desk sends from (the groups with open PO lines are listed). With none set, the PO creator&apos;s email from the SAP Users file is
        used; with neither, that PO is skipped. The mail server must accept these as senders.
      </p>
      <table className="vr-table">
        <thead><tr><th>Group</th><th>Description</th><th>Open POs</th><th>Email</th><th>Name shown</th><th /></tr></thead>
        <tbody>
          {d.contacts.map((c) => {
            const e = edit[c.code];
            return (
              <tr key={c.code}>
                <td>{c.code}</td>
                <td>{c.description}</td>
                <td className="num">{formatNumber(c.openPos)}</td>
                <td>{e ? <input className="gf-search-in" value={e.email} onChange={(x) => setEdit({ ...edit, [c.code]: { ...e, email: x.target.value } })} /> : (c.email ?? <span className="muted">-</span>)}</td>
                <td>{e ? <input className="gf-search-in" value={e.name} onChange={(x) => setEdit({ ...edit, [c.code]: { ...e, name: x.target.value } })} /> : c.name}</td>
                <td>
                  {e ? (
                    <>
                      <button className="dt-btn" disabled={busy} onClick={() => void saveContact(c.code)}>Save</button>{' '}
                      <button className="dt-btn" onClick={() => setEdit((cur) => { const n = { ...cur }; delete n[c.code]; return n; })}>Cancel</button>
                    </>
                  ) : (
                    <button className="dt-btn" onClick={() => setEdit({ ...edit, [c.code]: { email: c.email ?? '', name: c.name ?? c.description ?? '' } })}>Edit</button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <h3 className="vr-h">
        {st.enabled ? 'Due next' : 'What would be sent'} - {formatNumber(d.previewTotal)} POs, {formatNumber(d.previewSendable)} sendable
      </h3>
      <p className="note">
        Data as of {d.asOf ?? '-'} ({d.dataAgeDays ?? '?'} days old) · today {d.today} · window {d.today} + {st.daysBefore} days.
      </p>
      <table className="vr-table">
        <thead><tr><th>PO</th><th>Vendor</th><th>To</th><th>From</th><th>Due</th><th>Lines</th><th>Status</th></tr></thead>
        <tbody>
          {d.preview.map((p) => (
            <tr key={p.poNo} className={p.skip ? 'vr-skip' : ''}>
              <td>{p.poNo}</td>
              <td>{p.vendorName ?? p.vendorCode}</td>
              <td>{p.to ?? <span className="muted">-</span>}</td>
              <td>{p.from ? `${p.fromName ?? ''} <${p.from}>` : <span className="muted">-</span>}</td>
              <td>{p.firstDue}</td>
              <td title={p.lines.map((l) => `${l.poItem}: ${l.shortText ?? ''} (${l.outstandingQty ?? '?'} ${l.unit ?? ''}) due ${l.deliveryDate}`).join('\n')}>
                {p.lines.length}
              </td>
              <td>{p.skip ? <span className="muted">skip: {p.skip}</span> : 'would send'}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3 className="vr-h">Runs</h3>
      {d.runs.length === 0 ? <p className="muted">No run yet.</p> : (
        <table className="vr-table">
          <thead><tr><th>When</th><th>Trigger</th><th>POs</th><th>Sent</th><th>Failed</th><th>Skipped</th><th>Note</th></tr></thead>
          <tbody>
            {d.runs.map((r) => (
              <tr key={r.id}>
                <td>{new Date(r.runAt).toLocaleString()}</td><td>{r.trigger}</td><td>{r.candidates}</td>
                <td>{r.sent}</td><td>{r.failed}</td><td>{r.skipped}</td><td>{r.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
