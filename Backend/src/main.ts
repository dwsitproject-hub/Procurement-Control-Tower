/**
 * API entrypoint.
 *
 * The process refuses to start on invalid configuration (see config/env.ts) and
 * fails fast if the database is unreachable — a half-started API that returns 500
 * to every request is harder to diagnose than one that never came up.
 */

import { startVendorReminderPoller } from './modules/notify/vendorReminders.js';
import { warmDefaultView } from './modules/analytics/warm.js';
import { startWatchdog, trackJob } from './modules/ops/watchdog.js';
import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { loadEnv, isOidcConfigured } from './config/env.js';
import { storageHealth, storageSummary } from './config/storage.js';
import { closePool, healthCheck } from './db/client.js';
import { buildRouter, problemHandler } from './api/routes.js';
import { apiNoStore, rateLimit, requestIdGuard, sameOriginWrites } from './api/guards.js';
import { migrate } from './db/migrate.js';
import { initSessionStore, sessionStoreKind } from './modules/auth/session.js';
import { initOidc, oidcEnabled } from './modules/auth/auth.js';
import { startCoupaPoller } from './modules/coupa/sync.js';
import { startDhmFxPoller } from './modules/dhm/fx.js';
import { startDhmPlantPoller } from './modules/dhm/plant.js';
import { startSharePoller } from './modules/ingest/share_poller.js';
import { coupaConfigured } from './modules/coupa/client.js';

const env = loadEnv();

async function main(): Promise<void> {
  const db = await healthCheck();
  if (!db.ok) {
    process.stderr.write(`FATAL: database unreachable — ${db.error}\n`);
    process.exit(1);
  }

  // Self-migrate at boot (idempotent, advisory-locked): the schema is ready
  // before the session store, scheduler, or first request needs it — a fresh
  // deployment cannot hit "relation ... does not exist" from boot ordering.
  const mig = await migrate();
  if (mig.applied.length > 0) {
    process.stdout.write(`migrations applied at boot: ${mig.applied.join(', ')}
`);
  }

  await initSessionStore();

  if (oidcEnabled()) {
    // Fail visibly at boot rather than on a user's first login attempt.
    const r = await initOidc();
    if (!r.ok) {
      process.stderr.write(
        `WARNING: OIDC discovery failed (${r.error}). SSO login will be unavailable; ` +
          `local authentication is unaffected.\n`,
      );
    } else {
      process.stdout.write('OIDC discovery loaded — DWS Hub SSO available\n');
    }
  } else {
    process.stdout.write('OIDC not configured — local authentication only\n');
  }

  const app = express();

  app.set('trust proxy', env.TRUST_PROXY);
  // Single origin, so no CORS is configured at all — an entire class of
  // misconfiguration is removed rather than managed.
  app.use(
    helmet({
      contentSecurityPolicy: false, // set by nginx, which serves the SPA
      crossOriginEmbedderPolicy: false,
    }),
  );
  // Request id first, so every response - a malformed-JSON 400 included -
  // carries one that matches the log line.
  app.use(requestIdGuard());
  app.use(apiNoStore());
  app.use(sameOriginWrites());
  // Guessing passwords or hammering the SSO start: per client IP (TRUST_PROXY
  // makes req.ip the real client behind nginx).
  app.use('/auth/local/login', rateLimit({ name: 'sign-in', windowMs: 60_000, max: 10 }));
  app.use('/auth/oidc', rateLimit({ name: 'SSO', windowMs: 60_000, max: 30 }));
  app.use('/api/v1/detail/export', rateLimit({ name: 'exports', windowMs: 60_000, max: 20 }));
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  app.use(buildRouter());
  app.use(problemHandler());

  // Coupa poller: a 60s ticker that runs a sync when rule_config says it is
  // enabled and due. Without COUPA_* env vars this is a no-op.
  startCoupaPoller((msg) => process.stdout.write(`${msg}\n`));
  // Data Hub exchange rates (040): every DHM_FX_SYNC_MINUTES, first run within
  // a minute of boot. Without DHM_* env vars this is a no-op.
  startDhmFxPoller((msg) => process.stdout.write(`${msg}\n`));
  // The Data Hub plant master, once a day (26 Nov 2026). No-op without DHM_*.
  startDhmPlantPoller((msg) => process.stdout.write(`${msg}\n`));
  // Vendor delivery reminders (11 Dec 2026): checks hourly, sends only when switched on.
  startVendorReminderPoller((msg) => process.stdout.write(`${msg}\n`));
  // The scheduled share ingest (settings in rule_config; off until enabled).
  startSharePoller((msg) => process.stdout.write(`${msg}\n`));

  // Storage check at boot. Not fatal — the previous published version keeps
  // serving and a failed pickup emails its reason — but a wrong mount must be
  // visible in the log the moment the container starts, not discovered when a
  // scheduled pickup reports "no files found".
  const storage = await storageHealth();
  if (storage.mountWarning) {
    process.stdout.write(`WARNING storage: ${storage.mountWarning}
`);
  } else if (!storage.readable) {
    process.stdout.write(
      `WARNING storage: ${storage.basePath} is not readable — ${storage.error ?? 'permission denied'}
`,
    );
  }
  if (storage.optionsConflict) {
    process.stdout.write(
      'WARNING storage: STORAGE_LOCAL_PATH is set alongside the composed Synology path and ' +
        `overrides it — using ${storage.basePath}
`,
    );
  }

  // Precompute the default view of the version being served, so the first
  // visitor after a restart does not pay for every live query.
  setTimeout(() => {
    void trackJob('cache warm', warmDefaultView((m) => process.stdout.write(`${m}\n`))).catch(() => undefined);
  }, 5_000).unref();

  // Event-loop and heap watchdog (26 Nov 2026): one log line when the loop was
  // blocked for more than 2 s or the heap passes 85%, naming the job running.
  startWatchdog((m) => process.stdout.write(`${m}\n`));

  const server = app.listen(env.PORT, () => {
    process.stdout.write(
      `Procurement Control Tower API listening on :${env.PORT}\n` +
        `  env=${env.NODE_ENV}  sessions=${sessionStoreKind()}  ` +
        `sso=${isOidcConfigured(env) ? 'configured' : 'off'}  storage=${storageSummary()}  ` +
        `coupa=${coupaConfigured() ? 'configured' : 'off'}\n`,
    );
  });

  const shutdown = async (signal: string) => {
    process.stdout.write(`\n${signal} received — shutting down\n`);
    server.close();
    await closePool().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  process.stderr.write(`FATAL: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
