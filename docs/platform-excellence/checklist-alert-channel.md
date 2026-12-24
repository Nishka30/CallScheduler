# Checklist — Watchdog alert channel and test notification

> **An alert channel does not count as working until a human has received a real test notification.**
> Production logs `"email":false` today, so every incident is log-only (MON-1). **None of these steps has been done.**
> Test emails go **only** to an explicitly approved test recipient. Operational recipients receive nothing until
> phase C, which needs its own approval.

## Code state (deployed to the Watchdog on 2026-12-23, commit `8361a54`; startup log `"email":false`)

- **nodemailer upgraded 6.10.1 → 11.1.0.** This clears the nodemailer advisory: `npm audit --omit=dev` no longer lists it. The
  bundled types are used and `@types/nodemailer` has been removed. Node ≥ 20 is required; Render runs the Watchdog on
  **Node 26.15.1** (unpinned `engines >=20.11.0`, verified from its build log) — the full suite also passes on 26.15.1.
- **Bounded delivery.** Each send has connect 10 s, greeting 10 s, socket idle 20 s, and a **hard 30 s
  overall deadline** (`AbortSignal`). The transport is always closed. A send that is cancelled or fails is retried on the next
  cycle, so a rare **duplicate** is possible but a lost alert is not.
- **Real-library proof.** `watchdog/src/alerts/mailer.smtp.test.ts` runs the real nodemailer v11 against an in-process
  fake SMTP server on 127.0.0.1. It covers delivery, a server that never greets (fails in < 1.5 s), a stall
  mid-send (aborted at the deadline), and nothing listening. A mutation that removes the deadline is caught.
- **Approved-recipient test command.** `npm run alert:test` (dry run) or `npm run alert:test -- --send`.
  - Sends **one** `[TEST] … no action required` email, **only** to `ALERT_TEST_EMAIL_TO`.
  - Refuses (exit 2) if that variable is unset or is not exactly one address, if SMTP is not configured, or if it is
    the **same mailbox as any `ALERT_EMAIL_TO` entry** (B6, fixed 2026-12-23). Addresses are extracted from any format —
    bare, `Name <a@b>`, quoted names containing commas, `,`/`;`/newline lists, `mailto:` — and compared
    case-insensitively, ignoring `+tags` and a trailing domain dot. **Fail closed:** if any `ALERT_EMAIL_TO` entry
    cannot be read as exactly one address, nothing is sent. `ALERT_TEST_EMAIL_TO` may itself be `Name <a@b>`; the
    email goes to the bare address only.
  - Never logs a recipient address: the dry run logs a masked form (`j***@domain`), SMTP error text is redacted, and
    the mailer's success line records a recipient **count**.
  - Proof: `recipients.test.ts` (24), `testEmail.guard.test.ts` (84 — 12 operational formats × 6 test-recipient
    formats, fail-closed cases, no address in any refusal), and `sendTestEmail.cli.test.ts` (6), which runs the **real
    command** as a child process against a local fake SMTP server: every operational format exits 2 with **zero SMTP
    connections**; the approved case delivers exactly one message to the approved mailbox only; no address appears in
    the command's output. Mutants killed: raw comparison, no fail-closed, no `<…>` extraction, address in success log.
  - Exits 0 when sent and 1 when the send fails, and logs the elapsed ms and the error code. It never logs credentials.

## Prerequisites (owner)

- [ ] Choose an SMTP provider and a dedicated sending identity, e.g. `watchdog@<your-domain>`, with SPF/DKIM set up.
  Use a transactional email service. Do not use a personal mailbox password.
- [ ] Name the **approved test recipient**: one address, not an operational list.
- [ ] Name the **operational recipients** for phase C, including at least one address that is checked out of hours.
- [ ] The Watchdog runs on a paid instance type. Render restricts outbound SMTP ports on free instances, so phase B
  checks that egress works from Render.

## Phase A: local test (no Render change, optional)

From a trusted shell in `CallScheduler/watchdog`, after `npm ci && npm run build`, export these:

- the provider variables `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER` and `SMTP_PASSWORD`
- `ALERT_EMAIL_FROM`
- `ALERT_TEST_EMAIL_TO=<approved>`
- `CALLSCHEDULER_HEALTH_URL=https://example.invalid/health`, which only satisfies boot validation

Leave `ALERT_EMAIL_TO` unset. Then:

1. [ ] `npm run alert:test`. The dry run prints the recipient and subject.
2. [ ] `npm run alert:test -- --send` → exit 0 and `test email accepted by the SMTP server`.
3. [ ] The approved recipient confirms receipt (check spam). Record the time.

## Phase B: test from Render (the monitor stays log-only)

1. [ ] Watchdog → Environment: set `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` (`true` only for 465), `SMTP_USER`,
   `SMTP_PASSWORD`, `ALERT_EMAIL_FROM` and `ALERT_TEST_EMAIL_TO=<approved>`. Do **not** set `ALERT_EMAIL_TO` yet: without it,
   `smtpConfigured()` is false and the monitor keeps logging only. Save; this redeploys.
2. [ ] The startup log still shows `"email":false`. This is expected and proves that no operational email can go out.
3. [ ] In Render **Shell** on the Watchdog, run `npm run alert:test -- --send` from the service root. Expect exit 0.
4. [ ] The approved recipient confirms receipt. Record who received it and when. **MON-1 channel proof = this receipt.**

## Phase C: go live to operational recipients (needs separate owner approval)

1. [ ] Set `ALERT_EMAIL_TO=<operational recipients>` and leave `ALERT_ON_WARN=false`, because the paging policy comes with C1–C11.
   Save; this redeploys. The startup log now shows `"email":true`.
   **From this moment, any open incident is emailed to these recipients.** Check the dashboard first so you know what
   is currently open.
2. [ ] Optional, and only with approval: set `DEEP_REPORT_EMAIL=true`. A digest goes to the operational recipients on the first cycle
   after start (`lastDeepAt=0`) and then every 8 h. Each recipient confirms receipt.
3. [ ] Pass criteria: there is no `failed to send alert email` or `failed to send digest email` in the next 24 h.

## Rollback

- **Stop emailing:** delete `ALERT_EMAIL_TO` and save. The monitor returns to log-only and nothing else changes.
- **Code rollback:** redeploy the previous Watchdog commit (`81b7443`). Its nodemailer 6.10.1 has the advisory and it lacks the
  30 s deadline, so use it only as a last resort.
- **Remove secrets:** delete the `SMTP_*` variables. Rotate the SMTP password at the provider if it was ever exposed.
