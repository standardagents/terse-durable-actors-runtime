// A deployment may encrypt every thread checkpoint. Bind the ciphertext to the
// actor ID so moving a row between actors cannot change who owns its secrets.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

function keyFrom(value) {
  const key = Buffer.from(value ?? '', 'base64');
  if (key.length !== 32) throw new Error('THREAD_STORAGE_KEY must be a base64-encoded 32-byte key');
  return key;
}

export function storeDocument(id: string, doc: Record<string, any>, key?: string) {
  const json = JSON.stringify(doc);
  if (!key) {
    const hasSecret = Object.keys(doc.env ?? {}).some(name => doc.envTypes?.[name] !== 'text');
    if (hasSecret || Object.keys(doc.scopedEnv ?? {}).length) {
      throw new Error('Set THREAD_STORAGE_KEY before storing secret thread environment values');
    }
    return json;
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(key), iv);
  cipher.setAAD(Buffer.from(id));
  const bytes = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), bytes.toString('base64')].join('.');
}

export function loadDocument(id: string, stored: string, key?: string) {
  if (stored.startsWith('{')) return JSON.parse(stored);
  const [version, iv, tag, bytes] = stored.split('.');
  if (version !== 'v1') throw new Error('Unknown thread storage encoding');
  const decipher = createDecipheriv('aes-256-gcm', keyFrom(key), Buffer.from(iv, 'base64'));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(bytes, 'base64')), decipher.final()]).toString('utf8'));
}
