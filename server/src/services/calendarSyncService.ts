import crypto from 'node:crypto';
import { DatabaseService } from '../database.js';
import { GoogleAuthService } from './googleAuthService.js';
import { CalendarEventClassifier } from './calendarEventClassifier.js';
import { CalendarEvent } from '../types.js';
import { ProviderRegistry } from '../providers/ProviderRegistry.js';

export class CalendarSyncService {
  private syncTimer: NodeJS.Timeout | null = null;
  private isReconciling = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly providerRegistry: ProviderRegistry = new ProviderRegistry()
  ) {}

  public startPeriodicSync(intervalSeconds = 900) {
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => {
      this.reconcileAllConnections().catch((err) => {
        console.error('[CALENDAR-SYNC] Periodic reconciliation failed:', err);
      });
    }, intervalSeconds * 1000);
    this.syncTimer.unref();
    console.log(`[CALENDAR-SYNC] Background reconciliation loop started (every ${intervalSeconds}s).`);
  }

  public stopPeriodicSync() {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  /**
   * Reconcile all active, non-disconnected calendar connections
   */
  public async reconcileAllConnections(): Promise<void> {
    if (this.isReconciling) return;
    this.isReconciling = true;
    try {
      const connections = await this.db.getAllActiveCalendarConnections();
      for (const conn of connections) {
        try {
          await this.syncConnection(conn.id);
        } catch (err: any) {
          console.warn(`[CALENDAR-SYNC] Error syncing connection ${conn.id} (${conn.googleEmail}):`, err?.message);
        }
      }
    } finally {
      this.isReconciling = false;
    }
  }

  /**
   * Synchronize a specific employee's calendar connection
   */
  public async syncConnection(connectionId: string): Promise<{ syncedCount: number; syncType: 'FULL' | 'INCREMENTAL' }> {
    const conn = await this.db.getCalendarConnectionById(connectionId);
    if (!conn || conn.connectionStatus === 'DISCONNECTED') {
      throw new Error(`Calendar connection ${connectionId} not found or disconnected.`);
    }

    const calendar = GoogleAuthService.getCalendarClient(conn.encryptedRefreshToken);
    let syncState = await this.db.getCalendarSyncState(connectionId, 'primary');

    let syncType: 'FULL' | 'INCREMENTAL' = syncState?.syncToken ? 'INCREMENTAL' : 'FULL';
    let pageToken: string | undefined = undefined;
    let newSyncToken: string | undefined = undefined;
    let syncedCount = 0;

    const lookaheadDays = parseInt(process.env.GOOGLE_CALENDAR_LOOKAHEAD_DAYS || '100', 10);
    const now = new Date();
    const timeMin = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(); // 7 days historical
    const timeMax = new Date(now.getTime() + lookaheadDays * 24 * 60 * 60 * 1000).toISOString();

    try {
      do {
        const params: any = {
          calendarId: 'primary',
          maxResults: 100,
          singleEvents: true,
          pageToken,
        };

        if (syncType === 'INCREMENTAL' && syncState?.syncToken) {
          params.syncToken = syncState.syncToken;
        } else {
          params.timeMin = timeMin;
          params.timeMax = timeMax;
        }

        let response: any;
        try {
          response = await calendar.events.list(params);
        } catch (apiErr: any) {
          // If Google returns 410 Gone (sync token expired or invalidated by Google)
          if (apiErr?.code === 410 || apiErr?.status === 410) {
            console.warn(`[CALENDAR-SYNC] Sync token expired (HTTP 410) for ${conn.googleEmail}. Resetting to FULL sync.`);
            syncType = 'FULL';
            if (syncState) {
              syncState.syncToken = undefined;
              await this.db.upsertCalendarSyncState(syncState);
            }
            params.syncToken = undefined;
            params.timeMin = timeMin;
            params.timeMax = timeMax;
            response = await calendar.events.list(params);
          } else {
            throw apiErr;
          }
        }

        const [botIdentities, orgPolicy] = await Promise.all([
          this.db.getBotIdentities().catch(() => []),
          this.db.getOrgPolicy(conn.orgId),
        ]);
        const botEmails = new Set(
          [
            ...botIdentities.map((b) => (b.email || '').trim().toLowerCase()),
            orgPolicy.assistantGroupEmail?.trim().toLowerCase() || '',
          ].filter(Boolean)
        );

        const events = response.data.items || [];
        for (const item of events) {
          const classification = CalendarEventClassifier.classifyEvent(
            item,
            conn.autoJoinPreferences,
            conn.autoJoinEnabled,
            conn.googleEmail
          );

          const startTime = item.start?.dateTime || item.start?.date || now.toISOString();
          const endTime = item.end?.dateTime || item.end?.date || startTime;
          const timezone = item.start?.timeZone || item.end?.timeZone || process.env.APP_DEFAULT_TIMEZONE || 'Asia/Kolkata';

          const invitedBot = (item.attendees || []).find((a: any) =>
            botEmails.has(String(a.email || '').trim().toLowerCase())
          );

          const shortEventHash = crypto.createHash('sha256').update(`${conn.id}:${item.id}`).digest('hex').slice(0, 32);
          const eventId = `calevt_${shortEventHash}`;
          const existingEvt = await this.db.getCalendarEventById(eventId);
          const nextStartIso = new Date(startTime).toISOString();
          const nextStatus = (item.status ? item.status.toUpperCase() : 'CONFIRMED').slice(0, 32);

          // Sync reschedule or cancellation to already-linked session / capture provider
          if (existingEvt?.meetingSessionId) {
            const linkedSession = await this.db.getSessionById(existingEvt.meetingSessionId);
            if (linkedSession) {
              const provider = this.providerRegistry.get(linkedSession.captureProvider || 'SELF_HOSTED');
              if (nextStatus === 'CANCELLED' && (linkedSession.state === 'SCHEDULED' || linkedSession.state === 'QUEUED')) {
                await this.db.cancelPendingJobsForMeeting(linkedSession.id);
                await this.db.transitionMeetingState(linkedSession.id, 'CANCELLED', 'CALENDAR_EVENT_CANCELLED', 'calendar-sync').catch(() => {});
                if (linkedSession.externalBotId) {
                  await provider.cancelBot(linkedSession.externalBotId, linkedSession.id).catch(() => {});
                }
              } else if (existingEvt.scheduledStartAt !== nextStartIso && linkedSession.state === 'SCHEDULED' && linkedSession.externalBotId) {
                await provider.updateScheduledBot(linkedSession.externalBotId, { joinAt: nextStartIso }).catch(() => {});
              }
            }
          }

          const calendarEvent: CalendarEvent = {
            id: eventId,
            orgId: conn.orgId,
            calendarConnectionId: conn.id,
            googleCalendarId: 'primary',
            googleEventId: String(item.id).slice(0, 255),
            googleIcalUid: item.iCalUID ? String(item.iCalUID).slice(0, 255) : undefined,
            recurringEventId: item.recurringEventId ? String(item.recurringEventId).slice(0, 255) : undefined,
            eventTitle: String(item.summary || '(Untitled Event)').slice(0, 500),
            eventDescription: item.description || undefined,
            eventLocation: item.location || undefined,
            organizer: item.organizer || {},
            attendees: item.attendees || [],
            provider: classification.provider,
            meetingUrl: classification.meetingUrl ? classification.meetingUrl.slice(0, 1000) : undefined,
            scheduledStartAt: new Date(startTime).toISOString(),
            scheduledEndAt: new Date(endTime).toISOString(),
            eventTimezone: String(timezone).slice(0, 64),
            eventStatus: (item.status ? item.status.toUpperCase() : 'CONFIRMED').slice(0, 32),
            visibility: String(item.visibility || 'default').slice(0, 32),
            isAllDay: !!(item.start?.date && !item.start?.dateTime),
            autoJoinEligible: classification.isEligible,
            assistantInviteStatus: invitedBot ? 'INVITED' : 'NOT_INVITED',
            invitedBotEmail: invitedBot ? String(invitedBot.email).toLowerCase() : undefined,
            lastSyncedAt: new Date().toISOString(),
            createdAt: item.created || new Date().toISOString(),
            updatedAt: item.updated || new Date().toISOString(),
          };

          await this.db.upsertCalendarEvent(calendarEvent);
          syncedCount++;
        }

        pageToken = response.data.nextPageToken;
        if (response.data.nextSyncToken) {
          newSyncToken = response.data.nextSyncToken;
        }
      } while (pageToken);

      // Persist latest sync token
      const nowIso = new Date().toISOString();
      const updatedSyncState = {
        id: syncState?.id || `sync_${connectionId}_primary`,
        calendarConnectionId: connectionId,
        calendarId: 'primary',
        syncToken: newSyncToken || syncState?.syncToken,
        lastFullSyncAt: syncType === 'FULL' ? nowIso : syncState?.lastFullSyncAt || nowIso,
        lastIncrementalSyncAt: syncType === 'INCREMENTAL' ? nowIso : syncState?.lastIncrementalSyncAt,
        syncStatus: 'HEALTHY',
      };
      await this.db.upsertCalendarSyncState(updatedSyncState);

      // Update connection status
      conn.connectionStatus = 'HEALTHY';
      conn.lastSyncAt = nowIso;
      conn.lastError = undefined;
      await this.db.upsertCalendarConnection(conn);

      console.log(`[CALENDAR-SYNC] Synchronized ${syncedCount} events for ${conn.googleEmail} (${syncType} sync).`);
      return { syncedCount, syncType };
    } catch (error: any) {
      console.error(`[CALENDAR-SYNC] Sync failed for ${conn.googleEmail}:`, error?.message);
      if (error?.message?.includes('invalid_grant') || error?.code === 401) {
        conn.connectionStatus = 'REAUTH_REQUIRED';
      }
      conn.lastError = error?.message || String(error);
      await this.db.upsertCalendarConnection(conn);
      throw error;
    }
  }
}
