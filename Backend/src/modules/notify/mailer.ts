/**
 * Outbound email — SMTP notifications for scheduled runs (user request
 * 6 Aug 2026).
 *
 * SMTP_* and NOTIFY_ENABLED have been in the environment since W1 with nothing
 * reading them, the same way the share poller's settings were inert. This is
 * the implementation.
 *
 * Server settings (host, port, TLS, credentials) stay in the environment — a
 * password must never live in a database an API can read. Everything an
 * operator legitimately changes day to day (recipients, which events fire)
 * lives in rule_config and is editable from the Admin panel.
 */

import nodemailer, { type Transporter } from 'nodemailer';
import { query, queryOne } from '../../db/client.js';
import { loadEnv } from '../../config/env.js';
import { loadRuleSnapshot } from '../admin/rules.js';

const env = loadEnv();

export type NotifyEvent =
  | 'ingest.success'
  | 'ingest.failure'
  | 'coupa.error'
  /** A PR's follow-up status, to the requester (11 Dec 2026). */
  | 'pr.followup'
  /** A delivery reminder, to a vendor (11 Dec 2026). */
  | 'vendor.reminder'
  | 'test';

export interface NotifyConfig {
  /** Master switch, from the environment. */
  enabled: boolean;
  recipients: string[];
  onIngestSuccess: boolean;
  onIngestFailure: boolean;
  onCoupaError: boolean;
  ratePerHour: number;
  smtp: {
    host: string;
    port: number;
    secure: string;
    user: string | null;
    from: string;
    /** Whether a password is configured — never the password itself. */
    hasPassword: boolean;
    /** Whether the server's TLS certificate is verified. */
    rejectUnauthorized: boolean;
  };
}

const EMAIL = /^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/;

export function isEmail(x: string): boolean {
  return EMAIL.test(x.trim());
}

export async function loadNotifyConfig(): Promise<NotifyConfig> {
  const rules = await loadRuleSnapshot();
  const raw = rules['notify.recipients'];
  const recipients = (Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(/[,;\s]+/) : [])
    .map((x) => x.trim())
    .filter((x) => x !== '' && isEmail(x));

  const bool = (k: string, dflt: boolean) => {
    const v = rules[k];
    return v === undefined ? dflt : v === true || v === 'true';
  };

  return {
    enabled: env.NOTIFY_ENABLED,
    recipients,
    onIngestSuccess: bool('notify.on_ingest_success', true),
    onIngestFailure: bool('notify.on_ingest_failure', true),
    onCoupaError: bool('notify.on_coupa_error', true),
    ratePerHour: env.NOTIFY_RATE_LIMIT_PER_HOUR,
    smtp: {
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      user: env.SMTP_USER ?? null,
      from: env.SMTP_FROM,
      hasPassword: Boolean(env.SMTP_PASSWORD),
      rejectUnauthorized: env.SMTP_REJECT_UNAUTHORIZED,
    },
  };
}

let transport: Transporter | null = null;

function transporter(): Transporter {
  if (transport) return transport;
  transport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    // 'tls' means implicit TLS (port 465); 'starttls' upgrades a plain
    // connection (port 587). nodemailer calls the first one `secure`.
    secure: env.SMTP_SECURE === 'tls',
    requireTLS: env.SMTP_SECURE === 'starttls',
    auth: env.SMTP_USER && env.SMTP_PASSWORD
      ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD }
      : undefined,
    // Certificate verification is nodemailer's default; stating it here is what
    // makes SMTP_REJECT_UNAUTHORIZED mean something. An operator who sets it
    // expects a knob, and a knob wired to nothing is worse than no knob.
    tls: { rejectUnauthorized: env.SMTP_REJECT_UNAUTHORIZED },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 20_000,
  });
  return transport;
}

/** Drop the cached transport so a settings change is picked up. */
export function resetTransport(): void {
  transport = null;
}

export interface SendResult {
  status: 'sent' | 'failed' | 'suppressed';
  reason?: string;
  recipients: string[];
}

/**
 * Which server sent this, for the subject and the footer.
 *
 * Staging and production mail the same people from the same sender with the
 * same "[PCT]" subjects, and both run NODE_ENV=staging while production is on
 * HTTP - so on 16 Nov 2026 staging's (correct) "waiting for the next exports"
 * was read as production failing to see files that were plainly in ITS
 * folder. The address the app is served on is the one thing that differs, so
 * the tag comes from APP_BASE_URL: a host that names itself a test system
 * (test-pct..., staging..., localhost) gets "TEST"; anything else is untagged.
 */
