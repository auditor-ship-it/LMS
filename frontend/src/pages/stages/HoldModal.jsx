import { useEffect, useState } from 'react';
import { Modal, Button } from '../../components/ui/index.js';
import styles from './HoldModal.module.css';

/**
 * "Hold" / "Dispute" confirmation — an optional Remarks/Comment field
 * captured before the record is actually parked. Submits via
 * StagePageBase's handleHold, which calls submitHold/submitDispute.
 *
 * `mode` ('hold' | 'dispute', default 'hold') only changes the wording —
 * explicit request 2026-12-08 put Dispute alongside Hold on Stages 1-3,
 * and the two capture exactly the same thing from the user, so one modal
 * serves both rather than a near-identical copy that would drift.
 */
const MODE_TEXT = {
  hold: { title: 'Hold Record', submit: 'Move to Hold', placeholder: 'Why is this record on hold? (optional)' },
  dispute: { title: 'Dispute Record', submit: 'Mark Disputed', placeholder: 'What is disputed? (optional)' }
};

export function HoldModal({ open, item, submitting, error, onClose, onSubmit, mode = 'hold' }) {
  const [remarks, setRemarks] = useState('');

  useEffect(() => {
    if (open) setRemarks('');
  }, [open, item]);

  if (!item) return null;
  const text = MODE_TEXT[mode] || MODE_TEXT.hold;

  const handleSubmit = (e) => {
    e.preventDefault();
    onSubmit(remarks);
  };

  return (
    <Modal open={open} onClose={onClose} title={text.title} width="440px">
      <form onSubmit={handleSubmit} className={styles.form}>
        <label className={styles.field}>
          <span className={styles.label}>Container</span>
          <input type="text" value={item.row?.[0] || ''} disabled />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Remarks / Comment</span>
          <textarea
            rows={3}
            value={remarks}
            onChange={(e) => setRemarks(e.target.value)}
            placeholder={text.placeholder}
            autoFocus
          />
        </label>

        {error && <p className={styles.error}>{error}</p>}

        <div className={styles.footer}>
          <Button type="button" variant="secondary" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button type="submit" variant="primary" loading={submitting}>{text.submit}</Button>
        </div>
      </form>
    </Modal>
  );
}
