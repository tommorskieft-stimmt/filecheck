// Versleuteling van alle persoonlijke gegevens met een wachtwoord.
// AES-GCM 256 met een sleutel uit PBKDF2 (SHA-256, 310.000 rondes). De app gebruikt exact hetzelfde,
// zodat de workflow kan versleutelen en alleen jouw toestel kan ontsleutelen.

const { subtle } = globalThis.crypto;
export const SALT = 'filecheck:tommorskieft-stimmt/filecheck:v1';
export const ITERATIONS = 310000;

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

export async function deriveKey(password) {
  const base = await subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode(SALT), iterations: ITERATIONS, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export async function encrypt(key, text) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = await subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(text));
  return { filecheck: 1, iv: b64(iv), data: b64(data) };
}

export async function decrypt(key, envelope) {
  const data = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(envelope.iv) }, key, unb64(envelope.data));
  return dec.decode(data);
}

export const isEnvelope = (x) => !!x && x.filecheck === 1 && typeof x.iv === 'string' && typeof x.data === 'string';

// Mapnaam voor een route op de site, zonder dat de naam of het id van de route te zien is.
export async function dirFor(id) {
  const h = await subtle.digest('SHA-256', enc.encode(SALT + ':' + id));
  return Buffer.from(h).toString('hex').slice(0, 16);
}
