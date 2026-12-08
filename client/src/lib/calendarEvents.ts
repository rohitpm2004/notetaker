export type CalendarCallTab = 'future' | 'past';
export type CalendarTimeWindow = 'all' | '10d' | '30d' | '100d';

export interface CalendarEventLike {
  id: string;
  meetingUrl?: string;
  scheduledStartAt: string;
  scheduledEndAt?: string;
  meetingSessionId?: string;
}

export interface MeetingLike {
  id: string;
  meetingUrl?: string;
  scheduledAt?: string;
  createdAt?: string;
  status?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const LINK_MATCH_WINDOW_MS = 2 * 60 * 60 * 1000;

export function normalizeMeetingUrl(url?: string): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin.toLowerCase()}${pathname.toLowerCase()}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

export function findLinkedMeetingForEvent<T extends MeetingLike>(
  event: CalendarEventLike,
  meetings: T[]
): T | undefined {
  if (event.meetingSessionId) {
    return meetings.find((m) => m.id === event.meetingSessionId);
  }

  const normalizedEventUrl = normalizeMeetingUrl(event.meetingUrl);
  if (!normalizedEventUrl) return undefined;

  const eventStartMs = Date.parse(event.scheduledStartAt);
  let bestMatch: T | undefined;
  let bestFailed = true;
  let bestDiffMs = Number.POSITIVE_INFINITY;

  for (const meeting of meetings) {
    if (normalizeMeetingUrl(meeting.meetingUrl) !== normalizedEventUrl) continue;
    const meetingAnchor = meeting.scheduledAt || meeting.createdAt;
    const meetingMs = meetingAnchor ? Date.parse(meetingAnchor) : Number.NaN;
    if (!Number.isFinite(eventStartMs) || !Number.isFinite(meetingMs)) continue;

    const diffMs = Math.abs(meetingMs - eventStartMs);
    if (diffMs > LINK_MATCH_WINDOW_MS) continue;

    const isFailed = meeting.status === 'FAILED' || meeting.status === 'CANCELLED';
    if (!bestMatch || (bestFailed && !isFailed) || (bestFailed === isFailed && diffMs < bestDiffMs)) {
      bestFailed = isFailed;
      bestDiffMs = diffMs;
      bestMatch = meeting;
    }
  }

  return bestMatch;
}

function getEventWindowBounds(event: CalendarEventLike): { startMs: number; endMs: number } {
  const startMs = Date.parse(event.scheduledStartAt);
  const parsedEnd = event.scheduledEndAt ? Date.parse(event.scheduledEndAt) : Number.NaN;
  const endMs = Number.isFinite(parsedEnd) ? parsedEnd : startMs;
  return { startMs, endMs };
}

function windowDaysToMs(windowFilter: CalendarTimeWindow): number | null {
  if (windowFilter === '10d') return 10 * DAY_MS;
  if (windowFilter === '30d') return 30 * DAY_MS;
  if (windowFilter === '100d') return 100 * DAY_MS;
  return null;
}

export function partitionCalendarEvents<T extends CalendarEventLike>(
  events: T[],
  nowMs: number = Date.now()
): { futureEvents: T[]; pastEvents: T[] } {
  const futureEvents: T[] = [];
  const pastEvents: T[] = [];

  for (const evt of events) {
    const { endMs } = getEventWindowBounds(evt);
    if (Number.isFinite(endMs) && endMs < nowMs) {
      pastEvents.push(evt);
    } else {
      futureEvents.push(evt);
    }
  }

  futureEvents.sort((a, b) => Date.parse(a.scheduledStartAt) - Date.parse(b.scheduledStartAt));
  pastEvents.sort((a, b) => Date.parse(b.scheduledStartAt) - Date.parse(a.scheduledStartAt));

  return { futureEvents, pastEvents };
}

export interface PaginateCalendarOptions {
  tab: CalendarCallTab;
  windowFilter: CalendarTimeWindow;
  page: number;
  pageSize?: number;
  nowMs?: number;
}

export interface PaginatedCalendarResult<T extends CalendarEventLike> {
  futureCount: number;
  pastCount: number;
  filteredCount: number;
  totalPages: number;
  currentPage: number;
  pageSize: number;
  evaluatedAtMs: number;
  pageItems: T[];
}

export function filterAndPaginateCalendarEvents<T extends CalendarEventLike>(
  events: T[],
  options: PaginateCalendarOptions
): PaginatedCalendarResult<T> {
  const nowMs = options.nowMs ?? Date.now();
  const pageSize = Math.max(1, options.pageSize ?? 10);
  const { futureEvents, pastEvents } = partitionCalendarEvents(events, nowMs);
  const windowMs = windowDaysToMs(options.windowFilter);

  const source = options.tab === 'future' ? futureEvents : pastEvents;
  const filtered =
    windowMs === null
      ? source
      : source.filter((evt) => {
          const { startMs, endMs } = getEventWindowBounds(evt);
          if (options.tab === 'future') {
            return Number.isFinite(startMs) && startMs <= nowMs + windowMs;
          }
          return Number.isFinite(endMs) && endMs >= nowMs - windowMs;
        });

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(Math.max(1, Math.floor(options.page) || 1), totalPages);
  const startIndex = (currentPage - 1) * pageSize;

  return {
    futureCount: futureEvents.length,
    pastCount: pastEvents.length,
    filteredCount: filtered.length,
    totalPages,
    currentPage,
    pageSize,
    evaluatedAtMs: nowMs,
    pageItems: filtered.slice(startIndex, startIndex + pageSize),
  };
}
