-- 052 - The PR a PO line names, kept even when that PR is not loaded (10 Dec 2026).
--
-- Feedback 03 Dec 2026: "some POs show no PR, while the PO List has one - are
-- these Coupa POs whose PR was not pulled?" They are not Coupa. The PO List
-- names a requisition that the PR List export does not contain: on the 25 Sep
-- data 1,091 lines, 566 of them company JP, for which the PR export carries no
-- requisition at all, the rest PRs older than its date window. The link is
-- 'dangling', and the PR number was dropped with it, so the reader saw a blank.
--
-- pr_no / pr_item stay NULL on such a line - every join and the Detail view's
-- direct-PO half depend on that meaning "no loaded requisition" - and the
-- number the PO List gives is kept beside them.
ALTER TABLE core.fact_po_line ADD COLUMN IF NOT EXISTS pr_ref_no text;
ALTER TABLE core.fact_po_line ADD COLUMN IF NOT EXISTS pr_ref_item integer;
