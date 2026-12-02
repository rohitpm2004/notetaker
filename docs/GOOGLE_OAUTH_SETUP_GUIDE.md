# Sampark Saathi — Google Calendar OAuth 2.0 Setup Guide

This guide walks you step-by-step through creating and obtaining your **Client ID** and **Client Secret** from the [Google Cloud Console](https://console.cloud.google.com/) to enable autonomous Google Calendar synchronization and meeting dispatch in **Sampark Saathi**.

---

## Prerequisites
- A Google account (Personal `@gmail.com` or Google Workspace account).
- Web browser access to [Google Cloud Console](https://console.cloud.google.com/).

---

## Step 1: Create or Select a Google Cloud Project

1. Navigate to [Google Cloud Console](https://console.cloud.google.com/) and sign in.
2. In the top navigation bar, click the project selector dropdown (next to "Google Cloud").
3. In the popup dialog, click **New Project** (top right):
   - **Project Name:** `Sampark Saathi Calendar` (or any name you prefer).
   - **Organization / Location:** Leave as default (No organization, or select your company domain if using Google Workspace).
4. Click **Create** and wait 5–10 seconds for the project to be provisioned.
5. In the top dropdown, select your newly created project.

---

## Step 2: Enable the Google Calendar API

1. In the left-hand navigation menu (or the top search bar), go to **APIs & Services** > **Library**.
2. In the search bar, type `Google Calendar API` and press Enter.
3. Click on the result named **Google Calendar API**.
4. Click the blue **Enable** button.
5. Wait for the page to redirect to the Google Calendar API dashboard.

---

## Step 3: Configure the OAuth Consent Screen

Before creating OAuth credentials, Google requires you to configure what users see during authorization.

1. In the left sidebar, click **APIs & Services** > **OAuth consent screen**.
2. **User Type Selection:**
   - **External:** Select this if connecting personal `@gmail.com` accounts or testing across multiple organizations.
   - **Internal:** Select this if you are using Google Workspace and want to restrict access strictly to employees within your Google Workspace organization (no verification required for internal apps).
   - Click **Create**.
3. **App Information (Page 1):**
   - **App name:** `Sampark Saathi Note-Taker`
   - **User support email:** Select your email address from the dropdown.
   - **App logo:** (Optional, leave blank).
   - **Developer contact information:** Enter your email address.
   - Click **Save and Continue**.
4. **Scopes (Page 2):**
   - Click **Add or Remove Scopes**.
   - Search or filter for `calendar` scopes and select:
     - `.../auth/calendar.readonly` (See, edit, share, and permanently delete all the calendars you can access using Google Calendar).
     - `.../auth/calendar.events.readonly` (View events on all your calendars).
     - `openid`, `.../auth/userinfo.email` (Associates the authorized account with the user).
   - Click **Update**, then scroll down and click **Save and Continue**.
5. **Test Users (Page 3 - Only applicable if User Type was set to External):**
   - If your app Publishing status is "Testing", you must explicitly whitelist the Google accounts that will test the integration:
     - Click **+ Add Users**.
     - Enter the email address(es) you will use to connect Google Calendar.
     - Click **Add**.
   - Click **Save and Continue**.
6. **Summary (Page 4):**
   - Review your settings and click **Back to Dashboard**.

---

## Step 4: Create OAuth 2.0 Credentials (Client ID & Secret)

1. In the left sidebar, click **APIs & Services** > **Credentials**.
2. At the top of the page, click **+ Create Credentials** and select **OAuth client ID**.
3. In the **Application type** dropdown, select **Web application**.
4. Fill in the details:
   - **Name:** `Sampark Saathi Web Server`
   - **Authorized JavaScript origins:**
     - Click **+ Add URI**
     - Enter: `http://localhost:3000`
     - Enter: `http://localhost:5000`
   - **Authorized redirect URIs:** (Critical!)
     - Click **+ Add URI**
     - Enter: `http://localhost:5000/api/calendar/google/callback`
     *(Note: If deploying to production with a domain, replace `http://localhost:5000` with your production URL, e.g., `https://your-domain.com/api/calendar/google/callback`)*
5. Click **Create**.
6. A dialog box titled **OAuth client created** will pop up showing:
   - **Client ID** (e.g. `123456789012-abc123xyz.apps.googleusercontent.com`)
   - **Client Secret** (e.g. `GOCSPX-xxxxxxxxxxxxxxxxxxxx`)
7. Copy both values immediately (or download the JSON).

---

## Step 5: Add the Credentials to Sampark Saathi

1. Open the file `server/.env` in the root of your project.
2. Paste the copied values into the corresponding variables:

```env
GOOGLE_OAUTH_CLIENT_ID=your_client_id_here.apps.googleusercontent.com
GOOGLE_OAUTH_CLIENT_SECRET=GOCSPX-your_client_secret_here
GOOGLE_OAUTH_REDIRECT_URI=http://localhost:5000/api/calendar/google/callback
```

3. Save the file.
4. The server automatically detects the change and reloads the configuration.

---

## Step 6: Connect and Test from the Dashboard

1. Open the Sampark Saathi web interface at [http://localhost:3000](http://localhost:3000).
2. Click the new **Calendar** tab in the top navigation bar.
3. Click the blue **Connect Google Account** button.
4. A new browser window opens to Google's secure authorization screen:
   - Select your test Google account.
   - If you see a *"Google hasn't verified this app"* warning screen (standard for apps in development/testing mode):
     - Click **Advanced** (bottom left).
     - Click **Go to Sampark Saathi Note-Taker (unsafe)**.
   - Click **Continue** to grant calendar read access.
5. The window redirects back to `http://localhost:5000/api/calendar/google/callback`, exchanges tokens securely, encrypts your refresh token with AES-256-GCM, and closes.
6. The dashboard instantly updates to **Active**, synchronizes your upcoming meetings for the next 90 days, and marks eligible meetings (Google Meet, Zoom, MS Teams) ready for autonomous bot dispatch!
