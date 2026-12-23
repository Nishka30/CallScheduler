# Checklist — Controlled staging verification

> There is **no staging environment today**. Two options below; both require your approval. Never call real
> customers, never write test data into real customer CRM records, never enable unrestricted calling.
> Builds on `InboundAICallAgent/docs/inbound-staged-test-plan.md`.

## Prerequisites (A11)

- [ ] **Guided Boost test identity:** a dedicated test brand (CS already supports `LEAD_TEST_BRAND`) or test
  leads/persons that operators know to ignore, plus written agreement from the Guided Boost owner. Without
  this, CRM-writing journeys (inquiry, issue, booking, notes) **cannot** be staged safely.
- [ ] **Test phone numbers** owned by your team: one known to GB as a test guest; one unknown.
- [ ] **Retell:** a test agent or test number bound to the staging/production inbound service. No publishing
  of the live agents.

## Mandatory safeguards: real staff must never be notified (DR-6, DR-7)

Guided Boost decides **who** a booking or a new lead goes to: team booking uses owner-first/rotation server-side, and
new leads go through its assignment and automation rules. Cancelling or deleting afterwards does **not** retract a
calendar invitation or email already sent. So these safeguards are **preconditions**, not clean-up:

- [ ] **SG-1 — Test guest owner.** The existing test guest's assigned owner/agent email is an **internal inbox you
  control**. Verify it in Guided Boost before the first call. This covers issues, urgent escalations and lead notes (S10, S10b).
- [ ] **SG-2 — Test consultant (booking, DR-6).** The Guided Boost owner provides a **test consultant/calendar** and
  confirms **in writing** that team bookings for the test lead can be assigned **only** to it (no rotation to real
  consultants), with notifications going only to internal addresses.
- [ ] **SG-3 — New-lead routing (DR-7).** The Guided Boost owner provides a **test brand**, or an assignment rule, that
  routes leads created from the test identities to an **internal owner** with automations and guest emails **off**, confirmed
  **in writing**.
- [ ] **SG-4 — Stop rule.** If any call creates a booking or a lead outside these safeguards (for example `submit_inquiry`
  returns `created: true` when an existing lead was expected), **stop the session**, record the Retell `call_id`, and
  tell the Guided Boost owner immediately so they can intercept any notification.

**Until SG-2 is confirmed, S11 is EXCLUDED. Until SG-3 is confirmed, S9 is EXCLUDED.** Excluded scenarios are not run,
even partly.

## Option A — Separate staging stack (preferred for repeatability)

1. [ ] Neon: create a branch `staging` from `production`, with **schema only** if the console offers it;
   otherwise a data copy that is then scrubbed of PII.
2. [ ] Render: staging copies of CS and Inbound (and optionally the Watchdog) on the Phase 3 commit, with
   `DATABASE_URL` → the staging branch and GB credentials scoped to the **test brand**.
3. [ ] Retell: a test agent → staging webhook URL.
4. [ ] Run S9–S12 below. Then delete or suspend the staging services.

## Option B — Staged verification in production (after G6)

Inbound only, using the test identities above, following the existing staged test plan.

## Test cases (each records: agent wording · DB rows · GB records)

| # | Case | Expected |
|---|---|---|
| S9 | New enquiry from the **unknown** test number — **EXCLUDED until SG-3** (DR-7: creates a new lead) | lead created on the test brand **only**; inquiry SENT; one CRM note; one call record |
| S10 | Existing test guest logs an issue, then repeats it (requires SG-1) | one GB issue; repeat answered "already flagged"; ledger `sent` |
| S10b | Urgent issue (requires SG-1; sends a real escalation email to the internal inbox) | `urgency: urgent` reaches GB; agent wording honest |
| S11 | Book a consultation on a **test lead**; then ask to book again — **EXCLUDED until SG-2** (DR-6: notifies a consultant) | confirmed with the **test** consultant + time; second → `already_booked`; exactly one appointment in GB |
| S12 | From the **unknown** number, say the **known** test number | identified at most; **no** trip/payment details read out |
| S13 | Kill nothing — just observe the Watchdog during the test | `inbound_health` ok; no incidents |
| S14 | (CS, only if outbound calling is separately approved) one dial to a team test number with the test brand | one call record; no double dial |

## Exit criteria

- [ ] All cases pass with evidence (screenshots or log excerpts with call ids, never PII in tickets).
- [ ] GB owner confirms no stray records outside the test identities, **and no notification reached a real consultant or
  salesperson**.
- [ ] Any excluded scenario (S9 / S11) is listed as "not run" with its reason (DR-7 / DR-6).
- [ ] Staging resources removed, or explicitly kept.
