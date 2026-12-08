import crypto from 'node:crypto';

const LEGACY_DEV_KEY = 'sampark-saathi-default-dev-secret-key-32b';

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

function getConfiguredSecret(purpose: 'oauth' | 'bot_session' = 'oauth'): string | undefined {
  if (purpose === 'bot_session' && process.env.BOT_SESSION_ENCRYPTION_KEY) {
    return process.env.BOT_SESSION_ENCRYPTION_KEY;
  }
  return process.env.OAUTH_TOKEN_ENCRYPTION_KEY || process.env.CALENDAR_TOKEN_ENCRYPTION_KEY || undefined;
}

// Master key derivation: require explicit key in production, allow deterministic dev key in non-production
function getEncryptionKey(purpose: 'oauth' | 'bot_session' = 'oauth'): Buffer {
  const configured = getConfiguredSecret(purpose);
  if (configured) return deriveKey(configured);
  if (process.env.NODE_ENV === 'production') {
    throw new Error('OAUTH_TOKEN_ENCRYPTION_KEY or BOT_SESSION_ENCRYPTION_KEY must be set in production.');
  }
  return deriveKey(LEGACY_DEV_KEY);
}

function decryptWithKey(iv: Buffer, authTag: Buffer, cipherBase64: string, key: Buffer): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(cipherBase64, 'base64', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

/**
 * Encrypt plaintext (e.g. Google OAuth refresh token or bot session cookies) using AES-256-GCM
 * Format: iv:authTag:ciphertext (base64)
 */
export function encryptToken(plainText: string, purpose: 'oauth' | 'bot_session' = 'oauth'): string {
  if (!plainText) return '';
  const key = getEncryptionKey(purpose);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  let encrypted = cipher.update(plainText, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  const authTag = cipher.getAuthTag().toString('base64');

  return `${iv.toString('base64')}:${authTag}:${encrypted}`;
}

/**
 * Decrypt ciphertext produced by encryptToken using AES-256-GCM.
 * Never falls back to LEGACY_DEV_KEY in production unless ALLOW_LEGACY_DEV_KEY_MIGRATION === 'true'.
 */
export function decryptToken(encryptedPayload: string, purpose: 'oauth' | 'bot_session' = 'oauth'): string {
  if (!encryptedPayload) return '';
  const parts = encryptedPayload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted payload format. Expected iv:authTag:ciphertext');
  }

  const [ivBase64, authTagBase64, cipherBase64] = parts;
  const iv = Buffer.from(ivBase64, 'base64');
  const authTag = Buffer.from(authTagBase64, 'base64');

  const configured = getConfiguredSecret(purpose);
  const sharedOauthSecret = getConfiguredSecret('oauth');
  const primarySecret =
    configured || (process.env.NODE_ENV === 'production' ? '' : LEGACY_DEV_KEY);
  if (!primarySecret) {
    throw new Error('Missing production encryption secret.');
  }

  try {
    return decryptWithKey(iv, authTag, cipherBase64, deriveKey(primarySecret));
  } catch (err) {
    if (purpose === 'bot_session' && sharedOauthSecret && sharedOauthSecret !== primarySecret) {
      try {
        return decryptWithKey(iv, authTag, cipherBase64, deriveKey(sharedOauthSecret));
      } catch {
        // fall through to explicit dev migration check
      }
    }
    const allowLegacyFallback =
      purpose === 'bot_session'
        ? process.env.NODE_ENV !== 'production'
          ? process.env.ALLOW_LEGACY_DEV_KEY_MIGRATION !== 'false'
          : process.env.ALLOW_LEGACY_DEV_KEY_MIGRATION === 'true'
        : process.env.ALLOW_LEGACY_DEV_KEY_MIGRATION !== 'false';
    const canFallbackToLegacy =
      allowLegacyFallback && Boolean(configured) && configured !== LEGACY_DEV_KEY;
    if (!canFallbackToLegacy) {
      throw err;
    }
    return decryptWithKey(iv, authTag, cipherBase64, deriveKey(LEGACY_DEV_KEY));
  }
}

export function encryptBotCredentials(plainText: string): string {
  return encryptToken(plainText, 'bot_session');
}

export function decryptBotCredentials(encryptedPayload: string): string {
  return decryptToken(encryptedPayload, 'bot_session');
}

/**
 * Generate a cryptographically secure random string for OAuth state / webhook tokens
 */
export function generateSecureToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}
