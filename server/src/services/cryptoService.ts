import crypto from 'node:crypto';

const LEGACY_DEV_KEY = 'sampark-saathi-default-dev-secret-key-32b';

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

function getConfiguredSecret(): string | undefined {
  return process.env.OAUTH_TOKEN_ENCRYPTION_KEY || process.env.CALENDAR_TOKEN_ENCRYPTION_KEY || undefined;
}

// Master key derivation: require explicit key in production, allow deterministic dev key in non-production
function getEncryptionKey(): Buffer {
  const configured = getConfiguredSecret();
  if (configured) return deriveKey(configured);
  if (process.env.NODE_ENV === 'production') {
    throw new Error('OAUTH_TOKEN_ENCRYPTION_KEY or CALENDAR_TOKEN_ENCRYPTION_KEY must be set in production.');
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
 * Encrypt plaintext (e.g. Google OAuth refresh token) using AES-256-GCM
 * Format: iv:authTag:ciphertext (base64)
 */
export function encryptToken(plainText: string): string {
  if (!plainText) return '';
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  let encrypted = cipher.update(plainText, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  const authTag = cipher.getAuthTag().toString('base64');

  return `${iv.toString('base64')}:${authTag}:${encrypted}`;
}

/**
 * Decrypt ciphertext produced by encryptToken using AES-256-GCM.
 * Tries configured key first, with a single fallback to the legacy dev key during migration.
 */
export function decryptToken(encryptedPayload: string): string {
  if (!encryptedPayload) return '';
  const parts = encryptedPayload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted payload format. Expected iv:authTag:ciphertext');
  }

  const [ivBase64, authTagBase64, cipherBase64] = parts;
  const iv = Buffer.from(ivBase64, 'base64');
  const authTag = Buffer.from(authTagBase64, 'base64');

  const configured = getConfiguredSecret();
  const primarySecret = configured || LEGACY_DEV_KEY;

  try {
    return decryptWithKey(iv, authTag, cipherBase64, deriveKey(primarySecret));
  } catch (err) {
    const canFallbackToLegacy =
      Boolean(configured) &&
      configured !== LEGACY_DEV_KEY &&
      process.env.ALLOW_LEGACY_DEV_KEY_MIGRATION !== 'false';
    if (!canFallbackToLegacy) {
      throw err;
    }
    return decryptWithKey(iv, authTag, cipherBase64, deriveKey(LEGACY_DEV_KEY));
  }
}

/**
 * Generate a cryptographically secure random string for OAuth state / webhook tokens
 */
export function generateSecureToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}
