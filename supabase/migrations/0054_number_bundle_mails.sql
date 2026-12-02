-- ============================================================================
-- 0054 — Festnetznummer mit eigener Vorwahl: Mails an den Kunden (Phase 17b)
--
-- The worker now builds the customer's Twilio bundle itself and follows the
-- review (docs/concept-customer-bundle.md). Two mails go to the customer:
--   * the proof needs changes (Twilio's pre-check or review refused it), to
--     the person who handed it in
--   * the number is set up, to the person who requested it
--
-- Each mail is TAKEN before it is sent (the column is set first, by a
-- conditional update): a worker that dies half-way can lose a mail but never
-- send it twice — the pattern of the billing setup mail (0044).
--
-- Numbers that are already active must not trigger a mail now: they are marked
-- as done. No other row is changed.
-- ============================================================================

alter table public.number_bundles
  add column decision_mail_at timestamptz;

alter table public.phone_numbers
  add column activation_mail_at timestamptz;

update public.phone_numbers
   set activation_mail_at = coalesce(activated_at, now())
 where status in ('active', 'released');

-- what the worker looks for (small: only rows still waiting for their mail)
create index number_bundles_decision_mail_idx on public.number_bundles (decided_at)
  where decision_mail_at is null and status in ('needs_changes', 'rejected');
create index phone_numbers_activation_mail_idx on public.phone_numbers (activated_at)
  where activation_mail_at is null and status = 'active';
