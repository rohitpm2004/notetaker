# Meeting Admission Policy

**Last Updated:** 2026-12-01

---

## 1. Strict Guest Fallback Rule

- `org_policies.allow_guest_fallback` defaults strictly to **`false`**.
- Sampark Saathi **never** silently downgrades a `DEDICATED_ACCOUNT` booking to anonymous guest mode if a bot lease or credentials are unavailable. Instead, the scheduler transitions the session cleanly to **`AUTHENTICATION_REQUIRED`**.
- When an Org Admin explicitly enables `allow_guest_fallback = true`, guest mode runs transparently as `GUEST_BEST_EFFORT` (e.g., `"Rohith's Assistant"`), without browser stealth spoofing or proxy evasion.

---

## 2. Google Meet Access Matrix

| Access Type | Bot Requirement | Expected Behavior |
| :--- | :--- | :--- |
| **OPEN** | Guest (if org allows) or Authenticated Bot | Joins directly or knocks once |
| **TRUSTED** | Authenticated bot in host domain or invited | Auto-joins for same domain; otherwise waits in lobby |
| **RESTRICTED** | Authenticated bot explicitly invited on Calendar event | Admissible if organizer/group invite exists (`INVITED`); otherwise `AUTHENTICATION_REQUIRED` / lobby |
| **WAITING ROOM** | Any external bot | Moves to `WAITING_FOR_ADMISSION`; UI shows `"Sampark Saathi Assistant is waiting for the meeting host to admit it."` |
| **ORGANIZATION_ONLY** | Host Workspace policy blocks external accounts | Transitions to `ORGANIZATION_POLICY_BLOCKED` with explicit reason; does not infinitely retry |

---

## 3. Normalized State Transitions (`server/src/services/stateMachine.ts`)

`SCHEDULED -> QUEUED -> PREPARING -> JOINING -> WAITING_FOR_ADMISSION -> ADMITTED -> RECORDING -> FINALIZING -> PROCESSING -> COMPLETED`

Non-admissible terminals (retryable via explicit user/admin retry -> `QUEUED`):
- `AUTHENTICATION_REQUIRED`
- `ACCESS_DENIED`
- `ORGANIZATION_POLICY_BLOCKED`
- `ADMISSION_TIMEOUT`
- `JOIN_FAILED`
