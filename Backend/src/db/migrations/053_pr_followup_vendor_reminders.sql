-- 053 - PR follow-up, blanket PRs, requester emails, vendor delivery reminders
-- (11 Dec 2026, decisions on the feedback of 03 / 09 Dec 2026).
--
-- These live in app / ops, NOT in a dataset version: a status, a blanket mark
-- and a conversation belong to the requisition NUMBER and must survive every
-- reload of the SAP exports.

-- ── PR follow-up: the procurement team's status and blanket mark per PR ──
-- status: 'need_info' | 'on_hold' | 'proceed'; NULL = never set. Flagging
-- only - it changes no figure, it is a breakdown of the outstanding PRs.
CREATE TABLE IF NOT EXISTS app.pr_followup (
  pr_no       text PRIMARY KEY,
  status      text CHECK (status IS NULL OR status IN ('need_info', 'on_hold', 'proceed')),
  status_by   text,
  status_at   timestamptz,
  -- Blanket and non-blanket PRs share one SAP document type, so the
  -- procurement team marks blanket PRs by hand.
  blanket     boolean NOT NULL DEFAULT false,
  blanket_by  text,
  blanket_at  timestamptz
);

-- The history: every status change, blanket mark, comment (from procurement
-- or from the requester) and email sent about the PR. Append-only by use.
CREATE TABLE IF NOT EXISTS app.pr_followup_note (
  id           bigserial PRIMARY KEY,
  pr_no        text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('status', 'comment', 'blanket', 'email')),
  status       text,
  body         text,
  author_email text,
  author_side  text CHECK (author_side IN ('procurement', 'requester', 'system')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_pr_followup_note_pr ON app.pr_followup_note (pr_no, created_at);

-- ── The requester's email, from the SAP Users file (ZUSER) ──
-- The PR's created_by is an SAP user id; its email is where a follow-up goes.
ALTER TABLE core.dim_sap_user ADD COLUMN IF NOT EXISTS email text;

-- ── Vendor delivery reminders ──
-- The sender: the purchasing group (buyer desk) that handles the PO.
CREATE TABLE IF NOT EXISTS app.purch_group_contact (
  code        text PRIMARY KEY,
  email       text NOT NULL,
  name        text,
  updated_by  text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- One row per PO line per reminder attempt. A line is reminded once per
-- delivery date: the partial unique index below is what stops a second send,
-- even across restarts and two servers.
CREATE TABLE IF NOT EXISTS ops.vendor_reminder (
  id             bigserial PRIMARY KEY,
  run_id         bigint,
  po_no          text NOT NULL,
  po_item        integer NOT NULL,
  delivery_date  date NOT NULL,
  vendor_code    text,
  to_email       text,
  from_email     text,
  status         text NOT NULL CHECK (status IN ('sent', 'failed', 'skipped')),
  reason         text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_vendor_reminder_sent
  ON ops.vendor_reminder (po_no, po_item, delivery_date) WHERE status = 'sent';
CREATE INDEX IF NOT EXISTS ix_vendor_reminder_recent ON ops.vendor_reminder (created_at DESC);

CREATE TABLE IF NOT EXISTS ops.vendor_reminder_run (
  id          bigserial PRIMARY KEY,
  run_at      timestamptz NOT NULL DEFAULT now(),
  run_on      date NOT NULL DEFAULT (now() AT TIME ZONE 'Asia/Jakarta')::date,
  trigger     text NOT NULL,
  enabled     boolean NOT NULL,
  candidates  integer NOT NULL DEFAULT 0,
  sent        integer NOT NULL DEFAULT 0,
  failed      integer NOT NULL DEFAULT 0,
  skipped     integer NOT NULL DEFAULT 0,
  note        text
);
