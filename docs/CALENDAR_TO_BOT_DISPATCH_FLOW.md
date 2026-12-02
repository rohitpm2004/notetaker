# Calendar-to-Bot Dispatch Flow

**Last Updated:** 2026-12-01

---

## 1. Sync & Preference Classification

1. Employee logs in once via Google OAuth (`server/src/services/authService.ts`).
2. `CalendarConnection.autoJoinEnabled` defaults strictly to **`false`** until explicitly enabled by the employee.
3. `CalendarEventClassifier.classifyEvent()` filters events by:
   - Cancelled / all-day / user declined checks
   - Supported platforms (`GOOGLE_MEET`, `ZOOM`, `MS_TEAMS`)
   - Private/confidential visibility & excluded personal keywords
   - `joinScope` (`ALL | ORGANIZED_BY_ME | INVITED_ONLY`)
   - `audienceScope` (`ALL | INTERNAL_ONLY | EXTERNAL_ONLY`)
   - `recurringPolicy` (`ALL_INSTANCES | SKIP_RECURRING`)
   - Per-event and series overrides (`AUTO | FORCE_JOIN | SKIP`) stored in `calendar_events`.

---

## 2. Multi-Employee Deduplication & Dispatch (`CalendarAutoDispatcher`)

1. Scans upcoming confirmed events (`24h` lookahead when `RECALL` is active to satisfy `join_at > 10m`; `30m` for `SELF_HOSTED`).
2. Computes `dedupKey`:
   - `ical:${orgId}:${googleIcalUid}` when available, else `url:${orgId}:${canonicalizeMeetingUrl(url)}:${bucket10m}`.
3. Queries `db.findActiveSessionByDedupKey(dedupKey)` + canonical URL fallback:
   - If found, links employee's `calendar_event` and inserts a row into `calendar_event_subscribers` (**zero duplicate bots**).
   - Otherwise selects provider (`ProviderRegistry.resolveForOrg()`) + identity policy (`selectJoinIdentityPolicy`) and creates a durable `MeetingSession` + `DISPATCH` job.
4. `CalendarSyncService` propagates calendar event **reschedules** and **cancellations** to `provider.updateScheduledBot()` / `provider.cancelBot()`.
5. Organizer invitation (`POST /api/calendar/events/:eventId/invite-assistant`) requests `calendar.events` write scope incrementally **only** when `organizer.self === true` and preserves all existing attendees.
