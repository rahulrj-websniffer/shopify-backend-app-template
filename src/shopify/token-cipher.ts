import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM with a keyring.
 *
 * Stored format: `v2.<keyId>.<iv>.<tag>.<ciphertext>` (base64url parts).
 * The additional authenticated data binds each value to its key ID, shop and
 * column, so a value copied onto another shop's row, or into the other token
 * column, fails to decrypt.
 *
 * Rotation: add the new key to the ring and make it primary. New writes use
 * it; old values still decrypt with the key their ID names. Remove a key only
 * after `npm run tokens:reencrypt` (or ordinary refreshes) has rewritten every row.
 *
 * `v1.<iv>.<tag>.<ciphertext>` values from the original auth module (single
 * key, AAD = context only) still decrypt with TOKEN_ENCRYPTION_LEGACY_KEY_ID.
 */
export class TokenCipher {
  constructor(
    private readonly keys: ReadonlyMap<string, Buffer>,
    private readonly primaryKeyId: string,
    private readonly legacyKeyId?: string,
  ) {
    for (const [id, key] of keys) {
      if (key.length !== 32) throw new Error(`Token key ${id} must be 32 bytes`);
    }
    if (!keys.has(primaryKeyId)) throw new Error('Primary token key is not in the keyring');
    if (legacyKeyId && !keys.has(legacyKeyId)) throw new Error('Legacy token key is not in the keyring');
  }

  encrypt(plain: string, context: string): string {
    const key = this.keys.get(this.primaryKeyId)!;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad(this.primaryKeyId, context));
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v2', this.primaryKeyId, b64(iv), b64(cipher.getAuthTag()), b64(data)].join('.');
  }

  decrypt(value: string, context: string): string {
    const parts = value.split('.');
    if (parts[0] === 'v2' && parts.length === 5) {
      const [, keyId, iv, tag, data] = parts as [string, string, string, string, string];
      return this.open(this.keyFor(keyId), aad(keyId, context), iv, tag, data);
    }
    if (parts[0] === 'v1' && parts.length === 4) {
      if (!this.legacyKeyId) throw new Error('v1 token value found but TOKEN_ENCRYPTION_LEGACY_KEY_ID is not set');
      const [, iv, tag, data] = parts as [string, string, string, string];
      return this.open(this.keyFor(this.legacyKeyId), Buffer.from(context), iv, tag, data);
    }
    throw new Error('Unknown token encryption format');
  }

  /** Key ID a stored value was written with (for rotation progress checks). */
  static keyIdOf(value: string): string | null {
    const parts = value.split('.');
    return parts[0] === 'v2' ? (parts[1] ?? null) : parts[0] === 'v1' ? 'v1' : null;
  }

  needsReencryption(value: string): boolean {
    return TokenCipher.keyIdOf(value) !== this.primaryKeyId;
  }

  private keyFor(keyId: string): Buffer {
    const key = this.keys.get(keyId);
    if (!key) throw new Error(`Token was encrypted with key "${keyId}", which is not in TOKEN_ENCRYPTION_KEYS`);
    return key;
  }

  private open(key: Buffer, additional: Buffer, iv: string, tag: string, data: string): string {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'), { authTagLength: 16 });
    decipher.setAAD(additional);
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  }
}

function aad(keyId: string, context: string): Buffer {
  return Buffer.from(`v2|${keyId}|${context}`);
}

function b64(buf: Buffer): string {
  return buf.toString('base64url');
}
