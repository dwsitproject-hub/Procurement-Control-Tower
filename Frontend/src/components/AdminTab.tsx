import { VendorRemindersPanel } from './VendorRemindersPanel';
import { useEffect, useState } from 'react';
import { ApiError, api } from '../lib/api';
import { DASH, formatNumber } from '../lib/format';
import { CoupaPanel } from './CoupaTab';
import { UserAccessTab } from './UserAccessTab';
import { SapUploadTab } from './SapUploadTab';
import { NotifyTab } from './NotifyTab';
import { Lbl } from '../lib/labels';

/**
 * W6 — steward tooling. v1's cfg-modal (exclusions), cv-modal (column mapping)
 * and fx-modal (rate table), as an Admin tab.
 *
 * Exclusions do NOT apply instantly: excluded rows are removed at transform
 * time so every view agrees by construction. The UI says so and offers the
 * recompute button rather than pretending.
 */

/**
 * `excluded`/`inData` exist because an excluded value has NO rows in the facts —
 * it is listed from the saved configuration, and its count comes from staging:
 * what would come back if it were re-included.
 */
interface Opt {
  value: string;
  count: number;
  poLines?: number;
  prItems?: number;
  excluded?: boolean;
  inData?: boolean;
}
interface Exclusions {
  docTypes: string[];
  purchGroups: string[];
  purchOrgs: string[];
  /** Coupa-only (019). Enforced by views, so it needs no recompute. */
  coupaPurchGroups: string[];
  /** Coupa plant-code prefixes (047), e.g. 'TH'. Views too, so live on save. */
  coupaPlants: string[];
  /** Drop lines whose derived status is HOLD PO. Needs a recompute. */
  holdPos: boolean;
  /** Vendor CODE prefixes treated as intercompany. Needs a recompute. */
  intercoVendorPrefixes: string[];
  /** PO numbers containing any of these texts (10 Dec 2026, e.g. POTEMP). Needs a recompute. */
  poNoContains: string[];
}

interface CoupaOpt {
  value: string;
  description: string | null;
  poLines: number;
  sourcingEvents: number;
  receipts: number;
  count: number;
  excluded: boolean;
}

interface CoupaPlantOpt {
  value: string;
  plants: string;
  poLines: number;
  sourcingEvents: number;
  count: number;
  /** The group has a plant in the SAP files - excluding it is unusual. */
  inSap: boolean;
  excluded: boolean;
}

const FEEDS = ['pr', 'prel', 'po', 'por', 'gr', 'fx'] as const;

/**
 * Admin sub-pages. The tab grew to six independent panels, which is too much
 * on one scroll, so each is its own section behind a sub-nav. The choice is
 * remembered per browser like the other UI preferences.
 */
const ADMIN_SECTIONS = [
  { id: 'users', label: 'Users', icon: '👥', adminOnly: true },
  { id: 'permissions', label: 'Page Permission', icon: '🔐', adminOnly: true },
  { id: 'sapupload', label: 'SAP Data Upload', icon: '⬆️', adminOnly: false },
  { id: 'coupa', label: 'Coupa Sync', icon: '🔄', adminOnly: false },
  { id: 'exclusions', label: 'Data Exclusions', icon: '🗂️', adminOnly: false },
  { id: 'mapping', label: 'Column Mapping', icon: '🔧', adminOnly: false },
  { id: 'fx', label: 'FX Rates', icon: '💱', adminOnly: false },
  { id: 'notify', label: 'Notifications', icon: '📧', adminOnly: false },
  { id: 'reminders', label: 'Vendor Reminders', icon: '📨', adminOnly: false },
  { id: 'rules', label: 'Rules', icon: '📐', adminOnly: true },
] as const;
type AdminSection = (typeof ADMIN_SECTIONS)[number]['id'];

/**
 * The section now comes from the URL (`/admin/exclusions`) rather than from
 * local state, so an admin sub-page can be linked to and survives a reload —
 * "open Admin → Data Exclusions" is a link you can send someone.
 *
 * `section` is whatever was in the path, so it is validated here rather than
 * trusted: an unknown or no-longer-permitted value falls back to the first
 * section the user can actually see.
 */
export function AdminTab({ isAdmin, canIngest, section, onSection }: {
  isAdmin: boolean;
  canIngest: boolean;
  section: string | null;
  onSection: (id: AdminSection) => void;
}) {
  const available = ADMIN_SECTIONS.filter((x) => isAdmin || !x.adminOnly);
  const active: AdminSection = available.some((x) => x.id === section)
    ? (section as AdminSection)
    : available[0]!.id;

  // Canonicalise the URL so /admin (or a stale section) becomes the real path.
  useEffect(() => {
    if (section !== active) onSection(active);
  }, [section, active, onSection]);

  return (
    <>
      <div className="admin-subnav" role="tablist" aria-label="Admin sections">
        {available.map((x) => (
          <a
            key={x.id}
            href={`/admin/${x.id}`}
            className="asn-btn"
            role="tab"
            aria-selected={active === x.id}
            aria-current={active === x.id ? 'page' : undefined}
            onClick={(e) => {
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              onSection(x.id);
            }}
          >
            <span aria-hidden="true">{x.icon}</span> {x.label}
          </a>
        ))}
      </div>

      {active === 'users' && <UserAccessTab section="users" />}
      {active === 'permissions' && <UserAccessTab section="matrix" />}
      {active === 'sapupload' && <SapUploadTab canUpload={canIngest} isAdmin={isAdmin} />}
      {active === 'coupa' && <CoupaPanel isAdmin={isAdmin} />}
      {active === 'exclusions' && <ExclusionsPanel isAdmin={isAdmin} />}
      {active === 'mapping' && <MappingsPanel />}
      {active === 'fx' && <FxPanel />}
      {active === 'notify' && <NotifyTab isAdmin={isAdmin} />}
      {active === 'reminders' && <VendorRemindersPanel isAdmin={isAdmin} />}
      {active === 'rules' && <RulesPanel />}
    </>
  );
}

