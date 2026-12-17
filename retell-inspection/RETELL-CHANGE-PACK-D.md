# Retell Travel Call Agent — Change Pack D (conversation quality: identity, callback/escalation, language, voicemail/screening)

**Agent:** Travel Call Agent `agent_e3152e8046a938387ba7a52cc1` · **Flow:** `conversation_flow_68e14abb3d41` · **Booking backend:** `caller.redpandatours.com/webhooks/retell/booking` (this CallScheduler service).

> Nothing in Retell has been changed. This is a review-only proposal plus the local code/tests already implemented in this repo. It is additive to **[`RETELL-CHANGE-PACK.md`](./RETELL-CHANGE-PACK.md)** (the P1–P5 booking/speech pack), which stays valid. The complete copy-paste prompt that includes everything here is **[`global-prompt-REVISED-v2.txt`](./global-prompt-REVISED-v2.txt)**.

---

## 0. Why this pack exists

The first change pack was built from the Nov 16 booking-failure call and fixed: `meeting_type` collection (P1), no-premature-booking (P3), date/availability discovery (P2/P5), and robotic/repetitive speech + interruption sensitivity (P4). Those cover David's feedback items **#2 (intros/turn-taking), #5 (destination grounding), #6 (date/time discovery), #7 (meeting_type), #8 (no premature booking)**.

This pack closes the **four remaining** items from David's feedback that the first pack did not address:

| # | David's item | Status before pack D | What pack D adds |
|---|---|---|---|
| **#1** | Honest, natural AI identity | Welcome Node said *"this is a travel consultant calling"* — implies a human | Honest AI-identity disclosure + "are you a robot/AI?" handling (prompt + Welcome Node text) |
| **#3** | First-class callback & human escalation via **verified** CRM capabilities | Prompt told the agent *not* to promise callbacks and to just end the call | Verified callback capture + escalation + DNC, using only capabilities that exist |
| **#4** | Language-barrier handling | Not addressed at all | Language section (continue in-language if able; otherwise capture + consultant follow-up) |
| **#9** | Voicemail / answering-machine / screening | Only tool-error & availability paths handled | Voicemail + IVR agent settings (verified) + prompt guidance + a local outcome-mapping fix |

---

## 1. Verified capabilities (checked against Retell docs, 2026-12-17)

These are the real mechanisms the design relies on — nothing invented. Sources: Retell docs `build/do-not-call`, `build/handle-voicemail`, `api-references/update-agent`, `reliability/debug-call-disconnect`.

| Need | Verified mechanism | Where it is configured | Resulting `disconnection_reason` |
|---|---|---|---|
| Stop-calling / DNC | **Built-in DNC detection**: agent recognizes "stop calling" in any language, confirms once, ends the call, and **sets `do_not_call: true` on the contact** | Agent setting `enable_dnc_detection: true` | `user_requested_dnc` |
| Voicemail reached | **Voicemail detection** in the first 3 min; action = hang up or leave a static message | Agent setting `voicemail_option` | `voicemail_reached` |
| Automated menu / screening (IVR) | **IVR hangup** detection in the first 3 min | Agent setting `ivr_option: { action: { type: "hangup" } }` | `ivr_reached` |
| Human handoff (live) | **Call transfer** to a configured number/agent | A transfer node / transfer tool in the flow (requires a destination) | `call_transfer` |
| Callback requested | Captured in the **call transcript + summary**, delivered to the CRM as a call note for **every** terminal outcome; the lead is flagged when the provider reports it | Conversation (prompt) + existing webhook → CRM note + GB final status | `user_requested_callback` *(if the agent emits it — see §3, note)* |

**Honesty constraint that shaped the callback design:** there is **no** documented `enable_callback_detection` agent toggle and **no** structured callback-time field in Guided Boost that we could confirm. So the agent must **not** promise a guaranteed callback time or slot. What it *can* truthfully do — and what the backend already supports — is **capture** the callback request and preferred time into the call record/summary that is delivered to the travel team, and the call is flagged (`callback_requested`) when the provider marks it. The prompt is written to that exact boundary.

---

## 2. Agent-level settings to apply in the Retell dashboard (no flow edit)

Open the **Travel Call Agent** (`agent_e3152e8046a938387ba7a52cc1`) → settings. These are reversible and independent of the flow.

1. **DNC detection** — turn **on** "Do Not Call detection" (API: `enable_dnc_detection: true`).
   - Effect: any-language stop-calling requests are confirmed once and end the call with `user_requested_dnc`, and `do_not_call` is set on the contact.
   - ⚠️ The flow already has a **"Do Not Contact Closing"** node (`node-1791905720835`). With built-in detection on, Retell handles DNC as a global behavior. Keep the closing node as a safety net, but verify in a test call that DNC is confirmed **once**, not twice. If you see double-handling, prefer the built-in detection and let the node only render the closing line.
