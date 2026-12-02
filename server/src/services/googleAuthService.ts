import { google } from 'googleapis';
import { decryptToken, encryptToken, generateSecureToken } from './cryptoService.js';

export interface GoogleAuthTokens {
  accessToken?: string | null;
  refreshToken?: string | null;
  expiryDate?: number | null;
  idToken?: string | null;
  scope?: string | null;
}

export interface GoogleUserProfile {
  subject: string;
  email: string;
  name?: string;
  picture?: string;
}

export class GoogleAuthService {
  private static getOAuth2Client() {
    const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI || 'http://localhost:5000/api/calendar/google/callback';

    if (!clientId || !clientSecret) {
      throw new Error('Google OAuth credentials not configured. Please set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET.');
    }

    return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
  }

  /**
   * Generates Google OAuth authorization URL.
   * Baseline login & sync requests read-only calendar scopes; optional invite flow requests write scope separately.
   */
  public static generateAuthUrl(state: string, includeInviteWriteScope = false): string {
    const oauth2Client = this.getOAuth2Client();
    const scopes = [
      'openid',
      'email',
      'profile',
      'https://www.googleapis.com/auth/calendar.events.readonly',
      ...(includeInviteWriteScope ? ['https://www.googleapis.com/auth/calendar.events'] : []),
    ];

    return oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: scopes,
      state,
      include_granted_scopes: true,
    });
  }

  /**
   * Exchanges authorization code for tokens and fetches user profile
   */
  public static async exchangeCodeForTokens(code: string): Promise<{
    tokens: GoogleAuthTokens;
    profile: GoogleUserProfile;
    encryptedRefreshToken: string;
  }> {
    const oauth2Client = this.getOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
    const { data: userInfo } = await oauth2.userinfo.get();

    if (!userInfo.id || !userInfo.email) {
      throw new Error('Failed to retrieve user ID or email from Google profile.');
    }

    const refreshToken = tokens.refresh_token;
    const encryptedRefreshToken = refreshToken ? encryptToken(refreshToken) : '';

    return {
      tokens: {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiryDate: tokens.expiry_date,
        idToken: tokens.id_token,
        scope: tokens.scope,
      },
      profile: {
        subject: userInfo.id,
        email: userInfo.email,
        name: userInfo.name || undefined,
        picture: userInfo.picture || undefined,
      },
      encryptedRefreshToken,
    };
  }

  /**
   * Creates an authenticated calendar API client given an encrypted refresh token
   */
  public static getCalendarClient(encryptedRefreshToken: string) {
    const oauth2Client = this.getOAuth2Client();
    const refreshToken = decryptToken(encryptedRefreshToken);

    oauth2Client.setCredentials({
      refresh_token: refreshToken,
    });

    return google.calendar({ version: 'v3', auth: oauth2Client });
  }

  /**
   * Invites an approved assistant account to a Google Calendar event ONLY if the connected
   * employee owns/can edit the event. Always preserves all existing attendees.
   */
  public static async inviteAssistantToEvent(
    encryptedRefreshToken: string,
    calendarId: string,
    googleEventId: string,
    assistantEmail: string
  ): Promise<{ invited: boolean; canEdit: boolean; alreadyInvited?: boolean; reason?: string }> {
    const calendar = this.getCalendarClient(encryptedRefreshToken);
    const existingRes = await calendar.events.get({ calendarId, eventId: googleEventId });
    const event = existingRes.data;

    const cleanAssistant = assistantEmail.trim().toLowerCase();
    const currentAttendees = Array.isArray(event.attendees) ? event.attendees : [];
    const alreadyInvited = currentAttendees.some(
      (a) => (a.email || '').trim().toLowerCase() === cleanAssistant
    );
    if (alreadyInvited) {
      return { invited: true, canEdit: true, alreadyInvited: true };
    }

    const canEdit = Boolean(event.organizer?.self || event.guestsCanModify);
    if (!canEdit) {
      return {
        invited: false,
        canEdit: false,
        reason: 'External event cannot be edited by employee; organizer must add the assistant email.',
      };
    }

    try {
      await calendar.events.patch({
        calendarId,
        eventId: googleEventId,
        sendUpdates: 'all',
        requestBody: {
          attendees: [...currentAttendees, { email: cleanAssistant }],
        },
      });
      return { invited: true, canEdit: true };
    } catch (err: any) {
      if (err?.code === 403 || String(err?.message || '').toLowerCase().includes('insufficient')) {
        return {
          invited: false,
          canEdit: true,
          reason: 'INSUFFICIENT_WRITE_SCOPE',
        };
      }
      throw err;
    }
  }
}
