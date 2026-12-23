# End-to-End Business Correctness — Coverage

> Phase 3, 2026-12-23. Each journey must verify BOTH (a) what the agent/customer is told and (b) the backend
> record / CRM payload. Levels: **U** in-memory/mocked · **PG** real PostgreSQL · **chained** = one test drives the
> real webhook → tools → end-of-call delivery path. No real calls, CRM writes or customer contact.
> **Staging and production verification: NONE** (prohibited in this exercise); see the owner-coordinated
> staged test plan `InboundAICallAgent/docs/inbound-staged-test-plan.md`.

## Inbound

| Journey | Agent-facing | Backend | Status |
|---|---|---|---|
| New customer enquiry | lead captured, `outcome:'sent'`, lead id returned | inquiry SENT; lead adopted; GB payload; CRM note **content** (outcome, call id, summary, collected details, transcript); call record sent | **PASS (chained, PH)** `journeys.test.ts` |
| Existing guest | `recommended_flow:'existing_guest'` | lead resolved, no duplicate lead | PASS (U) |
| Existing booking | routes to the existing-booking flow; details withheld unless phone-verified; **spoken number never verifies** (SEC-1) | consultation guard persisted | PASS (U); BOOK-4 owner decision (a trip booking does not block a consultation) |
| Urgent issue | `escalated:true`; honest wording when uncertain | GB issue `urgency:'urgent'`, **brand PH**, escalation lifecycle | **PASS (chained, PH)** |
| Repeated issue | deduplicated; uncertain → "passed on, no need to repeat" | one POST; uncertain never re-sent (in-call or sweep) | PASS (U + PG, 7 concurrent retries → 0 POSTs) |
| Failed CRM delivery | caller always gets a safe response | note / call record / inquiry / issue retained and recovered by the sweeps (single-flight) | PASS (U + PG) |
| Booking confirmation | **consultant + local time** asserted (`Raine`, `9:30`) | CONFIRMED, appointment id, outcome BOOKED, note shows `Booking: CONFIRMED` + appointment | **PASS (chained, HW)** |
| Booking failure | never claims success; uncertain → "being confirmed, do not book again" | definite → retryable; uncertain → held (**no duplicate**); operator note | PASS (U + PG e2e: 8 concurrent → 1 POST) |
| Human escalation | reassuring reply asserted | GB `kind:'wants_consultant'`, brand PH, flag stored | **PASS (chained, PH)** |

**Brands.**
- Tested:
  - brand resolution for all four production numbers;
  - brand persistence;
  - **PH attribution on identify, inquiry, issue and the call record** (chained);
  - HW on booking;
  - both Retell config docs checked against the tool registry.
- Not tested:
  - live Retell agents (agent configuration is verified against docs, not the live agents);
  - TH/AH end-to-end;
  - PH on the booking path (booking calls carry no brand field, being lead-based).

## Outbound

| Journey | Status | Evidence |
|---|---|---|
| Lead ingestion (POLL + QUEUE) | PASS (U) | leadPolling, callerQueue.service, callerQueueBatch suites |
| Eligibility | PASS (U) | leadEligibility, callOrchestrator |
| Dispatch / no double-dial | PASS (U + **PG**) | claim CAS (mocked) + **8 concurrent attempts → 1 active (real PG)** |
| Retell call placement | PASS (U) | retellClient, placeCall (401/400/429/timeout/5xx; never retried) |
| Call-result webhook | PASS (U) | terminal no-downgrade, first-terminal-wins, out-of-order |
| CRM update (note + GB status report) | PASS (U) | callNoteDelivery, guidedBoostStatus, callerStatus.client |
| Appointment creation | PASS (U + **PG**) | bookingRace + **8 concurrent → 1 booking**; uncertain marker blocks re-book (real PG) |
| Failure & recovery | PASS (U) | stuck CALLING/PROCESSING, orphan reaper (flag OFF), retry sweeps, status backfill, finalization |
| Brands | **GAP** | no per-brand outbound behaviour is tested (only `LEAD_TEST_BRAND` parsing) |

## Remaining gaps (ranked by customer impact)

1. **Real `appointment_records` persistence under concurrency (outbound).** The real-PG booking test injects
   `findExistingAppointment` and `book`, so the lock is real but persistence is mocked.
2. **Outbound lease CASes on real PG.** The lead claim, finalization and status-report leases are tested
   against mocked Prisma only.
3. **Outbound brand coverage**, and **TH/AH** end to end.
4. **Inquiry redelivery after a timeout.** It relies on Guided Boost's 30-minute dedup to avoid a duplicate
   lead; there's no test against the real Guided Boost.
5. **TEST-2:** pre-existing conditional assertions in older inbound tests (new tests are strict).

## Verification levels

| Level | Done |
|---|---|
| Local unit/integration | ✓ (1,405 tests) |
| Local real-database (disposable PG17) | ✓ (27 tests) |
| Cross-service contract | ✓ (shared fixture, both sides) |
| Staging | ✗ (no staging environment; owner-coordinated plan exists) |
| Production | ✗ (prohibited; read-only observation of config and logs only) |
