function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function importAesKey(base64Key: string): Promise<CryptoKey> {
  const keyBytes = decodeBase64(base64Key);
  if (keyBytes.length !== 32) {
    throw new Error('TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  }
  return crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** Encrypts a plaintext token with AES-256-GCM as `<iv_b64>:<cipher_b64>`. */
export async function encryptToken(plaintext: string, base64Key: string): Promise<string> {
  const key = await importAesKey(base64Key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const cipherBuffer = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  return `${encodeBase64(iv)}:${encodeBase64(new Uint8Array(cipherBuffer))}`;
}

/** Decrypts an `<iv_b64>:<cipher_b64>` AES-256-GCM token string. */
export async function decryptToken(payload: string, base64Key: string): Promise<string> {
  const parts = payload.split(':');
  if (parts.length !== 2) {
    throw new Error('Invalid encrypted token format');
  }
  const key = await importAesKey(base64Key);
  const iv = decodeBase64(parts[0]);
  const cipher = decodeBase64(parts[1]);
  const plainBuffer = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return new TextDecoder().decode(plainBuffer);
}

/** Constant-time string comparison for bearer auth secrets. */
export function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}