// ────────────────────────────────────────────────────────────── exclusions

/**
 * "12 PO lines · 4,300 PR items" rather than one combined figure: they are
 * separate populations, and the requisition count is often the larger of the
 * two — which is the whole reason the PR feed had to be read here.
 */
function rowSplit(o: Opt): string {
  const parts: string[] = [];
  if ((o.poLines ?? 0) > 0) parts.push(`${formatNumber(o.poLines!)} PO lines`);
  if ((o.prItems ?? 0) > 0) parts.push(`${formatNumber(o.prItems!)} PR items`);
  return parts.length > 0 ? parts.join(' · ') : `${formatNumber(o.count)} rows`;
}

function ExclusionsPanel({ isAdmin }: { isAdmin: boolean }) {
  const [current, setCurrent] = useState<Exclusions | null>(null);
  /**
   * The intercompany prefix box, as TYPED.
   *
   * It cannot be a controlled input over the parsed array. Typing "LN2," splits
   * to ['LN2', ''], the empty is filtered out, the array re-renders as "LN2" —
   * and the comma is deleted on the same keystroke, so a second prefix can
   * never be entered at all. The raw text lives here; the array is parsed FROM
   * it rather than back into it.
   *
   * null means "not being edited", so the box shows the saved value in its
   * canonical form until someone types.
   */
  const [prefixText, setPrefixText] = useState<string | null>(null);
  const [options, setOptions] = useState<{ docTypes: Opt[]; purchGroups: Opt[]; purchOrgs: Opt[] } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [coupaOptions, setCoupaOptions] = useState<CoupaOpt[]>([]);
  const [coupaPlantOptions, setCoupaPlantOptions] = useState<CoupaPlantOpt[]>([]);
  /**
   * No dataset yet (a new installation): there are no values in the data to
   * tick, so the three SAP lists become typed, comma-separated codes - the same
   * raw-text pattern as the prefix box (see prefixText) - and saving does not
   * rebuild, because there is nothing to rebuild; the first load applies them.
   */
  const [hasDataset, setHasDataset] = useState(true);
  const [freeText, setFreeText] = useState<Record<string, string>>({});

  useEffect(() => {
    api.get<{
      current: Exclusions; options: typeof options; coupaOptions: CoupaOpt[];
      coupaPlantOptions?: CoupaPlantOpt[]; hasDataset?: boolean;
    }>(
      '/api/v1/admin/exclusions',
    )
      .then((d) => {
        setCurrent({ ...d.current, coupaPlants: d.current.coupaPlants ?? [], poNoContains: d.current.poNoContains ?? [] });
        setPrefixText(null);
        setFreeText({});
        setOptions(d.options as never);
        setCoupaOptions(d.coupaOptions ?? []);
        setCoupaPlantOptions(d.coupaPlantOptions ?? []);
        setHasDataset(d.hasDataset !== false);
      })
      .catch((e: Error) => setMsg(e instanceof ApiError && e.status === 403 ? 'Steward role required.' : e.message));
  }, []);

  if (msg && !current) return <div className="panel"><h2><Lbl>Data exclusions</Lbl></h2><p className="note">{msg}</p></div>;
  if (!current || !options) return <div className="panel"><h2><Lbl>Data exclusions</Lbl></h2><div className="spinner" /></div>;

  /**
   * The list-valued exclusion keys.
   *
   * Named rather than `keyof Exclusions` because holdPos is a boolean: the
   * generic facet helpers below index the value as an array, and TypeScript
   * caught the mismatch the moment the flag was added.
   */
  type ListKey = 'docTypes' | 'purchGroups' | 'purchOrgs' | 'coupaPurchGroups'
    | 'coupaPlants' | 'intercoVendorPrefixes';

  const toggle = (key: ListKey, v: string) => {
    setCurrent((c) => {
      if (!c) return c;
      const list = c[key];
      const next = list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
      return { ...c, [key]: next };
    });
    setDirty(true);
  };

  /**
   * Save AND recompute, in one action.
   *
   * These were two buttons, which made the destructive half optional: saving
   * alone changed the stored configuration while every page kept serving the
   * previous scope, so the panel and the dashboard disagreed until someone
   * remembered the second button. An exclusion is only real once the facts are
   * rebuilt, so the two steps are now one.
   */
  const saveAndRecompute = async () => {
    setBusy('saving');
    setMsg(null);
    try {
      const out = await api.put<{ recomputeRequired?: boolean }>(
        '/api/v1/admin/exclusions', current,
      );
      setDirty(false);
      // Show the saved, normalised list rather than whatever spacing was typed.
      setPrefixText(null);
      setFreeText({});
      if (!hasDataset) {
        setMsg('Saved. Nothing to rebuild yet — these exclusions apply from the first load '
          + '(SAP Data Upload, or Sync now in SAP Data Sync).');
        setBusy(null);
        return;
      }
      // A Coupa-only change is live already: the views read the rule store
      // directly. Rebuilding every fact for it would cost a minute and change
      // nothing, so the server tells us whether it is actually needed.
      if (out.recomputeRequired === false) {
        setMsg('Saved. Coupa exclusions are live immediately — no rebuild was needed.');
        setBusy(null);
        return;
      }
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'save failed');
      setBusy(null);
      return;
    }

    setBusy('recompute');
    setMsg('Saved. Rebuilding every fact from the data already loaded — this takes a minute or two…');
    try {
      // From the records already loaded (27 Nov 2026), not the pickup folder:
      // after-run filing empties the folder once a load publishes, and no
      // workbook has to be parsed again.
      const out = await api.post<{ outcome: string; datasetVersionId?: number; reason?: string }>(
        '/api/v1/ingest/recompute', {},
      );
      setMsg(
        out.outcome === 'published'
          ? `Applied — dataset version ${out.datasetVersionId} published. Every page now uses the new scope; reload to see it.`
          : out.outcome === 'nothing_to_recompute'
            ? 'Saved. There is no loaded data to rebuild yet — the exclusions apply from the first load.'
          : out.outcome === 'failed'
            ? `Saved, but the rebuild failed (${out.reason ?? 'no reason given'}) — the previous scope is still in force.`
            : `Saved, but the rebuild reported "${out.outcome}" — the previous scope is still in force.`,
      );
    } catch (e) {
      setMsg(
        `Saved, but the rebuild failed (${e instanceof Error ? e.message : 'unknown error'}). `
        + 'The previous scope is still in force; retry to apply.',
      );
    } finally {
      setBusy(null);
    }
  };

  const group = (label: string, key: ListKey, opts: Opt[]) => (!hasDataset ? (
    <details className="dt-facet" open>
      <summary>
        {label}
        {current[key].length > 0 && <span className="dt-badge">{current[key].length}</span>}
      </summary>
      <div className="dt-facet-list" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
        <label className="cu-field" style={{ maxWidth: '32rem' }}>
          SAP codes to exclude
          <input
            className="gf-search-in"
            disabled={!isAdmin}
            placeholder="e.g. TG4, TL4 — separate with a comma"
            value={freeText[key] ?? current[key].join(', ')}
            onChange={(e) => {
              const raw = e.target.value;
              setFreeText((t) => ({ ...t, [key]: raw }));
              setCurrent({
                ...current,
                [key]: raw.split(/[,\s]+/).map((x) => x.trim().toUpperCase()).filter((x) => x !== ''),
              });
              setDirty(true);
            }}
          />
        </label>
      </div>
    </details>
  ) : (
    <details className="dt-facet" open={current[key].length > 0}>
      <summary>
        {label}
        {current[key].length > 0 && <span className="dt-badge">{current[key].length}</span>}
      </summary>
      <div className="dt-facet-list">
        {/* Excluded values first: they are the ones an admin comes here to undo,
            and they are absent from the data so they would otherwise be lost
            among values that are still present. */}
        {[...opts].sort((a, b) => Number(b.excluded ?? false) - Number(a.excluded ?? false))
          .map((o) => (
            <label key={o.value} className={`dt-chip${o.inData === false ? ' dt-chip-off' : ''}`}>
              <input
                type="checkbox"
                disabled={!isAdmin}
                checked={current[key].includes(o.value)}
                onChange={() => toggle(key, o.value)}
              />
              {o.value}{' '}
              {o.inData === false ? (
                <span className="muted">
                  (excluded{o.count > 0 ? ` — ${rowSplit(o)} return if unticked` : ''})
                </span>
              ) : (
                <span className="muted">({rowSplit(o)})</span>
              )}
            </label>
          ))}
      </div>
    </details>
  ));

  /**
   * The Coupa purchasing-group facet.
   *
   * Its own renderer rather than a parameter on group() above, because the
   * counts mean different things: order lines and quote requests, not PO lines
   * and PR items. It also shows the desk's NAME from the purchasing-group
   * master, since these codes are people and "L3A" alone is not reviewable.
   */
  const coupaGroup = () => (
    <details className="dt-facet" open={current.coupaPurchGroups.length > 0}>
      <summary>
        Coupa purchasing groups
        {current.coupaPurchGroups.length > 0 && (
          <span className="dt-badge">{current.coupaPurchGroups.length}</span>
        )}
      </summary>
      <div className="dt-facet-list">
        {[...coupaOptions].sort((a, b) => Number(b.excluded) - Number(a.excluded) || b.count - a.count)
          .map((o) => (
            <label key={o.value} className={`dt-chip${o.excluded ? ' dt-chip-off' : ''}`}>
              <input
                type="checkbox"
                disabled={!isAdmin}
                checked={current.coupaPurchGroups.includes(o.value)}
                onChange={() => toggle('coupaPurchGroups', o.value)}
              />
              {o.value}
              {o.description ? <>{' '}<strong>{o.description}</strong></> : null}{' '}
              <span className="muted">
                ({formatNumber(o.poLines)} PO lines · {formatNumber(o.sourcingEvents)} quote requests
                {o.receipts > 0 ? ` · ${formatNumber(o.receipts)} receipts` : ''})
              </span>
            </label>
          ))}
      </div>
    </details>
  );

  /**
   * The Coupa plant facet (047).
   *
   * Coupa is shared with business units outside this dashboard - Upstream's
   * 11…/12… POs among them. A value is a plant-code prefix; the options are the
   * two-character sites found in Coupa. Each says whether the site has a plant
   * in the SAP files, because that is the scoping question: a site the SAP files
   * never mention belongs to another business unit.
   */
  const coupaPlantGroup = () => (
    <details className="dt-facet" open={current.coupaPlants.length > 0}>
      <summary>
        Coupa plants (business units out of scope)
        {current.coupaPlants.length > 0 && (
          <span className="dt-badge">{current.coupaPlants.length}</span>
        )}
      </summary>
      <div className="dt-facet-list">
        {[...coupaPlantOptions].sort((a, b) => Number(b.excluded) - Number(a.excluded)
          || Number(a.inSap) - Number(b.inSap) || b.count - a.count)
          .map((o) => (
            <label
              key={o.value}
              className={`dt-chip${o.excluded ? ' dt-chip-off' : ''}`}
              title={o.plants ? `Plants: ${o.plants}` : undefined}
            >
              <input
                type="checkbox"
                disabled={!isAdmin}
                checked={current.coupaPlants.includes(o.value)}
                onChange={() => toggle('coupaPlants', o.value)}
              />
              <strong>{o.value}</strong>{' '}
              <span className="muted">
                ({formatNumber(o.poLines)} PO lines · {formatNumber(o.sourcingEvents)} quote requests
                {o.inSap ? ' · in SAP files' : ' · not in SAP files'})
              </span>
            </label>
          ))}
      </div>
    </details>
  );

  /**
   * Held POs and intercompany vendors.
   *
   * Not a facet list like the three above: HOLD PO is one value of a derived
   * status rather than a code an administrator can pick from the data, and the
   * intercompany rule is a vendor-code PREFIX, which is free text — there is no
   * finite option list to tick.
   */
  const holdAndInterco = () => (
    <details className="dt-facet" open={!hasDataset || current.holdPos || current.intercoVendorPrefixes.length > 0}>
      <summary>
        Held POs and intercompany
        {(current.holdPos || current.intercoVendorPrefixes.length > 0) && (
          <span className="dt-badge">
            {(current.holdPos ? 1 : 0) + current.intercoVendorPrefixes.length}
          </span>
        )}
      </summary>
      <div className="dt-facet-list" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '.5rem' }}>
        <label className="dt-chip" style={{ alignSelf: 'flex-start' }}>
          <input
            type="checkbox"
            disabled={!isAdmin}
            checked={current.holdPos}
            onChange={() => {
              setCurrent({ ...current, holdPos: !current.holdPos });
              setDirty(true);
            }}
          />
          Exclude PO lines on <strong>HOLD</strong>{' '}
          <span className="muted">(derived status “HOLD PO”)</span>
        </label>
        <label className="cu-field" style={{ maxWidth: '32rem' }}>
          Intercompany vendor code prefixes
          <input
            className="gf-search-in"
            disabled={!isAdmin}
            placeholder="e.g. LN2, LN29 — separate with a comma"
            value={prefixText ?? current.intercoVendorPrefixes.join(', ')}
            onChange={(e) => {
              const raw = e.target.value;
              setPrefixText(raw);
              // Split on comma OR whitespace, so a space-separated list works
              // too rather than becoming one nonsense prefix. Empties are
              // dropped from the SAVED array only — the typed text keeps its
              // trailing comma so the next prefix can be entered.
              setCurrent({
                ...current,
                intercoVendorPrefixes: raw.split(/[,\s]+/)
                  .map((x) => x.trim().toUpperCase()).filter((x) => x !== ''),
              });
              setDirty(true);
            }}
          />
        </label>
        {current.intercoVendorPrefixes.length > 0 && (
          <p className="note" style={{ margin: 0 }}>
            <span className="bs sl">applies to</span>{' '}
            {current.intercoVendorPrefixes.map((x) => <code key={x}>{x}</code>)
              .reduce<React.ReactNode[]>((a, el, i) => (i === 0 ? [el] : [...a, ', ', el]), [])}
            {' '}— {current.intercoVendorPrefixes.length} prefix
            {current.intercoVendorPrefixes.length === 1 ? '' : 'es'}.
          </p>
        )}
        <label className="cu-field" style={{ maxWidth: '32rem' }}>
          PO numbers containing
          <input
            className="gf-search-in"
            disabled={!isAdmin}
            placeholder="e.g. POTEMP — separate with a comma"
            value={freeText['poNoContains'] ?? current.poNoContains.join(', ')}
            onChange={(e) => {
              const raw = e.target.value;
              setFreeText({ ...freeText, poNoContains: raw });
              setCurrent({
                ...current,
                poNoContains: raw.split(/[,\s]+/).map((x) => x.trim().toUpperCase()).filter((x) => x !== ''),
              });
              setDirty(true);
            }}
          />
        </label>
        <p className="note" style={{ margin: 0 }}>
          Temporary placeholder orders (<code>SCPOTEMP</code>, an &quot;opening DP&quot; against a temporary
          vendor) are not purchases: a PO whose number contains any of these texts is left out, every
          line of it. The default is <code>POTEMP</code>.
        </p>
        <p className="note" style={{ margin: 0 }}>
          A <strong>code prefix</strong>, not a name match. Matching the name on “INTERCO” also
          hits <code>INTERCON TERMINAL INDONESIA</code>, a genuine third-party supplier, so a
          name rule would silently drop a real vendor&apos;s orders. Leave this empty and nothing
          is excluded.
        </p>
      </div>
    </details>
  );

  return (
    <div className="panel">
      <h2>🎛 <Lbl>Data exclusions</Lbl></h2>
      <p className="note" style={{ marginBottom: '.6rem' }}>
        Excluded document types, purchasing groups and orgs are removed from <strong>every</strong>
        stage — requisitions, approval steps (AR), sourcing, orders,
        goods receipts, and Coupa invoices and payments. Saving rebuilds the facts, so KPIs,
        charts, drills and the detail table all agree by construction rather than by filtering.
        Staging keeps the rows for lineage, so an exclusion is always reversible: an
        already-excluded value stays listed here in red with how many rows would come back, and
        unticking it restores them on the next save.
        {!isAdmin && ' Editing requires the admin role.'}
      </p>
      {!hasDataset && (
        <p className="note" style={{ marginBottom: '.6rem' }}>
          <span className="bs sl">No data loaded yet</span> Type the SAP codes to exclude. They
          are applied while the first dataset loads, so set them <strong>before</strong> the first
          load. Once data is in, this editor lists the values found in it to tick instead.
        </p>
      )}
      <div className="dt-facets">
        {group('Document types', 'docTypes', options.docTypes)}
        {group('Purchasing groups', 'purchGroups', options.purchGroups)}
        {group('Purchasing orgs', 'purchOrgs', options.purchOrgs)}
        {holdAndInterco()}
        {coupaGroup()}
        {coupaPlantGroup()}
      </div>
      <p className="note" style={{ marginTop: '.5rem' }}>
        <span className="bs sl">Coupa only</span> The last two groups above apply to the{' '}
        <strong>Coupa store alone</strong> — its purchase orders, quote requests, receipts and the
        invoices drawn from them. It is separate from the SAP lists because the desks in Coupa are
        largely not the ones in the SAP facts, and because it is enforced by database views rather
        than by the transform: <strong>they take effect the moment you save, with no rebuild</strong>.
        A plant value is a code prefix: <code>TH</code> drops every TH plant. Sites that never
        appear in the SAP files (Upstream and other business units) are excluded by default.
        A partially relevant invoice is kept, not dropped — an invoice disappears only when every
        one of its linked lines is excluded.
      </p>
      {isAdmin && (
        <div className="dt-toolbar" style={{ marginTop: '.6rem' }}>
          <button
            className="btn"
            style={{ width: 'auto' }}
            disabled={!dirty || busy !== null}
            onClick={() => void saveAndRecompute()}
            title="Saves the selection and rebuilds every fact so the change takes effect"
          >
            {busy === 'saving' ? 'Saving…'
              : busy === 'recompute' ? 'Rebuilding…'
                : hasDataset ? 'Save exclusions & recompute' : 'Save exclusions'}
          </button>
        </div>
      )}
      {msg && <p className="note" style={{ marginTop: '.5rem' }}>{msg}</p>}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────── rules

/**
 * Settings that decide how figures are read (10 Dec 2026, feedback 09 Dec):
 * the late-delivery tolerance and the Project purchasing organisations. Both
 * are read in SQL at query time, so a change shows on the next page load; the
 * precomputed on-time KPI follows at the next Rebuild or load.
 */
function RulesPanel() {
  const [rules, setRules] = useState<Record<string, any> | null>(null);
  const [tol, setTol] = useState('');
  const [orgs, setOrgs] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.get<{ rules: Record<string, any> }>('/api/v1/admin/rules')
    .then((r) => {
      setRules(r.rules);
      setTol(String(r.rules['delivery.late_tolerance_days'] ?? 7));
      setOrgs(((r.rules['segments.project_purch_orgs'] as string[] | undefined) ?? ['PRO2', 'PRO3']).join(', '));
    })
    .catch((e: Error) => setMsg(e.message));
  useEffect(() => { void load(); }, []);
  const today = new Date().toISOString().slice(0, 10);
  const save = async () => {
    const t = Number(tol);
    if (!Number.isInteger(t) || t < 0 || t > 365) { setMsg('The tolerance must be a whole number of days, 0 to 365.'); return; }
    const list = orgs.split(/[,\s]+/).map((x) => x.trim().toUpperCase()).filter((x) => x !== '');
    setBusy(true);
    setMsg(null);
    try {
      await api.put('/api/v1/admin/rules/delivery.late_tolerance_days', { value: t, effectiveFrom: today, note: 'Admin → Rules' });
      await api.put('/api/v1/admin/rules/segments.project_purch_orgs', { value: list, effectiveFrom: today, note: 'Admin → Rules' });
      setMsg('Saved. Vendor 360 and the Project switch use it from the next page load; Admin → SAP Data Sync → Rebuild once to refresh the precomputed on-time KPI.');
      void load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'save failed');
    } finally {
      setBusy(false);
    }
  };
  if (!rules) return <div className="panel">{msg ? <p className="err">{msg}</p> : <div className="spinner" />}</div>;
  return (
    <div className="panel">
      <h2>📐 <Lbl>Rules</Lbl></h2>
      <label className="cu-field" style={{ maxWidth: '24rem' }}>
        Late delivery tolerance (days)
        <input className="gf-search-in" type="number" min={0} max={365} value={tol} onChange={(e) => setTol(e.target.value)} />
      </label>
      <p className="note">
        A goods receipt up to this many days after the PO delivery date counts as <strong>on time</strong>;
        later is <strong>late</strong>. Used by Vendor 360 (OTD %, average late, the on-time vs late chart) and
        the on-time KPI, which until now used 7 and 0 days respectively.
      </p>
      <label className="cu-field" style={{ maxWidth: '24rem' }}>
        Project purchasing organisations
        <input className="gf-search-in" value={orgs} onChange={(e) => setOrgs(e.target.value)} placeholder="PRO2, PRO3" />
      </label>
      <p className="note">
        What <strong>Project</strong> means in the filter bar&apos;s All / Procurement / Project switch; Procurement
        is everything else. A requisition is Project by its own purchasing organisation, an order line by its own
        or by its requisition&apos;s. An organisation listed in Data Exclusions is not in the data at all, so it
        cannot be shown under Project.
      </p>
      <button className="dt-btn" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save rules'}</button>
      {msg && <p className="note" style={{ marginTop: '.5rem' }}>{msg}</p>}
    </div>
  );
}

