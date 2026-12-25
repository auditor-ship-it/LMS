import test from 'node:test';
import assert from 'node:assert/strict';
import { runBulkApprove } from './bulkApprove.js';

const mk = () => {
  const calls = [];
  return {
    calls,
    approveRefund: async (raw, remarks) => { calls.push(['refund', raw.id, remarks]); if (raw.id === 'R-bad') throw new Error('boom'); return raw.id === 'R-done' ? 'INVALID_STATE' : 'OK'; },
    approveInspection: async (raw) => { calls.push(['insp', raw.id]); return raw.id === 'I-done' ? 'ALREADY_PROCESSED' : 'OK'; }
  };
};

test('BA-1 mixed selection (All view): every item is approved, in order, one at a time', async () => {
  const d = mk();
  const items = [{ type: 'ceo', label: 'R1', raw: { id: 'R1' } }, { type: 'insp', label: 'I1', raw: { id: 'I1' } }, { type: 'ceo', label: 'R2', raw: { id: 'R2' } }, { type: 'insp', label: 'I2', raw: { id: 'I2' } }];
  const out = await runBulkApprove(items, { ...d, remarks: 'Approved' });
  assert.deepEqual(out, { ok: 4, skipped: 0, failed: [] });
  assert.deepEqual(d.calls, [['refund', 'R1', 'Approved'], ['insp', 'I1'], ['refund', 'R2', 'Approved'], ['insp', 'I2']]);
});

test('BA-2 one failure and one already-decided do not stop the rest', async () => {
  const d = mk();
  const items = [{ type: 'ceo', label: 'bill-1', raw: { id: 'R-bad' } }, { type: 'ceo', label: 'bill-2', raw: { id: 'R-done' } }, { type: 'insp', label: 'c-3', raw: { id: 'I-done' } }, { type: 'insp', label: 'c-4', raw: { id: 'I4' } }, { type: 'ceo', label: 'bill-5', raw: { id: 'R5' } }];
  const out = await runBulkApprove(items, d);
  assert.equal(out.ok, 2);
  assert.equal(out.skipped, 2);
  assert.deepEqual(out.failed, [{ id: 'bill-1', msg: 'boom' }]);
  assert.equal(d.calls.length, 5); // all five were attempted
});

test('BA-3 progress is reported 1..n', async () => {
  const seen = [];
  await runBulkApprove([{ type: 'insp', label: 'a', raw: { id: 'a' } }, { type: 'insp', label: 'b', raw: { id: 'b' } }], { ...mk(), onProgress: (i, n) => seen.push(`${i}/${n}`) });
  assert.deepEqual(seen, ['1/2', '2/2']);
});
