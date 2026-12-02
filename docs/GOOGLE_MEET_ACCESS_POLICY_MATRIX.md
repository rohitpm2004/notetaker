# Google Meet Access-Policy Matrix

**References:**  
- Google Meet Host Controls: `https://support.google.com/meet/answer/9302870`  
- Google Workspace Knocking / Access Controls: `https://support.google.com/a/users/answer/11989526`  
- Local Policy Implementation: `server/src/services/botIdentityPolicy.ts`, `server/src/services/calendarEventClassifier.ts`, `bot-engine/src/bots/GoogleMeetBot.ts`

---

## Access Mode Behaviour & Bot Strategy

| Meeting Access Type | Uninvited Anonymous Guest (`GUEST_FIRST` / `GUEST_ONLY`) | Uninvited Signed-In Service Bot (`AUTHENTICATED_FIRST`) | Calendar-Invited Service Bot (`DEDICATED_ACCOUNT` + Invite) | Required Bot Action |
| :--- | :--- | :--- | :--- | :--- |
| **OPEN** (Anyone with the link) | Can enter directly or knock depending on host/anti-bot check | Joins directly or knocks depending on Workspace org rules | Enters cleanly as invited participant | Default to guest if permitted; verify direct `IN_MEETING` or `WAITING_FOR_HOST` |
| **TRUSTED** (Org members + invited guests) | Must knock if `"Anyone with the meeting link can ask to join"` is enabled; **auto-rejected** (`You can't join this video call`) if knocking is disabled or host absent | Must knock unless bot belongs to the same trusted Workspace domain | **Directly admitted / invited participant** without relying on anonymous guest knocking | Prefer organizer invitation via `POST /api/calendar/events/:eventId/invite-assistant` when write scope exists |
| **RESTRICTED** (Invited participants / host-admitted) | Auto-rejected when guest knocking is disabled (`GUEST_ACCESS_REJECTED` — no host notification sent) | Blocked or forced to wait unless explicitly added/invited by host | **Permitted to join** per event attendee list (respecting host waiting controls) | Require authenticated, calendar-invited Workspace bot; never retry loop |

---

## Operational Non-Bypass Invariants (Verified)
1. **Immediate Rejection Is Terminal for Guest Path:** `"You can't join this video call"` / `"No one can join a meeting unless invited"` triggers fast failure classification (`GUEST_ACCESS_REJECTED` / `AUTHENTICATION_REQUIRED`) — never waits `600s` (`GUEST_ADMISSION_TIMEOUT_SECONDS`) and never reloads repeatedly.
2. **Host Explicit Denial Stops All Attempts:** If a host clicks **Deny** (`ACCESS_DENIED`), fallback escalation is disabled to respect host authority.
3. **External Calendar Invitations Stay Read-Only:** If an employee lacks organizer rights or `calendar.events` write scope, Sampark Saathi does not mutate attendees and prompts the user to request organizer invitation.
