# Unified Google Authentication & Auto-Signup Architectural Plan
**Sampark Saathi — Google ID-Only Sign-In & Unified Calendar Access**

---

## 1. Executive Summary & Vision

Currently, the application operates in an open local mode, and users manually connect their Google Calendar as a separate secondary step.

Under this plan:
1. **Google ID is the ONLY Login & Signup Mechanism:** No email/password forms, no credential storage, and no registration friction.
2. **Unified Auth & Calendar Sync (Zero-Friction Onboarding):** When a user logs in with their Google account, we request identity scopes (`openid`, `email`, `profile`) **plus** calendar read scopes (`calendar.events.readonly`) in a single permission dialog. Logging into the app **instantly links their calendar** in the same transaction.
3. **Session Persistence & Security:** Authenticated users receive a signed HTTP-only JWT session cookie with their user ID, organization domain, role, and profile picture.
4. **Protected Frontend Gate:** Unauthenticated visitors are greeted with a modern, enterprise Google Sign-In gateway. Once authenticated, they land seamlessly on their personalized meeting dashboard.

```mermaid
sequenceDiagram
    autonumber
    actor Employee as User / Employee
    participant UI as React Frontend
    participant Server as Node.js Backend
    participant Google as Google OAuth 2.0
    participant DB as PostgreSQL

    Employee->>UI: Visits localhost:3000
    UI->>Server: GET /api/auth/me (Check Session)
    Server-->>UI: 401 Unauthorized
    UI->>Employee: Displays "Sign in with Google" Page
    Employee->>UI: Clicks "Continue with Google"
    UI->>Server: GET /api/auth/google/login
    Server-->>UI: Redirect to accounts.google.com with unified scopes
    UI->>Google: Authenticates with Google Workspace / Gmail
    Google-->>Server: Callback with Auth Code & state
    Server->>Google: Exchange Code for Access, Refresh, and ID Token
    Server->>DB: Upsert User (email, name, picture, org domain)
    Server->>DB: Upsert Calendar Connection & encrypted refresh token
    Server-->>UI: Set HttpOnly session cookie & redirect to /
    UI->>Server: GET /api/auth/me
    Server-->>UI: 200 OK (User Profile + Calendar Active)
    UI->>Employee: Opens Full Dashboard with User Avatar & Synced Calendar
```

---

## 2. Technical Architecture & Components

### A. Database Schema (`users` & `user_sessions`)
We create an idempotent migration `003_google_auth_users.sql`:

```sql
CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY, -- Google 'sub' ID or generated UUID
    google_id VARCHAR(128) UNIQUE NOT NULL,
    email VARCHAR(255) UNIQUE NOT NULL,
    display_name VARCHAR(255) NOT NULL,
    avatar_url TEXT,
    org_id VARCHAR(64) NOT NULL DEFAULT 'default-org',
    role VARCHAR(32) NOT NULL DEFAULT 'MEMBER', -- 'ADMIN' or 'MEMBER'
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_login_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Link calendar_connections directly to the authenticated user ID
ALTER TABLE calendar_connections 
ADD COLUMN IF NOT EXISTS user_id VARCHAR(64) REFERENCES users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
```

### B. Single Unified OAuth Scope Strategy
Instead of two OAuth consent screens (one for logging in, one for calendar), we combine them into a single consent step:

| Scope | Purpose |
| :--- | :--- |
| `openid` | OpenID Connect identity standard |
| `email` | Authenticated employee email address |
| `profile` | Display name and user profile avatar |
| `https://www.googleapis.com/auth/calendar.events.readonly` | Read upcoming calendar events for bot auto-join |

*Benefit:* When the user logs in on day 1, their calendar is **automatically active and synced** without any secondary button clicks!

### C. Backend Authentication Endpoints (`/api/auth/*`)
1. `GET /api/auth/google/login`:
   - Generates anti-CSRF state token.
   - Redirects browser to Google's consent screen with unified scopes and offline access (`access_type: 'offline'`, `prompt: 'consent'`).
2. `GET /api/auth/google/callback`:
   - Verifies OAuth state.
   - Exchanges authorization code for tokens.
   - Extracts Google profile from the decoded ID Token (`sub`, `email`, `name`, `picture`).
   - Automatically provisions/updates the user account in PostgreSQL (`users`).
   - Encrypts and stores the OAuth refresh token in `calendar_connections` tied to this user.
   - Generates a signed HTTP session cookie (`auth_session`).
   - Redirects to the dashboard root `/`.
3. `GET /api/auth/me`:
   - Reads session cookie, verifies cryptographic signature, returns user profile `{ id, email, name, avatar, role, calendarConnected: true }`.
4. `POST /api/auth/logout`:
   - Clears session cookie and invalidates session.

### D. Frontend Auth Gate & UI Components
1. **`AuthContext` (`client/src/context/AuthContext.tsx`)**:
   - Provides global reactive state: `user`, `loading`, `isAuthenticated`, `loginWithGoogle()`, `logout()`.
2. **`GoogleLoginScreen` (`client/src/views/GoogleLoginScreen.tsx`)**:
   - Modern, branded, uncluttered login portal.
   - Official Google Identity branded button ("Continue with Google").
   - Clear value proposition badge: *"Enterprise Autonomous Meeting Assistant & Note-Taker"*.
   - Feature highlights: Automatic Calendar Sync, Live Audio-Video Transcription, DeepSeek AI Minutes of Meeting.
3. **Dashboard Header User Profile Dropdown (`client/src/components/Header.tsx`)**:
   - Shows user's real Google profile photo, display name, and email.
   - One-click "Log out" button.
4. **Seamless App Gateway (`client/src/App.tsx`)**:
   - If unauthenticated $\rightarrow$ Render `<GoogleLoginScreen />`.
   - If authenticated $\rightarrow$ Render `<Dashboard />` with all existing tabs (Overview, Live Monitor, Meetings, Calendar, Intelligence, Actions, Operations, Settings).

---

## 3. Minimalist Senior Dev Principles (/ponytail & /ruflo)

- **Reuse Existing Setup:** We reuse the exact same Google OAuth Client ID and Secret (`492318061690-...`) already configured in Google Cloud Console. No extra credentials needed.
- **Zero Third-Party Auth Bloat:** Native JWT / HMAC signed session cookie using Node's standard library `crypto`. No heavy dependencies like Passport or Firebase Auth.
- **Unified Permission:** One single sign-in provides identity + auto-join calendar functionality simultaneously.

---

## 4. Phased Implementation Roadmap

```
[Phase 1: DB & Auth Backend] ──> [Phase 2: Unified OAuth & Session] ──> [Phase 3: Frontend Login Screen] ──> [Phase 4: Verification & QA]
 - Migration 003 (users)          - /api/auth/google/login               - AuthContext provider                  - Cookie & session validation
 - User repository methods        - /api/auth/google/callback            - GoogleLoginScreen component           - Calendar auto-link test
 - Security middleware            - /api/auth/me & logout                - Header profile dropdown               - Client & Server tsc build
```
