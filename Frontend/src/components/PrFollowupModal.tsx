/**
 * PR follow-up panel (11 Dec 2026, decisions on the feedback of 09 Dec 2026).
 *
 * The procurement team (Open Items: edit) sets Need Info / On hold / Proceed
 * and marks blanket PRs; the requester (Open Items: view, e.g. BUH, Store)
 * answers. Every change and comment is kept as the PR's history. A status that
 * is not Proceed emails the PR creator (from the SAP Users file).
 */
import { useEffect, useState } from 'react';
import { api } from '../lib/api';

type Status = 'need_info' | 'on_hold' | 'proceed';

interface Followup {
  prNo: string;
  status: Status | null; statusBy: string | null; statusAt: string | null;
  blanket: boolean; blanketBy: string | null; blanketAt: string | null;
  lines: { prItem: number | null; descr: string | null; status: string | null; plant: string | null; poNo: string | null }[];
  requesters: { userId: string; name: string | null; email: string | null }[];
  notes: { id: number; kind: string; status: string | null; body: string | null; authorEmail: string | null; authorSide: string | null; createdAt: string }[];
  canEdit: boolean; canComment: boolean;
  labels: Record<string, string>;
  emailed?: { to: string[]; status: string; reason?: string } | null;
}

export const FOLLOWUP_STATUS_LABEL: Record<Status, string> = {
  need_info: 'Need Info', on_hold: 'On hold', proceed: 'Proceed',
};
const STATUS_CLASS: Record<Status, string> = { need_info: 'fu-need', on_hold: 'fu-hold', proceed: 'fu-ok' };

const when = (s: string | null) => (s ? new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');

export function PrFollowupModal({ prNo, onClose, onChanged }: { prNo: string; onClose: () => void; onChanged?: () => void }) {
  const [d, setD] = useState<Followup | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.get<Followup>(`/api/v1/pr/${encodeURIComponent(prNo)}/followup`)
      .then((r) => { if (live) setD(r); })
      .catch((e: unknown) => { if (live) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [prNo]);

  const send = async (change: { status?: Status | null; blanket?: boolean; comment?: string }) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await api.post<Followup>(`/api/v1/pr/${encodeURIComponent(prNo)}/followup`, change);
      setD(r);
      setComment('');
      const em = r.emailed;
      if (em) {
        setMsg(em.status === 'sent' ? `Emailed ${em.to.join(', ')}.`
          : `Saved. Email ${em.status}${em.reason ? ` (${em.reason})` : ''}.`);
      } else setMsg('Saved.');
      onChanged?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const noEmail = d ? d.requesters.filter((r) => !r.email) : [];

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal fu-modal" role="dialog" aria-modal="true" aria-label={`PR ${prNo} follow-up`} onClick={(e) => e.stopPropagation()}>
        <header>
          <h3>PR {prNo} · follow-up</h3>
          {d?.status && <span className={`fu-pill ${STATUS_CLASS[d.status]}`}>{FOLLOWUP_STATUS_LABEL[d.status]}</span>}
          {d?.blanket && <span className="fu-pill fu-blanket">Blanket</span>}
          <span className="spacer" />
          <button className="btn secondary" style={{ width: 'auto' }} onClick={onClose}>Close</button>
        </header>
        <div className="body">
          {err && <p className="err">{err}</p>}
          {!d && !err && <p className="muted">Loading…</p>}
          {d && (
            <>
              <p className="note">
                Requested by{' '}
                {d.requesters.length === 0 ? 'an unknown user' : d.requesters.map((r) => (
                  <span key={r.userId}>
                    <strong>{r.name ?? r.userId}</strong> ({r.userId}{r.email ? `, ${r.email}` : ', no email on file'}){' '}
                  </span>
                ))}
                · {d.lines.length} line{d.lines.length === 1 ? '' : 's'}
              </p>

              {d.canEdit && (
                <div className="fu-actions">
                  <span className="muted">Status</span>
                  {(['need_info', 'on_hold', 'proceed'] as Status[]).map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={`fu-btn ${STATUS_CLASS[s]}${d.status === s ? ' on' : ''}`}
                      aria-pressed={d.status === s}
                      disabled={busy || d.status === s}
                      title={s === 'proceed' ? 'Nothing more is needed from the requester'
                        : 'Emails the PR creator, with the note below'}
                      onClick={() => void send({ status: s, comment })}
                    >
                      {FOLLOWUP_STATUS_LABEL[s]}
                    </button>
                  ))}
                  {d.status && (
                    <button type="button" className="dt-btn" disabled={busy} onClick={() => void send({ status: null, comment })}>
                      Clear status
                    </button>
                  )}
                  <span className="spacer" />
                  <label className="dt-check" title="Blanket and non-blanket PRs share one SAP document type, so the procurement team marks them">
                    <input type="checkbox" checked={d.blanket} disabled={busy} onChange={(e) => void send({ blanket: e.target.checked })} />
                    Blanket PR
                  </label>
                </div>
              )}
              {d.canEdit && noEmail.length > 0 && (
                <p className="note">
                  No email on file for {noEmail.map((r) => r.userId).join(', ')}: a Need Info / On hold is recorded
                  here, but no email can go until the SAP Users file carries the address.
                </p>
              )}

              {d.canComment && (
                <div className="fu-comment">
                  <textarea
                    rows={3}
                    value={comment}
                    maxLength={4000}
                    placeholder={d.canEdit ? 'Note to the requester (sent with Need Info / On hold), or a comment'
                      : 'Your answer to the procurement team'}
                    onChange={(e) => setComment(e.target.value)}
                  />
                  <button type="button" className="btn" style={{ width: 'auto' }} disabled={busy || comment.trim() === ''}
                    onClick={() => void send({ comment })}>
                    Add comment
                  </button>
                </div>
              )}
              {msg && <p className="note">{msg}</p>}

              <h4 className="fu-h">History</h4>
              {d.notes.length === 0 ? <p className="muted">Nothing yet.</p> : (
                <ul className="fu-history">
                  {d.notes.map((n) => (
                    <li key={n.id} className={`fu-note fu-${n.authorSide ?? 'system'}`}>
                      <div className="fu-meta">
                        <span>{when(n.createdAt)}</span>
                        <span>{n.authorEmail ?? 'PCT'}</span>
                        <span className="muted">{n.authorSide === 'requester' ? 'requester' : n.authorSide === 'procurement' ? 'procurement' : 'system'}</span>
                      </div>
                      {n.kind === 'status' && (
                        <div>Status → <strong>{n.status ? FOLLOWUP_STATUS_LABEL[n.status as Status] ?? n.status : 'cleared'}</strong></div>
                      )}
                      {n.body && <div className="fu-body">{n.body}</div>}
                    </li>
                  ))}
                </ul>
              )}

              <h4 className="fu-h">Lines</h4>
              <table className="fu-lines">
                <thead><tr><th>Item</th><th>Description</th><th>Status</th><th>Plant</th><th>PO</th></tr></thead>
                <tbody>
                  {d.lines.map((l, i) => (
                    <tr key={`${l.prItem}-${l.poNo}-${i}`}>
                      <td>{l.prItem}</td><td>{l.descr}</td><td>{l.status}</td><td>{l.plant}</td><td>{l.poNo}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
