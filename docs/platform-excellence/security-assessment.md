# Security Assessment

> Phase 3, 2026-12-23. Practical, code-level assessment of all three services plus production configuration
> (read-only). IDs refer to [findings-register.md](findings-register.md). **No credentials were read, rotated or
> exposed**; Render env inspection returns names only.

## Summary

| Severity | Found | Fixed locally | Proposed (owner) | Deferred |
|---|---|---|---|---|
| HIGH | 4 (SEC-1, SEC-2, SEC-3, DEP-1 body-parser) | **4** | 0 | 0 |
| MED | 3 (SEC-4, SEC-5, SEC-6) | 1 | 2 | 0 |
| LOW | 5 (SEC-7..10, rest of DEP-1) | 0 | 4 | DEP-1 majors |

## 1. The headline issue: trusting the model's arguments (SEC-1/2/3 — FIXED)

An LLM agent's tool arguments are attacker-influenced input: a caller can talk the agent into passing any
phone number or lead id. Three inbound tools trusted them.

| ID | Attack | Impact | Fix |
|---|---|---|---|
| SEC-1 | Caller says *"my number is +1 415 555 0199"*; the agent passes it as `phone_number` | Guided Boost judges `verified_by_phone` against the number **we send**, so the impostor became "verified" and received the victim's **trip, payment and consultation details** | only the **telecom caller id** (server-side, from Retell) can verify; spoken numbers identify but never verify |
| SEC-2 | Agent passes another customer's `lead_id` to `get_lead` | cross-customer read (name, destination, status, sales agent, person key) | tools act only on the lead the server resolved for this call |
| SEC-3 | Same for `add_call_note` / `update_lead` | cross-customer **write** (non-idempotent note) | same scoping |

Regression suite: `src/services/toolTrustBoundary.test.ts`, 11 tests. Mutation-checked: removing either
guard fails the suite. All pre-existing identify/lead tests pass unchanged, so legitimate behaviour is
preserved.

## 2. Authentication & webhook verification — sound

- **Retell webhooks and tool calls** (both services) are verified correctly:
  - the HMAC-SHA256 is computed over the **raw body**;
  - `timingSafeEqual` with a length guard;
  - a ±5-minute replay window;
  - fails closed (503 when the key is unset, 401 when the signature is bad).
- **CS bearer APIs** (`/api/calls`, `/api/leads/...`) and **ops endpoints** (`x-ops-metrics-key`) use
  constant-time compares and fail closed. Their inputs are zod-validated with bounded limits.
- **Watchdog dashboard:** Basic auth with constant-time compare; returns 404 when unconfigured. It has **no
  lockout or rate limit** (SEC-6).

## 3. Data exposure

- **Logs:** pino redaction covers auth/signature/api-key headers and phone/email keys. Request bodies,
  transcripts and secrets are never logged (both services verified). Phones are masked.
- **Unauthenticated endpoints:**
  - CS `/health/worker` returned `lastError`. **Fixed (SEC-4).**
  - Inbound `/health/ready` reveals which secrets are configured. Proposed (SEC-10).
- **Unverified callers (SEC-5, PROPOSED, owner decision).** A caller identified only by a spoken email or
  number:
  - hears their record's name, owner and a routing hint that reveals whether a booking exists;
  - has the record's lead adopted for the rest of the call.

  Closing this requires a coordinated change to the live Retell agent prompts (not publishable in this
  exercise).

## 4. Injection, SSRF, outbound requests — sound

- No string-built SQL anywhere: Prisma tagged templates in CS; parameterised `pg` with whitelisted column
  maps in Inbound.
- All outbound hosts come from env and must be `https://`; path segments are `encodeURIComponent`-ed. Every
  request sets a timeout and `redirect: 'error'`. **No SSRF vector found.**

## 5. Abuse prevention (SEC-6, PROPOSED)

There is no rate limiting in any service, and no `server.requestTimeout`/`headersTimeout`. Mitigations in
place: HMAC-gated webhooks, bounded body sizes (100–200 KB), constant-time secret compares, and long random
keys (brute force is impractical). Recommended:
- per-IP limits on the dashboard and the bearer/ops APIs;
- explicit server timeouts;
- a lockout on dashboard auth failures.

## 6. Database access

- **Least privilege** is not verifiable here: the connection role is in the secret URL. Both services use a
  single application role for migrations and runtime. Recommend separate migrator/runtime roles.
- **Inbound TLS** encrypts but does not verify the server certificate (SEC-8).

## 7. Dependencies (DEP-1)

| Package | Service | Severity | Reachable? | Action |
|---|---|---|---|---|
| body-parser ≤2.3.0 | CS | high | **yes**: webhook raw parsers inflate compressed bodies before the signature check | **upgraded → 2.4.0** |
| qs ≤6.16.0 | CS | moderate | no (`stringify` comma format unused) | upgraded → 6.17.2 |
| prisma / @prisma/config / effect / deepmerge-ts | CS | high | CLI config loading only, never the server process | DEFERRED (Prisma major) |
| zod <4.6.6 | all | high | bounded by body limits | DEFERRED (zod 4 migration) |
| nodemailer ≤10.1.3 | Watchdog | high | no: fixed recipients, SMTP not configured | DEFERRED (major); **upgrade before enabling SMTP (MON-1)** |

The CI gate blocks on **critical** advisories and reports high ones (`.github/workflows/ci.yml`).

## 8. Approval required (not done)

- Rotate the previously exposed Retell API key (standing item).
- SEC-5 prompt and response changes.
- Rate limits.
- DB role split.
- TLS `verify-full`.
- The nodemailer major upgrade *before* SMTP is configured.
