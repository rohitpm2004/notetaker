# Bot Identity & Webhook Security Review

**Last Updated:** 2026-12-01

---

## 1. Threat Boundaries & Controls Implemented

| Control | Implementation | Verification Status |
| :--- | :--- | :--- |
| **Employee Credential Isolation** | Employee OAuth stored separately in `calendar_connections.encrypted_refresh_token`; bot workers only receive `bot_identities` credentials when actively leased | Verified by unit & API tests (`botIdentity.test.ts`) |
| **No Secret Leakage via API** | `BotIdentityManager.toPublicDto()` strips `encryptedStorageState`; returns `hasCredentials: boolean` only | Verified (`botIdentity.test.ts` test #5) |
| **Role-Based Access Control (RBAC)** | New OAuth logins default to `MEMBER` (unless first org user or `ADMIN_EMAILS`); `/api/bot/*`, `/api/admin/*`, `/api/config/*` enforce `requireAdminRole` (`403` for `MEMBER`) | Verified (`serviceOwnedBot.test.ts` RBAC test) |
| **Webhook Signature Verification** | Self-hosted HMAC via `BOT_WEBHOOK_SECRET` (`x-webhook-signature`); Recall Standard Webhooks/Svix HMAC (`webhook-id`, `webhook-timestamp` +/-300s replay window, `webhook-signature`) | Verified (`401` on invalid sig in `serviceOwnedBot.test.ts`) |
| **Dead-Letter & Idempotency** | `webhook_events` tracks `PROCESSING -> PROCESSED | FAILED | DEAD_LETTER`; failures no longer swallowed; Admin `/api/admin/webhooks/:eventId/replay` replays safely | Verified (`serviceOwnedBot.test.ts`) |
| **Lease Safety** | `bot_identity_leases` enforces `active_session_count < max_concurrent_sessions` under Postgres `FOR UPDATE` transactions; refuses silent guest fallback on lease failure | Verified (`serviceOwnedBot.test.ts`, `botIdentity.test.ts`) |

---

## 2. Operational Recommendations Before Production Deploy

- Set `ENCRYPTION_SECRET`, `AUTH_SESSION_SECRET`, `BOT_WEBHOOK_SECRET`, and `API_AUTH_TOKEN` explicitly in production secrets (never rely on local dev fallbacks).
- Set `ALLOW_SELF_ROLE_SWITCH=false` (default unset/`false`) in production so only existing Org Admins can grant `ADMIN` roles.
- Provision a dedicated Google Workspace bot domain separate from employee Workspace before enabling SAML SSO bot logins.
