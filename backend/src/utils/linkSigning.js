/**
 * Signing for no-login links (refund review, inspection approval, PI/Tax
 * invoice upload).
 *
 * Localhost and production share one database and one sheet, but each has its
 * own .env secret, so a link made on one was rejected by the other. Both now
 * sign with a key kept in Mongo (env.sharedLinkSecret, see
 * config/runtimeSecrets.js). A server's own .env secret is still accepted, so
 * links already sent keep working.
 */
import { signJwt, verifyJwt } from './jwtLite.js';
import { env } from '../config/env.js';

/* One key per purpose: a refund link can never verify as an invoice link. */
const sharedKey = (purpose) => (env.sharedLinkSecret ? `${env.sharedLinkSecret}:${purpose}` : '');

export function signLink(payload, purpose, ownSecret, expiresInSecs) {
  return signJwt(payload, sharedKey(purpose) || ownSecret, expiresInSecs);
}

export function verifyLink(token, purpose, ownSecret) {
  const shared = sharedKey(purpose);
  if (shared) {
    try {
      return verifyJwt(token, shared);
    } catch (e) {
      if (e.message !== 'Bad signature') throw e;
    }
  }
  return verifyJwt(token, ownSecret);
}
