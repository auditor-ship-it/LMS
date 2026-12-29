import { buildIdentityRows, buildHistoryRows, buildInvoices, buildMovements, buildEstimateTotals, buildKeyDates, buildReportSequence } from './lookupModel.js';
import { FilledStageCard, EstimateSummaryTable, HistoryTable, InvoicesSection, MovementsSection } from './LookupResult.jsx';
import { renderCellValue } from '../../components/ui/CellValue.jsx';
import { FileLink, isFileUrl } from '../../components/ui/FileLink.jsx';
import styles from './RecordReport.module.css';

/**
 * The Off-Lease record report, laid out as ONE A4-width sheet (request
 * 2026-12-28: "same things twice — remove; make this UI nice, A4 size").
 * Opened by clicking an Off-Lease ID (ContainerDetailModal). Every fact appears
 * once, in workflow order:
 *   header + identity -> key dates -> stage timeline (status/TAT of every stage)
 *   -> Stage 1, 1A, 2 Transportation (the FMS STAGE-8/9/10 data), 3 Gate In,
 *   4 Inspection (+ repair estimate), 4A, 4.5, 5 Final Billing, 6 SD Refund
 *   (+ 6A/6B/6C), 7 Payment Status, 8 Payment Done -> invoices, movements.
 * Stages not reached yet have no block — the timeline already says "Pending".
 * The PDF (lookupExport.js) prints the same sequence, so screen and PDF agree.
 */
const TONE = { ok: styles.toneOk, bad: styles.toneBad, wait: styles.toneWait };

function Section({ card }) {
  return (
    <section className={styles.section}>
      <header className={styles.secHead}>
        {card.badge && <span className={styles.badge}>{card.badge}</span>}
        <h3 className={styles.secTitle}>{card.title}</h3>
        {card.status && <span className={`${styles.status} ${TONE[card.tone] || styles.toneWait}`}>{card.status}</span>}
        {card.meta && <span className={styles.secMeta}>{card.meta}</span>}
      </header>
      {card.parts ? (
        card.parts.map((part) => (
          <div key={part.title} className={styles.part}>
            <h4 className={styles.partTitle}>{part.title}</h4>
            <dl className={styles.fields}>
              {part.fields.map(([label, value], i) => (
                <div key={`${label}-${i}`} className={styles.field}>
                  <dt>{label}</dt>
                  <dd>{isFileUrl(value) ? <FileLink url={String(value).trim()} label={label} /> : renderCellValue(value)}</dd>
                </div>
              ))}
            </dl>
          </div>
        ))
      ) : card.fields.length > 0 ? (
        <dl className={styles.fields} style={card.cols ? { gridTemplateColumns: `repeat(${card.cols}, minmax(0, 1fr))` } : undefined}>
          {card.fields.map(([label, value], i) => (
            <div key={`${label}-${i}`} className={styles.field}>
              <dt>{label}</dt>
              <dd>{isFileUrl(value) ? <FileLink url={String(value).trim()} label={label} /> : renderCellValue(value)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className={styles.empty}>{card.empty || 'No data recorded.'}</p>
      )}
    </section>
  );
}

export function RecordReport({ result }) {
  const { container, clientName, clientCode, currentStage, inOffLease, stages = [] } = result;
  const identity = buildIdentityRows(result);
  const keyDates = { key: 'dates', title: 'Key Dates', status: '', meta: '', fields: buildKeyDates(result), cols: 3 };
  const totals = buildEstimateTotals(result);
  const rawStage = (n) => stages.find((x) => x.stage === n);

  return (
    <div className={styles.paper}>
      <article className={styles.sheet}>
        <header className={styles.head}>
          <div>
            <div className={styles.container}>{container}</div>
            <div className={styles.client}>{clientName}{clientCode ? ` · ${clientCode}` : ''}</div>
          </div>
          <div className={styles.headRight}>
            <span className={styles.stagePill}>{currentStage}</span>
            <span className={styles.leaseTag}>{result.leaseId || ''}</span>
          </div>
        </header>

        <dl className={styles.identity}>
          {identity.map(([label, value]) => (
            <div key={label} className={styles.field}>
              <dt>{label}</dt>
              <dd>{value || '—'}</dd>
            </div>
          ))}
        </dl>

        <Section card={keyDates} />

        {inOffLease && stages.length > 0 && (
          <section className={styles.section}>
            <header className={styles.secHead}><h3 className={styles.secTitle}>Stage Timeline</h3></header>
            <HistoryTable rows={buildHistoryRows(result)} />
          </section>
        )}

        {buildReportSequence(result).map((e, i) => {
          if (e.type === 'card') return <Section key={e.card.key} card={e.card} />;
          if (e.type === 'estimate') return totals ? <EstimateSummaryTable key="estimate" totals={totals} /> : null;
          const raw = rawStage(e.internalStage);
          return raw ? <FilledStageCard key={`stage-${e.internalStage}-${i}`} stage={raw} /> : null;
        })}

        <InvoicesSection invoices={buildInvoices(result)} />
        <MovementsSection movements={buildMovements(result)} error={result.movementsError} />
      </article>
    </div>
  );
}
