import test from 'node:test';
import assert from 'node:assert/strict';
import { bulkApprove } from './approvalPending.controller.js';

const call = async (body) => {
  let json = null;
  try { await bulkApprove({ body, user: { email: 'x@example.com' } }, { json: (o) => { json = o; } }); return { json }; }
  catch (e) { return { err: e }; }
};

test('AP-1: reject without remarks is refused (400)', async () => {
  const r = await call({ decision: 'reject', remarks: '   ', items: [{ type: 'ceo', rowNum: 5 }] });
  assert.equal(r.err?.statusCode ?? r.err?.status, 400);
  assert.match(r.err.message, /rejecting/);
});

test('AP-2: unknown decision is refused (400)', async () => {
  const r = await call({ decision: 'maybe', remarks: 'x', items: [{ type: 'ceo', rowNum: 5 }] });
  assert.equal(r.err?.statusCode ?? r.err?.status, 400);
});

test('AP-3: approve with no decision still demands remarks for refunds; reject reports decision', async () => {
  const a = await call({ remarks: '', items: [{ type: 'ceo', rowNum: 5 }] });
  assert.match(a.err.message, /approving refunds/);
  const b = await call({ decision: 'REJECT', remarks: 'no', items: [{ type: 'bogus', rowNum: 1 }] });
  assert.equal(b.json.decision, 'reject');
  assert.equal(b.json.failed, 1);
});