export function environmentTag(baseUrl: string): string | null {
  let host = '';
  try { host = new URL(baseUrl).hostname.toLowerCase(); } catch { return null; }
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return 'LOCAL';
  return /(^|[.-])(test|staging|stg|dev|sit|uat|qa)([.-]|$)/.test(host) ? 'TEST' : null;
}

export function labelForEnvironment(
  subject: string, bodyText: string, baseUrl: string,
): { subject: string; bodyText: string } {
  const tag = environmentTag(baseUrl);
  const s = tag === null ? subject
    : subject.startsWith('[PCT]') ? `[PCT ${tag}]${subject.slice(5)}` : `[PCT ${tag}] ${subject}`;
  return { subject: s, bodyText: `${bodyText.replace(/\s+$/, '')}\n\n-- \nSent by PCT at ${baseUrl}\n` };
}

/**
 * Send one notification. Never throws: a broken mail server must not fail the
 * ingest or sync that triggered it — the outcome is recorded and returned.
 */
export async function notify(
  event: NotifyEvent,
  rawSubject: string,
  rawBody: string,
  opts: {
    to?: string[]; ignoreToggles?: boolean;
    /** Sender and reply address (11 Dec 2026: a reminder is sent as the buyer desk). */
    from?: string; replyTo?: string; cc?: string[];
    /**
     * Not counted against the hourly cap of operator notices: a daily batch of
     * vendor reminders is capped by its own job, and must neither starve nor be
     * starved by the ingest alerts.
     */
    rateExempt?: boolean;
  } = {},
): Promise<SendResult> {
  const { subject, bodyText } = labelForEnvironment(rawSubject, rawBody, loadEnv().APP_BASE_URL);
  const cfg = await loadNotifyConfig();
  const to = opts.to ?? cfg.recipients;

  const suppress = async (reason: string): Promise<SendResult> => {
    await log(event, subject, to, 'suppressed', reason, bodyText);
    return { status: 'suppressed', reason, recipients: to };
  };

  if (!cfg.enabled) return suppress('notifications are disabled (NOTIFY_ENABLED)');
  if (to.length === 0) return suppress('no recipients configured');
  if (!opts.ignoreToggles) {
    if (event === 'ingest.success' && !cfg.onIngestSuccess) return suppress('success notices are off');
    if (event === 'ingest.failure' && !cfg.onIngestFailure) return suppress('failure notices are off');
    if (event === 'coupa.error' && !cfg.onCoupaError) return suppress('Coupa error notices are off');
  }

  // Rate limit against real sends, so a restart cannot reset it and a storm of
  // failures cannot mail-bomb the recipients.
  if (!opts.rateExempt) {
    const recent = await queryOne<{ n: number }>(
      `SELECT count(*)::int AS n FROM ops.notify_log
        WHERE status = 'sent' AND sent_at > now() - interval '1 hour'
          AND event NOT IN ('pr.followup', 'vendor.reminder')`,
    );
    if ((recent?.n ?? 0) >= cfg.ratePerHour) {
      return suppress(`hourly limit reached (${cfg.ratePerHour})`);
    }
  }

  try {
    await transporter().sendMail({
      from: opts.from ?? cfg.smtp.from,
      to: to.join(', '),
      ...(opts.cc && opts.cc.length > 0 ? { cc: opts.cc.join(', ') } : {}),
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      subject,
      text: bodyText,
    });
    await log(event, subject, to, 'sent', null, bodyText);
    return { status: 'sent', recipients: to };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await log(event, subject, to, 'failed', reason, bodyText);
    return { status: 'failed', reason, recipients: to };
  }
}

async function log(
  event: string, subject: string, recipients: string[],
  status: 'sent' | 'failed' | 'suppressed', error: string | null, body: string,
): Promise<void> {
  try {
    await query(
      `INSERT INTO ops.notify_log (event, subject, recipients, status, error, body_text)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [event, subject, recipients, status, error, body.slice(0, 20_000)],
    );
  } catch {
    // ops schema absent (pre-013) — a missing log must not break a send.
  }
}

export async function recentNotifications(limit = 15): Promise<Record<string, unknown>[]> {
  return query(
    `SELECT id, sent_at AS "sentAt", event, subject, recipients, status, error
       FROM ops.notify_log ORDER BY sent_at DESC LIMIT ${Math.min(Math.max(limit, 1), 100)}`,
  );
}
