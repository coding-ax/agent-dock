import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { ConfigRepository } from '@agent-dock/agent-dock-shared';

const VOICE_KEY_MATERIAL_CONFIG_KEY = 'system.voice.key_material';
const ENCRYPTED_PREFIX = 'enc:v1:';
const HKDF_INFO = Buffer.from('agentdock:voice:secrets:v1', 'utf8');
const HKDF_SALT = Buffer.from('agentdock-voice-secret-box', 'utf8');

function deriveAesKey(rawMaterial: Buffer): Buffer {
  const derived = hkdfSync('sha256', rawMaterial, HKDF_SALT, HKDF_INFO, 32);
  return Buffer.from(derived);
}

/**
 * Lightweight AES-256-GCM secret box backed by a per-installation random key material.
 * Ensures stored Voice TTS/STT API keys in SQLite `configs` are never persisted in plaintext.
 */
export class VoiceSecretBox {
  private cachedKey?: Buffer;

  constructor(
    private readonly config: ConfigRepository,
    private readonly fixedSecret?: string
  ) {}

  private async resolveKey(): Promise<Buffer> {
    if (this.cachedKey) return this.cachedKey;
    if (this.fixedSecret && this.fixedSecret.trim()) {
      this.cachedKey = deriveAesKey(Buffer.from(this.fixedSecret.trim(), 'utf8'));
      return this.cachedKey;
    }
    const existing = await this.config.get(VOICE_KEY_MATERIAL_CONFIG_KEY);
    if (existing && existing.trim()) {
      this.cachedKey = deriveAesKey(Buffer.from(existing.trim(), 'base64url'));
      return this.cachedKey;
    }
    const generated = randomBytes(32);
    await this.config.set(VOICE_KEY_MATERIAL_CONFIG_KEY, generated.toString('base64url'));
    this.cachedKey = deriveAesKey(generated);
    return this.cachedKey;
  }

  async encrypt(plaintext: string): Promise<string> {
    const trimmed = plaintext.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith(ENCRYPTED_PREFIX)) return trimmed;
    const key = await this.resolveKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENCRYPTED_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
  }

  async decrypt(stored: string | undefined): Promise<string> {
    if (!stored || !stored.trim()) return '';
    const trimmed = stored.trim();
    if (!trimmed.startsWith(ENCRYPTED_PREFIX)) {
      // Backwards-compatible read if an older manual entry was written unencrypted
      return trimmed;
    }
    const rest = trimmed.slice(ENCRYPTED_PREFIX.length);
    const parts = rest.split(':');
    if (parts.length !== 3) return '';
    try {
      const key = await this.resolveKey();
      const iv = Buffer.from(parts[0]!, 'base64url');
      const tag = Buffer.from(parts[1]!, 'base64url');
      const ciphertext = Buffer.from(parts[2]!, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return decrypted.toString('utf8');
    } catch {
      return '';
    }
  }
}

export function isEncryptedVoiceSecret(value: string | undefined): boolean {
  return Boolean(value && value.startsWith(ENCRYPTED_PREFIX));
}

export function maskVoiceSecret(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 6) return '••••••';
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-3)}`;
}

export function redactVoiceSecrets(text: string, secrets: ReadonlyArray<string | undefined>): string {
  let out = text;
  for (const raw of secrets) {
    const secret = raw?.trim();
    if (!secret || secret.length < 4) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}
