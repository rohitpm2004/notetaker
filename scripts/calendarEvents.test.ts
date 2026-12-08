import assert from 'node:assert/strict';
import {
  filterAndPaginateCalendarEvents,
  findLinkedMeetingForEvent,
} from '../client/src/lib/calendarEvents.ts';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const sampleEvents = [
  { id: 'past-old', scheduledStartAt: new Date(NOW - 45 * DAY).toISOString(), scheduledEndAt: new Date(NOW - 45 * DAY + 3600_000).toISOString(), meetingUrl: 'https://meet.google.com/old-call-111' },
  { id: 'past-recent', scheduledStartAt: new Date(NOW - 2 * DAY).toISOString(), scheduledEndAt: new Date(NOW - 2 * DAY + 3600_000).toISOString(), meetingUrl: 'https://meet.google.com/rec-call-222?authuser=0' },
  { id: 'live-now', scheduledStartAt: new Date(NOW - 10 * 60_000).toISOString(), scheduledEndAt: new Date(NOW + 50 * 60_000).toISOString(), meetingUrl: 'https://meet.google.com/live-now-333' },
  { id: 'future-5d', scheduledStartAt: new Date(NOW + 5 * DAY).toISOString(), scheduledEndAt: new Date(NOW + 5 * DAY + 3600_000).toISOString(), meetingUrl: 'https://meet.google.com/fut-call-444' },
  { id: 'future-20d', scheduledStartAt: new Date(NOW + 20 * DAY).toISOString(), scheduledEndAt: new Date(NOW + 20 * DAY + 3600_000).toISOString(), meetingUrl: 'https://meet.google.com/fut-call-555' },
  { id: 'future-95d', scheduledStartAt: new Date(NOW + 95 * DAY).toISOString(), scheduledEndAt: new Date(NOW + 95 * DAY + 3600_000).toISOString(), meetingUrl: 'https://meet.google.com/fut-call-666' },
];

// 1. Future tab puts live + soonest upcoming first and excludes past calls
const futureAll = filterAndPaginateCalendarEvents(sampleEvents, {
  tab: 'future',
  windowFilter: 'all',
  page: 1,
  pageSize: 10,
  nowMs: NOW,
});
assert.equal(futureAll.futureCount, 4);
assert.equal(futureAll.pastCount, 2);
assert.deepEqual(
  futureAll.pageItems.map((e) => e.id),
  ['live-now', 'future-5d', 'future-20d', 'future-95d']
);

// 2. Future tab 10-day slot filter keeps live-now and future-5d only
const future10d = filterAndPaginateCalendarEvents(sampleEvents, {
  tab: 'future',
  windowFilter: '10d',
  page: 1,
  pageSize: 10,
  nowMs: NOW,
});
assert.deepEqual(
  future10d.pageItems.map((e) => e.id),
  ['live-now', 'future-5d']
);

// 3. Past tab sorts latest past calls first (newest -> oldest) and supports 10-day window
const pastAll = filterAndPaginateCalendarEvents(sampleEvents, {
  tab: 'past',
  windowFilter: 'all',
  page: 1,
  pageSize: 10,
  nowMs: NOW,
});
assert.deepEqual(
  pastAll.pageItems.map((e) => e.id),
  ['past-recent', 'past-old']
);

const past10d = filterAndPaginateCalendarEvents(sampleEvents, {
  tab: 'past',
  windowFilter: '10d',
  page: 1,
  pageSize: 10,
  nowMs: NOW,
});
assert.deepEqual(
  past10d.pageItems.map((e) => e.id),
  ['past-recent']
);

// 4. Pagination splits 25 future events across 3 pages cleanly and clamps out-of-range page numbers
const manyFuture = Array.from({ length: 25 }, (_, i) => ({
  id: `fut-${i + 1}`,
  scheduledStartAt: new Date(NOW + (i + 1) * DAY).toISOString(),
  scheduledEndAt: new Date(NOW + (i + 1) * DAY + 3600_000).toISOString(),
}));
const page2 = filterAndPaginateCalendarEvents(manyFuture, {
  tab: 'future',
  windowFilter: 'all',
  page: 2,
  pageSize: 10,
  nowMs: NOW,
});
assert.equal(page2.totalPages, 3);
assert.equal(page2.currentPage, 2);
assert.equal(page2.pageItems.length, 10);
assert.equal(page2.pageItems[0].id, 'fut-11');

const clampedPage = filterAndPaginateCalendarEvents(manyFuture, {
  tab: 'future',
  windowFilter: 'all',
  page: 99,
  pageSize: 10,
  nowMs: NOW,
});
assert.equal(clampedPage.currentPage, 3);
assert.equal(clampedPage.pageItems.length, 5);

// 5. Redirect matcher prefers meetingSessionId (never overridden by URL heuristic), then non-failed normalized URL within ±2h
const meetings = [
  { id: 'm-old-rec', meetingUrl: 'https://meet.google.com/rec-call-222', createdAt: new Date(NOW - 9 * DAY).toISOString(), status: 'COMPLETED' },
  { id: 'm-failed', meetingUrl: 'https://meet.google.com/rec-call-222', createdAt: new Date(NOW - 2 * DAY).toISOString(), status: 'FAILED' },
  { id: 'm-recent', meetingUrl: 'https://meet.google.com/rec-call-222/', createdAt: new Date(NOW - 2 * DAY + 60_000).toISOString(), status: 'COMPLETED' },
];
assert.equal(findLinkedMeetingForEvent(sampleEvents[1], meetings)?.id, 'm-recent');
assert.equal(
  findLinkedMeetingForEvent(
    { ...sampleEvents[1], meetingSessionId: 'stale-unloaded-session' },
    meetings
  ),
  undefined
);
assert.equal(
  findLinkedMeetingForEvent(
    { ...sampleEvents[0], meetingSessionId: 'explicit-session' },
    [...meetings, { id: 'explicit-session', meetingUrl: 'https://meet.google.com/other' }]
  )?.id,
  'explicit-session'
);

console.log('calendarEvents unit tests passed (5 assertion groups)');
