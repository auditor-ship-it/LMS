/**
 * Stage 4A approvals taken through the no-login review link must record the
 * approver's real email address, not a fixed label (explicit request
 * 2026-12-16: "emails id detec karo ... Akash (via review link) yah nahi
 * chhaiye hai", approver confirmed as aa@crystalgroup.in).
 *
 * The link is written into the Off-Lease Tracking sheet rather than emailed,
 * so there is no recipient to read an identity from — these tests pin down
 * the two sources that are actually honest, and that nothing invents an
 * address when neither is there.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../config/env.js';
import { _inspectionApprovalActor } from './offlease.service.js';

const original = env.offleaseInspectionApproverEmail;
function withApprover(value, fn) {
  env.offleaseInspectionApproverEmail = value;
  try { return fn(); } finally { env.offleaseInspectionApproverEmail = original; }
}

test('TC-1: the Stage 4A approver is configured out of the box', () => {
  assert.equal(original, 'aa@crystalgroup.in',
    'a missed deploy variable must not silently return approvals to an unattributed marker');
});

test('TC-2: with no session, the configured approver is recorded', () => {
  assert.equal(_inspectionApprovalActor(undefined), 'aa@crystalgroup.in');
  assert.equal(_inspectionApprovalActor(''), 'aa@crystalgroup.in');
  assert.equal(_inspectionApprovalActor(null), 'aa@crystalgroup.in');
});

test('TC-3: a signed-in reviewer is recorded by their own address', () => {
  assert.equal(_inspectionApprovalActor('Sitaram.K@crystalgroup.in'), 'sitaram.k@crystalgroup.in');
});

test('TC-4: the session wins over the configured approver', () => {
  assert.notEqual(
    _inspectionApprovalActor('someone.else@crystalgroup.in'),
    'aa@crystalgroup.in',
    'whoever actually decided must be the one recorded'
  );
});

test('TC-5: the old hardcoded label is gone for good', () => {
  withApprover('', () => {
    const got = _inspectionApprovalActor(undefined);
    assert.doesNotMatch(got, /Akash/i);
    assert.equal(got.includes('@'), false, 'a non-address must not masquerade as one');
  });
});

test('TC-6: a name is never written into an email column', () => {
  /* Both ends misconfigured to a name rather than an address. */
  withApprover('Akash', () => {
    assert.doesNotMatch(_inspectionApprovalActor('Akash'), /Akash/i);
  });
});
