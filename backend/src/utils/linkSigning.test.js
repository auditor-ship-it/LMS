import test from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../config/env.js';
import { signJwt } from './jwtLite.js';
import { signLink, verifyLink } from './linkSigning.js';

const withShared = (value, fn) => () => {
  const before = env.sharedLinkSecret;
  env.sharedLinkSecret = value;
  try { fn(); } finally { env.sharedLinkSecret = before; }
};

test('LS-1 a link made with one .env secret verifies on a server with another', withShared('shared', () => {
  const token = signLink({ rowNum: 4 }, 'refund', 'local-secret', 60);
  assert.equal(verifyLink(token, 'refund', 'production-secret').rowNum, 4);
}));
test('LS-2 links already signed with the server own secret still verify', withShared('shared', () => {
  const token = signJwt({ rowNum: 4 }, 'production-secret', 60);
  assert.equal(verifyLink(token, 'refund', 'production-secret').rowNum, 4);
}));
test('LS-3 a link for one purpose is rejected for another', withShared('shared', () => {
  const token = signLink({ rowNum: 4 }, 'refund', 'own', 60);
  assert.throws(() => verifyLink(token, 'inspection', 'own'), /Bad signature/);
}));
test('LS-4 an expired link stays expired', withShared('shared', () => {
  const token = signLink({ rowNum: 4 }, 'refund', 'own', -10);
  assert.throws(() => verifyLink(token, 'refund', 'own'), /Token expired/);
}));
test('LS-5 without a shared key the own secret is used as before', withShared('', () => {
  const token = signLink({ rowNum: 4 }, 'refund', 'own', 60);
  assert.equal(verifyLink(token, 'refund', 'own').rowNum, 4);
  assert.throws(() => verifyLink(token, 'refund', 'other'), /Bad signature/);
}));
