# Checklist — Retell API key rotation (zero-downtime, dual-key)

> The owner runs this checklist. The previously exposed key must be revoked. **No rotation step has been done.**
> **Status 2026-12-23 (re-reviewed against the live code):** the dual-key code is **live** on both services
> (CS `7f1968c`, Inbound `e71b95c`; startup logs show `previousKeyConfigured:false`), so step 1 is complete.
> **Whitespace rejection is LIVE** (deployed 2026-12-24: CS `e182dd4`, Inbound `128411a`; both booted, so today's key
> is clean). A key pasted with a space/newline now fails boot with a value-free message, and Render keeps the previous
> instance serving — fix the value and save again.
> **Prerequisites still open:** the new key (owner creates it in Retell, stores it only in the password manager) and
> explicit approval of the window.
> **Outbound calling is ON in production** (`RETELL_CALLING_ENABLED=true`; outbound is currently stopped upstream in
> Guided Boost). From step 5, any lead Guided Boost offers is dialled with the **new** key.
> **Rollback caution (DR-4):** from step 5 a Render *Rollback* restores the old deploy's environment, i.e. the old key
> only — follow §8a of the [deployment plan](deployment-and-rollback-plan.md) for safe rollback targets.

## How the key is used (verified in code and in the Retell docs)

| Service | Render var | Uses |
|---|---|---|
| CallScheduler | `RETELL_API_KEY` | Bearer auth to place outbound calls **and** HMAC verification of Retell webhooks (`/webhooks/retell`) and the booking tool (`/webhooks/retell/booking`) |
| InboundAICallAgent | `RETELL_API_KEY` | HMAC verification of Retell webhooks (`/webhooks/retell`) and agent tools (`/webhooks/retell/functions`). It makes no outbound Retell API calls. |

- Retell signs webhooks **only** with the API key that carries the **webhook badge**.
- Retell retries webhooks (up to 3 attempts), but it **does not retry tool calls**. A 401 on a tool call breaks a live
  conversation. Dual-key verification exists so that this cannot happen during a rotation.

## What the code does

| Variable | Meaning |
|---|---|
| `RETELL_API_KEY` | **Primary** key. It is always accepted for verification, and it is the only key CS uses for outbound API calls. |
| `RETELL_API_KEY_PREVIOUS` | **Old** key. It is accepted **only for signature verification** and **only until** the expiry below. Leave it unset outside a rotation. |
| `RETELL_API_KEY_PREVIOUS_UNTIL` | ISO-8601 time **with an offset** (e.g. `2027-01-06T00:00:00Z`). After this instant the old key stops verifying **without a restart**. |

Boot-time rules: the service **refuses to start** if any of these holds. The error names the variable but never prints a value.

- `_PREVIOUS` is set without `_UNTIL`, or `_UNTIL` is not ISO-8601 with `Z`/`±hh:mm`.
- `_UNTIL` is more than **14 days** in the future.
- `_PREVIOUS` equals `RETELL_API_KEY`, or `_PREVIOUS` is set without `RETELL_API_KEY`.

If a deploy fails these rules, Render keeps the previous instance serving. An **expired** window is **not** a boot error, so a later
restart is safe; the old key is just inactive.

Observability, value-free:

- Startup log `retellKeyRotation: { previousKeyConfigured, previousKeyActive, previousKeyUntil }`.
- Each request verified with the old key logs `WARN "retell signature verified with PREVIOUS api key"`, with
  `keySlot:"previous"` and `route` set to `webhook`, `booking_tool` (CS) or `webhook`, `tools` (Inbound).

Tests: CS `tests/retellKeyRotation.test.ts` (30) and `tests/retellKeyRotationRoute.test.ts` (2). Inbound
`src/services/retellKeyRotation.test.ts` (14) and `src/controllers/retellKeyRotation.controller.test.ts` (2). Mutation
checks killed in both repos: ignoring the old key, passing the unfiltered old key, and dropping the expiry.

## Procedure

1. [x] **Deploy the dual-key code** to CS and Inbound as part of the Phase 3 release (done 2026-12-23). Confirm the startup log
   shows `previousKeyConfigured:false`.
2. [ ] Find out **which key holds the webhook badge** today. It is assumed to be the exposed key.
3. [ ] Create a **new** API key in the Retell dashboard. Store it **only** in the password manager. Never put it in chat,
   tickets, repos or memory files.
4. [ ] Pick the expiry: **now + 3 days** is recommended (maximum 14 days), as UTC ISO, e.g. `2027-01-06T00:00:00Z`.
5. [ ] On **both** CS and Inbound in Render, make **one** env edit per service and save:
   - `RETELL_API_KEY` = **new** key
   - `RETELL_API_KEY_PREVIOUS` = **old** key
   - `RETELL_API_KEY_PREVIOUS_UNTIL` = the expiry from step 4

   Each save redeploys. The badge is still on the old key, so traffic now verifies through the **previous**
   slot. Expect the `PREVIOUS api key` WARN lines, and **no** 401s.
6. [ ] Verify that both deploys are `live` and that the startup log shows `previousKeyActive:true` with the expected
   `previousKeyUntil`. CS outbound auth now uses the new key. Check it with a read-only `list-agents` call from a trusted
   shell if needed. Note: `RETELL_CALLING_ENABLED` is **true** in production, so a lead offered by Guided Boost
   would be dialled with the new key from this point — rotate while outbound is paused upstream, or confirm with
   David that no offers are expected.
7. [ ] **Move the webhook badge** to the new key in Retell. Note the time.
8. [ ] Verify that new traffic verifies through the **primary** slot:
   - Run an owner test call (staged plan) or send a Retell test webhook.
   - The logs show `processed` and **no** `PREVIOUS api key` WARN for events after step 7.
   - Watch for **at least 1 hour**, and longer if any call that started before step 7 could still be running or retried.
9. [ ] **Remove the old key from the services.** On both services, delete `RETELL_API_KEY_PREVIOUS` **and**
   `RETELL_API_KEY_PREVIOUS_UNTIL`, then save (this redeploys). Confirm `previousKeyConfigured:false`. If you
   forget this step, the old key still stops verifying at `_UNTIL` automatically.
10. [ ] **Revoke or delete the old (exposed) key** in Retell.
11. [ ] Verify again: Inbound and CS webhooks return 2xx, there are no 401s in the logs, and CS outbound auth is OK.
12. [ ] Search the repos, docs, local notes and memory for the old key prefix, and purge it.
13. [ ] Record the rotation date.

## Rollback

| Failing step | Action |
|---|---|
| 5–6: boot refused | Render keeps the old instance. Fix the value format (`Z` offset, ≤14 days, keys differ) and save again. |
| 6: CS outbound auth fails with the new key | Set `RETELL_API_KEY` = old and remove `_PREVIOUS`/`_UNTIL`. The badge is still on the old key, so there is no gap. |
| 8: 401s after the badge move | Move the badge **back** to the old key. The old key still verifies until `_UNTIL`, so there is no gap. Investigate. |
| After step 10 | The old key is revoked, so there is **no rollback**. Fix forward with a new key and repeat from step 3. |

## Fallback (only if the dual-key code is NOT deployed)

Rotate in a quiet window: calling disabled and Retell active calls = 0. Move the badge, then **immediately** update
`RETELL_API_KEY` on both services. Accept a verification gap of about 2 minutes, during which webhook retries may cover the
webhooks but **tool calls on a live call would fail**.
