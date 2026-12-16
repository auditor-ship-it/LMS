import test from 'node:test';
import assert from 'node:assert/strict';
import { isInspectionApprovalDecided } from './inspectionApprovalDecided.js';

test('TC-1: a recorded outcome counts as decided', () => {
  for (const s of ['Approved', 'Sent Back', 'Rejected']) {
    assert.equal(isInspectionApprovalDecided(s), true, `${s} must be decided`);
  }
});

test('TC-2: casing and stray whitespace from the sheet do not matter', () => {
  for (const s of ['approved', '  Approved  ', 'APPROVED', 'sent back', 'SENT BACK']) {
    assert.equal(isInspectionApprovalDecided(s), true, `${JSON.stringify(s)} must be decided`);
  }
});

test('TC-3: nothing decided yet leaves the decision open', () => {
  for (const s of ['', '   ', null, undefined, 'Pending']) {
    assert.equal(isInspectionApprovalDecided(s), false, `${JSON.stringify(s)} must stay actionable`);
  }
});

test('TC-4: an unknown status never locks a reviewer out', () => {
  /* Fail open: a value nobody has written yet must not hide the buttons
     from someone who genuinely still has to decide. */
  for (const s of ['In Review', 'Hold', 'Auto — No Estimate/Technician Cost', 'Approve']) {
    assert.equal(isInspectionApprovalDecided(s), false, `${s} must stay actionable`);
  }
});
