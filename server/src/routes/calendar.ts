import { Router, Request, Response } from 'express';
import { DatabaseService } from '../database.js';
import { CalendarSyncService } from '../services/calendarSyncService.js';
import { GoogleAuthService } from '../services/googleAuthService.js';
import { AuthService } from '../services/authService.js';
import {
  extractAssistantFirstName,
  isGuestModeAllowedForPolicy,
  selectJoinIdentityPolicy,
} from '../services/botIdentityPolicy.js';
import { CalendarConnection } from '../types.js';

async function loadOwnedConnection(
  db: DatabaseService,
  connectionId: string,
  req: Request,
  res: Response
): Promise<CalendarConnection | null> {
  const conn = await db.getCalendarConnectionById(connectionId);
  if (!conn || conn.orgId !== req.auth?.orgId) {
    res.status(404).json({ error: 'Calendar connection not found' });
    return null;
  }
  if (conn.userId !== req.auth?.userId && req.auth?.role !== 'ADMIN') {
    res.status(403).json({ error: 'Forbidden: you do not own this calendar connection.' });
    return null;
  }
  return conn;
}

export function createCalendarRouter(
  db: DatabaseService,
  syncService: CalendarSyncService,
  requireUserAuth: any
): Router {
  const router = Router();

  /**
   * GET /api/calendar/google/connect
   * Generates Google OAuth URL with cryptographically signed state
   */
  router.get('/google/connect', async (req: Request, res: Response) => {
    try {
      const state = AuthService.generateSignedState();
      const url = GoogleAuthService.generateAuthUrl(state);
      res.json({ url });
    } catch (err: any) {
      console.error('[CALENDAR-ROUTE] Connect URL generation error:', err);
      res.status(500).json({ error: err.message || 'Failed to generate Google OAuth URL' });
    }
  });

  /**
   * GET /api/calendar/google/callback
   * Exchanges auth code for refresh token, provisions user, triggers sync, sets session cookie
   */
  router.get('/google/callback', async (req: Request, res: Response) => {
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');

    if (!code || !state) {
      res.status(400).send('<h3>OAuth Error: Missing authorization code or state.</h3>');
      return;
    }

    try {
      const { user, sessionToken } = await AuthService.handleOAuthCallback(code, state, db, syncService);

      const isProduction = process.env.NODE_ENV === 'production';
      res.cookie(AuthService.getSessionCookieName(), sessionToken, {
        httpOnly: true,
        secure: isProduction,
        sameSite: 'lax',
        maxAge: 30 * 24 * 60 * 60 * 1000,
        path: '/',
      });

      console.log(`[CALENDAR-CALLBACK] Successfully linked user & calendar: ${user.email}`);
      const dashboardUrl = process.env.CLIENT_URL || 'http://localhost:3000';
      res.redirect(`${dashboardUrl}?calendar_connected=true`);
    } catch (err: any) {
      console.error('[CALENDAR-ROUTE] OAuth callback error:', err);
      res.status(403).send(`<h3>OAuth Error: ${err.message || 'Authentication failed'}. Please try again from the app.</h3>`);
    }
  });

  /**
   * GET /api/calendar/connections
   * Returns calendar connections for current user
   */
  router.get('/connections', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const orgId = req.auth?.orgId || 'default-org';
      const userId = req.auth?.userId || 'default-user';
      const conn = await db.getCalendarConnection(orgId, userId);
      if (!conn) {
        res.json({ connected: false });
        return;
      }

      // Strip sensitive encrypted token from response
      const { encryptedRefreshToken, ...safeConn } = conn;
      res.json({ connected: true, connection: safeConn });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * DELETE /api/calendar/connections/:id
   * Disconnects employee Google Calendar
   */
  router.delete('/connections/:id', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const conn = await loadOwnedConnection(db, id, req, res);
      if (!conn) return;
      await db.deleteCalendarConnection(id);
      res.json({ success: true, message: 'Google Calendar disconnected.' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * PATCH /api/calendar/settings
   * Update auto-join preferences
   */
  router.patch('/settings', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const { connectionId, autoJoinEnabled, preferences } = req.body;
      if (!connectionId) {
        res.status(400).json({ error: 'Missing connectionId' });
        return;
      }
      const conn = await loadOwnedConnection(db, String(connectionId), req, res);
      if (!conn) return;
      await db.updateCalendarSettings(String(connectionId), !!autoJoinEnabled, preferences || {});
      res.json({ success: true, message: 'Calendar settings updated.' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /api/calendar/sync/:connectionId
   * Triggers on-demand manual sync
   */
  router.post('/sync/:connectionId', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const connectionId = String(req.params.connectionId);
      const conn = await loadOwnedConnection(db, connectionId, req, res);
      if (!conn) return;
      const result = await syncService.syncConnection(connectionId);
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * GET /api/calendar/google/connect-invite-scope
   * Requests incremental write scope (calendar.events) separately only when inviting an assistant
   */
  router.get('/google/connect-invite-scope', requireUserAuth, async (_req: Request, res: Response) => {
    try {
      const state = AuthService.generateSignedState();
      const url = GoogleAuthService.generateAuthUrl(state, true);
      res.json({ url });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to generate incremental invite consent URL' });
    }
  });

  /**
   * GET /api/calendar/events
   * Returns synchronized upcoming events enriched with identity allocation policy & invite capability
   */
  router.get('/events', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const orgId = req.auth?.orgId || 'default-org';
      const userId = req.auth?.userId || 'default-user';
      const conn = await db.getCalendarConnection(orgId, userId);
      if (!conn) {
        res.json({ events: [], hasWriteScope: false });
        return;
      }
      const [events, botIdentities, workers, ownerProfile, orgPolicy] = await Promise.all([
        db.getCalendarEventsByConnection(conn.id),
        db.getBotIdentitiesByOrg(orgId),
        db.getWorkers(),
        db.getUserById(userId),
        db.getOrgPolicy(orgId),
      ]);
      const employeeFirstName = extractAssistantFirstName(ownerProfile?.displayName || conn.googleEmail);
      const hasWriteScope = (conn.grantedScopes || []).some(
        (s) => s.includes('auth/calendar.events') && !s.endsWith('.readonly')
      );
      const userOrOrgBots = botIdentities.filter((b) => !b.ownerUserId || b.ownerUserId === userId);
      const preferredAssistantEmail =
        orgPolicy.assistantGroupEmail ||
        userOrOrgBots.find((b) => b.email && b.authStatus === 'VALID')?.email ||
        userOrOrgBots.find((b) => b.email)?.email;

      const enriched = events.map((evt) => {
        const decision = selectJoinIdentityPolicy({
          provider: evt.provider || 'GOOGLE_MEET',
          organizerEmail: evt.organizer?.email,
          organizerSelf: Boolean(evt.organizer?.self),
          attendees: evt.attendees,
          employeeFirstName,
          ownerUserId: userId,
          organizationId: orgId,
          botIdentities: userOrOrgBots,
          workers,
          guestModeAllowed: isGuestModeAllowedForPolicy(orgPolicy),
          assistantGroupEmail: orgPolicy.assistantGroupEmail,
          strategy: orgPolicy.joinStrategy,
        });
        const canEmployeeEdit = Boolean(evt.organizer?.self);
        return {
          ...evt,
          canEmployeeEdit,
          recommendedAssistantEmail: preferredAssistantEmail,
          identityPreview: {
            mode: decision.mode,
            botDisplayName: decision.botDisplayName,
            botEmail: decision.botIdentity?.email,
            reason: decision.reason,
          },
        };
      });
      res.json({ events: enriched, hasWriteScope, preferredAssistantEmail, allowGuestFallback: orgPolicy.allowGuestFallback });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * PATCH /api/calendar/events/:eventId/override
   * Per-meeting or recurring-series employee override (AUTO | FORCE_JOIN | SKIP)
   */
  router.patch('/events/:eventId/override', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const eventId = String(req.params.eventId);
      const orgId = req.auth?.orgId || 'default-org';
      const override = req.body?.override as 'AUTO' | 'FORCE_JOIN' | 'SKIP';
      const applyToSeries = Boolean(req.body?.applyToSeries);
      if (!override || !['AUTO', 'FORCE_JOIN', 'SKIP'].includes(override)) {
        res.status(400).json({ error: 'override must be AUTO, FORCE_JOIN, or SKIP' });
        return;
      }

      const evt = await db.getCalendarEventById(eventId);
      if (!evt || evt.orgId !== orgId) {
        res.status(404).json({ error: 'Calendar event not found' });
        return;
      }

      const updated = await db.updateCalendarEventOverride(eventId, override, applyToSeries);
      if (override === 'SKIP' && updated?.meetingSessionId) {
        const subs = await db.getCalendarSubscribersBySession(updated.meetingSessionId);
        if (subs.length <= 1) {
          await db.cancelPendingJobsForMeeting(updated.meetingSessionId);
          await db.transitionMeetingState(updated.meetingSessionId, 'CANCELLED', 'EMPLOYEE_SKIPPED', 'calendar-route').catch(() => {});
        }
      }
      res.json({ success: true, event: updated });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /api/calendar/events/:eventId/invite-assistant
   * Invites an approved dedicated assistant email to an owned/editable Calendar event,
   * preserving all existing attendees. Never modifies external events without permission.
   */
  router.post('/events/:eventId/invite-assistant', requireUserAuth, async (req: Request, res: Response) => {
    try {
      const eventId = String(req.params.eventId);
      const orgId = req.auth?.orgId || 'default-org';
      const userId = req.auth?.userId || 'default-user';

      const evt = await db.getCalendarEventById(eventId);
      if (!evt || evt.orgId !== orgId) {
        res.status(404).json({ error: 'Calendar event not found' });
        return;
      }

      const conn = await db.getCalendarConnection(orgId, userId);
      if (!conn) {
        res.status(400).json({ error: 'No active Google Calendar connection found' });
        return;
      }

      const identities = await db.getBotIdentities();
      const requestedEmail = String(req.body?.assistantEmail || '').trim().toLowerCase();
      const targetBot =
        (requestedEmail ? identities.find((b) => b.email?.toLowerCase() === requestedEmail) : undefined) ||
        identities.find((b) => b.email && b.authStatus === 'VALID') ||
        identities.find((b) => b.email);

      if (!targetBot?.email) {
        res.status(400).json({
          error: 'No dedicated assistant email is configured yet. Add an assistant email in Settings -> Bot Identities.',
        });
        return;
      }

      const inviteResult = await GoogleAuthService.inviteAssistantToEvent(
        conn.encryptedRefreshToken,
        evt.googleCalendarId || 'primary',
        evt.googleEventId,
        targetBot.email
      );

      if (!inviteResult.canEdit) {
        await db.updateCalendarEventInviteStatus(evt.id, 'EXTERNAL_REQUEST_REQUIRED', targetBot.email);
        res.status(200).json({
          invited: false,
          canEdit: false,
          assistantEmail: targetBot.email,
          message: `This event is organized by ${evt.organizer?.email || 'an external host'}. Ask the organizer to invite ${targetBot.email}.`,
        });
        return;
      }

      if (inviteResult.reason === 'INSUFFICIENT_WRITE_SCOPE') {
        const state = AuthService.generateSignedState();
        const upgradeUrl = GoogleAuthService.generateAuthUrl(state, true);
        res.status(403).json({
          invited: false,
          canEdit: true,
          requiresWriteScope: true,
          upgradeUrl,
          message: 'Calendar write permission (calendar.events) is required to send invitations.',
        });
        return;
      }

      await db.updateCalendarEventInviteStatus(evt.id, 'INVITED', targetBot.email);
      res.json({
        invited: true,
        canEdit: true,
        alreadyInvited: Boolean(inviteResult.alreadyInvited),
        assistantEmail: targetBot.email,
        message: inviteResult.alreadyInvited
          ? `${targetBot.email} is already invited.`
          : `Invited ${targetBot.email} and preserved all existing attendees.`,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /api/webhooks/google-calendar
   * Google Push Notification Webhook
   */
  router.post('/webhooks/google-calendar', async (req: Request, res: Response) => {
    const channelId = req.headers['x-goog-channel-id'];
    const resourceState = req.headers['x-goog-resource-state'];
    console.log(`[CALENDAR-WEBHOOK] Received push notification for channel ${channelId}, state: ${resourceState}`);

    // Acknowledge Google quickly with HTTP 200
    res.status(200).send('OK');

    // Trigger reconciliation asynchronously
    if (resourceState === 'exists') {
      syncService.reconcileAllConnections().catch((err) => {
        console.warn('[CALENDAR-WEBHOOK] Reconcile error:', err?.message);
      });
    }
  });

  return router;
}