2. **Voicemail** — set **voicemail detection**.
   - Recommended default: **hang up** on voicemail — `voicemail_option: { action: { type: "hangup" } }`. The lead becomes `voicemail` in Guided Boost and can be retried.
   - Optional (only if the brand wants a message left): `voicemail_option: { action: { type: "static_text", text: "Hi, this is <Brand>'s travel assistant following up on your travel enquiry. We'll try you again, or you can reply to our message to arrange a time. Thank you!" } }`. Keep it honest and short; never state a booking or sensitive detail.
3. **IVR hangup** — turn **on** "IVR Hangup" (API: `ivr_option: { action: { type: "hangup" } }`). Reaching an automated menu ends the call with `ivr_reached`; the backend now maps that to a no-answer-style outcome (see §4).
4. **Interruption sensitivity** — as already recommended in the base pack: lower from `0.9` to ~`0.6–0.7` (helps turn-taking, David #2).
5. **Language** — if the brand expects non-English callers, confirm the agent's language configuration supports them (a multilingual agent, or the appropriate per-agent language). The prompt's LANGUAGE section handles the conversation, but the agent/voice must actually be able to speak the language for in-language handling to work; otherwise it falls back to the capture-and-follow-up path.

> API reference: these fields are on `POST/PATCH .../update-agent` (`enable_dnc_detection`, `voicemail_option`, `ivr_option`, `interruption_sensitivity`). The dashboard toggles write the same fields.

---

## 3. Global prompt — the four new/changed sections

The full prompt is **[`global-prompt-REVISED-v2.txt`](./global-prompt-REVISED-v2.txt)** (it is `global-prompt-REVISED.txt` plus the edits below; all existing business rules preserved). Paste that whole file into the agent's global prompt, or apply these surgical edits:

| Edit | Where | Add / Modify | What changed |
|---|---|---|---|
| D-R1 | New top-level section after PRIMARY OBJECTIVES | **Add** | **"AI IDENTITY — HONEST AND NATURAL"**: never pretend to be human; identify as the brand's AI/virtual assistant; answer "are you a robot/AI/real person?" truthfully and briefly, then continue; no invented human name, feelings, or personal travel stories; honest *and* warm. (David #1) |
| D-R2 | §1 Welcome Node example | **Modify** | Greeting changed from *"this is a travel consultant calling from [Brand]"* to *"this is the AI travel assistant from [Brand]… to set up a quick chat with one of our travel consultants"*; added a rule that the Welcome Node must identify the caller honestly as the AI assistant, not as a human consultant. (David #1) |
| D-R3 | §8 "CUSTOMER IS BUSY" → **"CUSTOMER IS BUSY OR WANTS A CALLBACK"** | **Modify** | First-class callback: offer a better time, capture a preferred day/time, repeat it back, and pass it to the team — **without** promising an exact callback time or guaranteed slot. (David #3) |
| D-R4 | §8 "CUSTOMER ASKS FOR A HUMAN" → **"… / WANTS TO ESCALATE"** | **Modify** | Honest escalation: a human consultant is always the next step; schedule the earliest consultation or capture a callback; offer a live transfer **only if** a transfer path is configured — otherwise do not claim to put them through. (David #3) |
| D-R5 | §8 "CUSTOMER WANTS TO STOP RECEIVING CALLS (DO NOT CALL)" | **Modify** | Matches built-in DNC detection: confirm once, acknowledge, flag; busy/callback/not-interested are explicitly **not** DNC. (David #3) |
| D-R6 | §8 new **"LANGUAGE AND COMMUNICATION BARRIERS"** | **Add** | Don't fake understanding; continue in-language if able; otherwise acknowledge, capture the preferred language, and arrange consultant follow-up; one short clarifying question for minor gaps; stay patient. (David #4) |
| D-R7 | §8 new **"VOICEMAIL, ANSWERING MACHINES, AND CALL SCREENING"** | **Add** | Don't pitch a machine; follow configured voicemail/IVR behavior; if a gatekeeper screens, identify honestly and ask for the customer without disclosing details or pitching. (David #9) |
| D-R8 | §7 Privacy & tool usage | **Modify** | Replaced "do not promise callbacks" with the precise rule: no promise of a specific callback time/slot, **but** you may say the request and preferred time will be passed to the team (that is recorded and flagged). |
| D-R9 | FINAL OPERATING PRINCIPLES | **Modify** | Added honest-identity, in-language conversation, and honest callback/escalation/DNC to the top of the priorities list; renumbered. |

> **Note on `user_requested_callback`:** this is a real Retell `disconnection_reason` and the backend already maps it to Guided Boost `callback_requested`. We could not confirm a documented agent toggle that makes the agent emit it, so the prompt does not rely on it firing automatically — the callback request is captured in the call note/summary regardless. If, in live testing, callback requests do **not** surface as `user_requested_callback`, that is expected and not a regression: the request is still delivered to the team via the CRM call note. If Retell support confirms a callback-detection setting, enable it to also get the structured outcome.

---

## 4. Local code change (implemented + tested in this repo)

One genuine backend gap supports David #9. An IVR/screening hang-up (`ivr_reached`) previously fell through to `UNKNOWN`, which Guided Boost reports as `reached_no_booking` — i.e., as if a human had been reached and simply didn't book. That misrepresents a screening system.

**Changed (committed as a separate change, no migration, no live effect):**

- [`src/integrations/retell/outcomeMap.ts`](../src/integrations/retell/outcomeMap.ts) — `ivr_reached` → `CallOutcome.NOT_REACHED` (the human was never reached; same business outcome as no-answer/busy). Conservative default of `UNKNOWN` for everything else is unchanged.
- [`src/services/guidedBoostStatus.service.ts`](../src/services/guidedBoostStatus.service.ts) — a `NOT_REACHED` outcome on a telephony-`ended` (COMPLETED) call now reports as `no_answer` (reason: "reached automated screening (IVR)") instead of `reached_no_booking`. Positioned **after** the telephony-status checks, so `dial_no_answer`/`dial_busy` (which already carry NO_ANSWER/BUSY status, incl. busy's reason) are untouched — only IVR reaches this branch.
- Tests: [`tests/retellOutcomeMap.test.ts`](../tests/retellOutcomeMap.test.ts) (ivr_reached → NOT_REACHED) and [`tests/guidedBoostStatus.service.test.ts`](../tests/guidedBoostStatus.service.test.ts) (IVR/NOT_REACHED+COMPLETED → `no_answer`).

No other backend change is required: `meeting_type` validation, callback/voicemail/DNC → Guided Boost status mapping, and the CRM call note for every outcome already exist.

---

## 5. Exact implementation order (safe, reversible)

1. **Agent settings (§2):** enable DNC detection; set voicemail (hangup, or static message); enable IVR hangup; confirm interruption sensitivity ~0.7; confirm language config. *(Smallest, reversible, immediately improves outcomes.)*
2. **Global prompt:** paste **[`global-prompt-REVISED-v2.txt`](./global-prompt-REVISED-v2.txt)** (supersedes `global-prompt-REVISED.txt`; includes the base pack's P1–P5 edits + this pack's identity/callback/language/voicemail sections).
3. **Welcome Node (`start-node-1791903579650`):** update the greeting to the honest AI-assistant wording (D-R2). This is the static greeting field on the node.
4. **Flow nodes:** apply the base pack's node edits (meeting_type collection, booking success-edge, retry path, availability re-check) if not already applied.
5. **(If a live human handoff is wanted)** add a transfer node/number; only then does the prompt's "offer to put you through" branch apply.
6. **Save the flow.** Leave `is_published` as-is unless you intend to publish.
7. **Test (§6).**

Each step is independently revertible; no node is deleted.

---

## 6. Test checklist (live staging — outbound test calls to your own number)

Identity & language (inspect transcript):
- [ ] **AI identity in the opening:** the agent introduces itself as the brand's AI/virtual assistant, not as "a travel consultant".
- [ ] **"Are you a robot / real person / AI?"** → honest, brief answer, then continues naturally; no claim to be human.
- [ ] **Non-English caller:** if the agent/voice supports the language, it continues in-language; otherwise it acknowledges, captures the preferred language, and arranges follow-up — it never fakes understanding.

Callback & escalation:
- [ ] **"Call me back later / I'm busy":** agent captures a preferred time, repeats it back, does **not** promise an exact callback time; call note carries the request.
- [ ] **"I want to speak to a human":** agent frames the consultation as the human step and schedules it, or captures a callback; only offers a live transfer if one is configured.
- [ ] **"Stop calling me" (try in another language too):** confirmed once, acknowledged, ends with `user_requested_dnc`; `do_not_call` set; Guided Boost status `do_not_call`. No double-confirmation with the closing node.

Voicemail / screening (use a number that goes to voicemail / an IVR):
- [ ] **Voicemail:** agent does not hold a full conversation with the machine; ends `voicemail_reached`; Guided Boost status `voicemail` (or leaves the configured short honest message).
- [ ] **IVR / automated menu:** ends `ivr_reached`; backend reports `no_answer` (reason "reached automated screening (IVR)"), **not** `reached_no_booking`.
- [ ] **Gatekeeper answers:** agent identifies honestly, asks for the customer, discloses no qualification details.

Regression (base pack still holds):
- [ ] Happy-path booking with `meeting_type`; no false "confirmed"; `starts_at` integrity; one availability call per date; earliest/range queries; no repeated "No problem" / "I'm checking".

---

## 7. What is implemented vs. what needs live staging

**Implemented locally (code + tests green in this repo):**
- `ivr_reached` → `NOT_REACHED` → Guided Boost `no_answer` (outcomeMap + guidedBoostStatus + tests).
- Complete revised prompt **v2** with all four gap areas (local artifact).
- This change pack with exact, verified manual-apply steps.

**Requires live staging validation (cannot be verified from code — no live Retell/CRM changes were made):**
- All agent settings in §2 (DNC/voicemail/IVR/interruption/language) — dashboard/API.
- Welcome Node + flow node edits — flow editor.
- Whether `user_requested_callback` is emitted by the agent (see §3 note); the callback **capture** path works regardless.
- Whether a live human transfer is wanted/configured (none assumed).
- End-to-end conversation behavior of the prompt (identity, language, screening) — only a real call exercises it.