// ─────────────────────────────────────────────────────────── column mapping

function MappingsPanel() {
  const [feed, setFeed] = useState<(typeof FEEDS)[number]>('pr');
  const [d, setD] = useState<Record<string, any> | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = (f: (typeof FEEDS)[number]) => {
    setD(null);
    api.get<Record<string, any>>(`/api/v1/admin/mappings/${f}`).then(setD).catch((e: Error) => setMsg(e.message));
  };
  useEffect(() => load(feed), [feed]);

  const save = async (field: string, sourceHeader: string) => {
    setMsg(null);
    try {
      await api.put(`/api/v1/admin/mappings/${feed}`, {
        field,
        sourceHeader: sourceHeader.trim() === '' ? null : sourceHeader.trim(),
      });
      setMsg(`Mapping for ${field} saved — applies from the next ingest.`);
      load(feed);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'save failed');
    }
  };

  return (
    <div className="panel">
      <h2>🔧 <Lbl>Column mapping</Lbl></h2>
      <p className="note" style={{ marginBottom: '.6rem' }}>
        When SAP renames a column, map the canonical field to the new header here. Mappings are
        server-side and audited — every user sees the same numbers, unlike v1's per-browser storage.
      </p>
      <div className="dt-toolbar">
        {FEEDS.map((f) => (
          <button key={f} className="dt-btn" aria-pressed={feed === f} style={feed === f ? { borderColor: 'var(--accent)' } : {}} onClick={() => setFeed(f)}>
            {f.toUpperCase()}
          </button>
        ))}
        {d?.lastFile && (
          <span className="muted">last file: {d.lastFile.filename} · match: {d.lastFile.matchOutcome}</span>
        )}
      </div>
      {!d ? (
        <div className="spinner" />
      ) : (
        <div className="table-wrap" style={{ maxHeight: '340px', overflow: 'auto' }}>
          <table className="data">
            <thead>
              <tr><th>Canonical field</th><th>Contract header</th><th>Status</th><th>Mapped to</th><th /></tr>
            </thead>
            <tbody>
              {d.columns.map((c: any) => (
                <MappingRow key={c.field} col={c} onSave={save} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {msg && <p className="note" style={{ marginTop: '.5rem' }}>{msg}</p>}
      <DhmPlantBox />
    </div>
  );
}

/**
 * The Data Hub plant master (26 Nov 2026): plant names (and companies) read
 * once a day into the plant dimension, so every page shows "CODE — Name".
 */
function DhmPlantBox() {
  const [d, setD] = useState<Record<string, any> | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => api.get<Record<string, any>>('/api/v1/admin/dhm/plant').then(setD).catch((e: Error) => setMsg(e.message));
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!d?.inFlight) return undefined;
    const t = setTimeout(() => { void load(); }, 4000);
    return () => clearTimeout(t);
  }, [d]);

  if (!d) return msg ? <p className="err">{msg}</p> : null;
  const st = d.state ?? {};
  const m = st.mapping;
  return (
    <div className="panel" style={{ margin: '.8rem 0', background: 'var(--bg)' }}>
      <h3 className="pr-tbl-h" style={{ marginTop: 0 }}>
        🏭 <Lbl>Data Hub plant master</Lbl>{' '}
        <span className="muted">
          — {d.configured ? `master '${d.entity}' · every ${d.intervalHours} h${d.enabled ? '' : ' · DISABLED'}` : 'not configured'}
          {' · '}{formatNumberSafe(d.plants?.named)} of {formatNumberSafe(d.plants?.plants)} plants named
        </span>
      </h3>
      {!d.configured ? (
        <p className="note">
          Uses the same <code>DHM_*</code> key pair as the exchange rates, with <code>{d.entity}</code> on PCT's
          allowlist. Until then plant names come from the seeded plant list.
        </p>
      ) : (
        <>
          <p className="note" style={{ margin: '.2rem 0' }}>
            Last run:{' '}
            {st.last_run_at ? (
              <>
                <span className={`bs ${st.last_status === 'ok' ? 'ok' : 'spdel'}`}>{st.last_status}</span>{' '}
                {String(st.last_run_at).slice(0, 16).replace('T', ' ')} ({st.last_trigger}) · records {formatNumberSafe(st.records_seen)}
              </>
            ) : 'never'}
          </p>
          {st.last_error && <p className="err" style={{ margin: '.2rem 0' }}>{st.last_error}</p>}
          {m && (
            <p className="note" style={{ margin: '.2rem 0' }}>
              Fields read: code <code>{m.code}</code>, name <code>{m.name}</code>
              {m.company && <>, company <code>{m.company}</code></>}
              {m.unused?.length > 0 && <> · not used: {m.unused.join(', ')}</>}
            </p>
          )}
          <button
            className="dt-btn"
            disabled={d.inFlight}
            onClick={() => {
              setMsg(null);
              api.post<{ outcome: string }>('/api/v1/admin/dhm/plant/sync')
                .then(() => setTimeout(() => { void load(); }, 800))
                .catch((e: Error) => setMsg(e.message));
            }}
          >
            {d.inFlight ? 'Syncing…' : 'Sync now'}
          </button>
          {msg && <span className="err" style={{ marginLeft: '.5rem' }}>{msg}</span>}
        </>
      )}
    </div>
  );
}

function MappingRow({ col, onSave }: { col: Record<string, any>; onSave: (f: string, h: string) => void }) {
  const [val, setVal] = useState<string>(col.mappedTo ?? '');
  return (
    <tr>
      <td><code>{col.field}</code></td>
      <td>{col.header}</td>
      <td>{col.status}</td>
      <td>
        <input
          className="dt-search"
          style={{ minWidth: 160, flex: 'none', padding: '.2rem .4rem' }}
          value={val}
          placeholder="(use contract header)"
          onChange={(e) => setVal(e.target.value)}
        />
      </td>
      <td>
        {val !== (col.mappedTo ?? '') && (
          <button className="dt-btn" onClick={() => onSave(col.field, val)}>Save</button>
        )}
      </td>
    </tr>
  );
}

// ────────────────────────────────────────────────────────────── FX rates

/**
 * The Data Hub exchange-rate source (040, 23 Oct 2026): configured or not, the
 * last run, the field mapping read from the hub's catalog, and Sync now.
 */
function DhmFxBox() {
  const [d, setD] = useState<Record<string, any> | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => api.get<Record<string, any>>('/api/v1/admin/dhm/fx').then(setD).catch((e: Error) => setMsg(e.message));
  useEffect(() => { void load(); }, []);
  // While a run is going, look again every few seconds.
  useEffect(() => {
    if (!d?.inFlight) return undefined;
    const t = setTimeout(() => { void load(); }, 4000);
    return () => clearTimeout(t);
  }, [d]);

  if (!d) return msg ? <p className="err">{msg}</p> : null;
  const st = d.state ?? {};
  const m = st.mapping;
  return (
    <div className="panel" style={{ margin: '.8rem 0', background: 'var(--bg)' }}>
      <h3 className="pr-tbl-h" style={{ marginTop: 0 }}>
        🛰 <Lbl>Data Hub exchange rates</Lbl>{' '}
        <span className="muted">— {d.configured ? `${d.host} · master '${d.entity}' · every ${d.intervalMinutes} min` : 'not configured'}</span>
      </h3>
      {!d.configured ? (
        <p className="note">
          Set <code>DHM_BASE_URL</code>, <code>DHM_PUBLIC_KEY</code> and <code>DHM_PRIVATE_KEY</code> in the
          server's secrets file (the key pair comes from the Data Hub integrator, with <code>{d.entity}</code> on
          PCT's allowlist). Until then rates come from the SAP rate file only.
        </p>
      ) : (
        <>
          <p className="note" style={{ margin: '.2rem 0' }}>
            Last run:{' '}
            {st.last_run_at ? (
              <>
                <span className={`bs ${st.last_status === 'ok' ? 'ok' : 'spdel'}`}>{st.last_status}</span>{' '}
                {String(st.last_run_at).slice(0, 16).replace('T', ' ')} ({st.last_trigger})
              </>
            ) : 'never'}
            {' · '}records {formatNumberSafe(d.records?.live)} live, {formatNumberSafe(d.records?.deleted)} deleted
            {d.records && d.records.live > d.records.usable ? `, ${d.records.live - d.records.usable} unusable` : ''}
            {' · '}store: {Object.entries(d.storeBySource ?? {}).map(([k, v]) => `${k === 'dhm' ? 'data hub' : k} ${String(v)}`).join(', ') || DASH}
          </p>
          {st.last_error && <p className="err" style={{ margin: '.2rem 0' }}>{st.last_error}</p>}
          {m && (
            <p className="note" style={{ margin: '.2rem 0' }}>
              Fields read: from <code>{m.from}</code>, to <code>{m.to}</code>, rate <code>{m.rate}</code>,{' '}
              {m.date ? <>date <code>{m.date}</code></> : <>year <code>{m.year}</code> + month <code>{m.month}</code></>}
              {m.fromFactor && <>, from factor <code>{m.fromFactor}</code></>}
              {m.toFactor && <>, to factor <code>{m.toFactor}</code></>}
              {m.unused?.length > 0 && <> · not used: {m.unused.join(', ')}</>}
            </p>
          )}
          <button
            className="dt-btn"
            disabled={d.inFlight}
            onClick={() => {
              setMsg(null);
              api.post<{ outcome: string }>('/api/v1/admin/dhm/fx/sync')
                .then(() => setTimeout(() => { void load(); }, 800))
                .catch((e: Error) => setMsg(e.message));
            }}
          >
            {d.inFlight ? 'Syncing…' : 'Sync now'}
          </button>
          {msg && <span className="err" style={{ marginLeft: '.5rem' }}>{msg}</span>}
        </>
      )}
    </div>
  );
}

const formatNumberSafe = (v: unknown): string => (v === null || v === undefined ? DASH : Number(v).toLocaleString('en-GB'));

function FxPanel() {
  const [d, setD] = useState<Record<string, any> | null>(null);
  useEffect(() => {
    api.get<Record<string, any>>('/api/v1/admin/fx').then(setD).catch(() => setD(null));
  }, []);

  if (!d) return <div className="panel"><h2>💱 <Lbl>FX rates</Lbl></h2><div className="spinner" /></div>;
  return (
    <div className="panel">
      <h2>💱 <Lbl>FX rates</Lbl> <span className="muted">— policy {d.policy}, year resolved {d.yearResolved ?? DASH}</span></h2>
      <div className="table-wrap" style={{ maxHeight: '300px', overflow: 'auto' }}>
        <table className="data">
          <thead>
            <tr><th>Currency</th><th>Period</th><th style={{ textAlign: 'right' }}>USD per unit</th><th>Derivation</th><th>Pivot</th><th>Source</th><th>Updated</th></tr>
          </thead>
          <tbody>
            {d.rates.map((r: any, i: number) => (
              <tr key={i}>
                <td>{r.currency}</td>
                <td>{r.year}-{String(r.month).padStart(2, '0')}</td>
                <td className="num">{Number(r.usdPerUnit).toLocaleString('en-GB', { maximumSignificantDigits: 8 })}</td>
                <td>{r.derivation}</td>
                <td>{r.pivotCurrency ?? DASH}</td>
                <td>
                  <span className={`bs ${r.source === 'dhm' ? 'ok' : r.source === 'coupa' ? 'su' : r.source === 'sap' ? 'sd' : r.source === 'mixed' ? 'sn' : 'sl'}`}>
                    {r.source === 'dhm' ? 'data hub' : r.source ?? 'sap'}
                  </span>
                </td>
                <td>{r.sourceUpdatedAt ? String(r.sourceUpdatedAt).slice(0, 16) : DASH}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">
        Rates are stored per dataset version — a re-published bundle with a corrected rate file never
        changes figures already published.
      </p>
      <DhmFxBox />
      <p className="note">
        <strong>Two sources, one table:</strong> the SAP rate file and the Data Hub's exchange-rate
        master both feed the shared FX store; for the same currency and period, whichever record was
        updated most recently wins (SAP timed by its file's modified date, the Data Hub by its record's
        update time). Coupa no longer supplies rates: its earlier ones stay only for months the Data Hub
        does not cover, and a Data Hub rate always replaces them. New rates take effect at the next
        recompute.
      </p>
      <p className="note">
        <strong>Period basis:</strong> a PO with a booked Coupa invoice converts at its <strong>invoice
        date</strong>'s period (latest invoice; voided/draft excluded); a PO without one converts at its{' '}
        <strong>PO document date</strong>'s period. Each line's <code>fx_basis</code> records which date
        fed the rate. New invoices affect figures at the next recompute.
      </p>
    </div>
  );
}
