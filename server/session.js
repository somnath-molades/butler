import { createHmac, timingSafeEqual } from 'node:crypto';

// Session cookie: base64url(email|issuedAtMs) . hmacSHA256(that, secret)
const b64url = (s) => Buffer.from(s, 'utf8').toString('base64url');
const unb64url = (s) => Buffer.from(s, 'base64url').toString('utf8');
const mac = (payload, secret) => createHmac('sha256', secret).update(payload).digest('base64url');

export function signSession(email, secret, now = Date.now()) {
  const payload = b64url(`${email}|${now}`);
  return `${payload}.${mac(payload, secret)}`;
}

export function verifySession(value, secret, maxAgeMs, now = Date.now()) {
  if (typeof value !== 'string' || !value.includes('.')) return null;
  const [payload, sig] = value.split('.');
  if (!payload || !sig) return null;
  const expected = mac(payload, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const [email, issued] = unb64url(payload).split('|');
  if (!email || !issued) return null;
  if (now - Number(issued) > maxAgeMs) return null;
  return { email };
}
