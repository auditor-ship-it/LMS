/**
 * The Off-Lease Tracking header row, captured from the live sheet.
 *
 * GENERATED — do not hand-edit. Every column index in offlease.service.js is
 * positional, so this array must mirror row 1 exactly; a stale copy makes the
 * app read and write the wrong columns.
 *
 * Regenerate after ANY column is added, removed or moved in the sheet:
 *   node -e "import('./src/services/googleSheets.service.js').then(async m=>{ \
 *     const r=(await m.getRange('Off-Lease Tracking','A1:KZ1'))[0]||[]; \
 *     require('fs').writeFileSync('headers.json',JSON.stringify(r.map(h=>String(h??'').trim()))) })"
 *
 * Captured 289 columns on 2026-08-11, after the manual column
 * deletions. Indices 257..288 are a duplicated tail that _ensureOffLeaseSheet()
 * appended when the sheet was briefly narrower than this array; they carry no
 * data and nothing maps to them.
 *
 * Index 289 ("Source DO No") is a DELIBERATE, hand-added exception to the
 * "generated, do not hand-edit" rule above — added 2026-08-28 by the app
 * itself, not captured from an existing live column. It's the app's own new
 * bookkeeping field (see OL_SOURCE_DO_COL in offlease.service.js), written
 * once when a row is created automatically from a Stage 8 FMS "Offlease"
 * movement record, so a later sync can tell "already linked" from "new" by
 * DO number without re-scanning the whole external sheet. _ensureOffLeaseSheet()
 * widens the live sheet's header row to match this array already, so this
 * column gets created there automatically — no manual sheet edit needed. If
 * this file is ever regenerated from the live header row, keep this entry.
 *
 * Indices 290..297 ("Move To Stage ...") are the same kind of deliberate,
 * hand-added exception — added 2026-08-28 for the Stage 2 "Move To Stage" /
 * "Send Back" action (see OL_MOVE_REASON_COL etc. in offlease.service.js).
 * Recorded on the row itself rather than reusing the Transportation stage's
 * own status column (99, "Other Charges [Loading/Crane/Labor]" — a real
 * financial field, not a status flag). These 8 columns hold only the
 * CURRENT live move state and are cleared on Send Back; the permanent
 * audit trail lives in a separate append-only sheet — see
 * offleaseMoveHistory.service.js.
 *
 * Indices 317..324 ("Transportation PO", "Transportation PO Amount",
 * "Transportation PO Required", "Invoice Amount", "Invoice Upload",
 * "Invoice Date", "Invoice Remarks", "Invoice No") are the same kind of
 * deliberate, hand-added exception — added 2026-09-04 for Stage 1 (Off-Lease
 * Intimation)'s conditional Transportation PO / Invoice fields, shown in
 * the UI as the "Stage 1.1" section (see OL_STAGE1_EXTRA_COLS in
 * offlease.service.js). Verified as the sheet's true next-free columns
 * before adding — 298..304 look like a gap in this array but are NOT free
 * (298/299 = Move To Stage's own client-scope/arrival-date columns,
 * 300..302 = Hold, 303/304 = Off-Lease Tracking Remarks/Requested By — all
 * already in live use, just not individually commented here).
 *
 * Index 325 ("Invoice Additional (JSON)") is the same kind of deliberate,
 * hand-added exception — added 2026-09-17 for the Stage 1.1 tab's "+ Add
 * Invoice" button (every invoice after the first, as one JSON array; see
 * OL_STAGE1_EXTRA_COLS's own doc comment in offlease.service.js).
 *
 * Indices 326..331 ("Transportation Amount Paid", "Total Outstanding Paid",
 * "Inspection/Quotation Amount Paid", "Inspection/Quotation Payment Proof",
 * "Transportation Payment Proof", "Total Outstanding Payment Proof") are the
 * same kind of deliberate, hand-added exception — added 2026-09-17 for
 * Stage 6 (FMS Closure)'s own payment-confirmation questions (see
 * OL_STAGE8_EXTRA_COLS in offlease.service.js); the last two added same day
 * once the proof-upload-on-Yes behavior was extended to all three questions.
 *
 * Indices 332..335 ("LR Return Transportation Remark", "LR Return
 * Transportation Timestamp", "LR Return Transportation User", "LR Return
 * Transportation Status") are the same kind of deliberate, hand-added
 * exception — added 2026-09-18 as the new internal Stage 10's own Remark/
 * Timestamp/User/Status quad (see OL_STAGE_INFO[10] in offlease.service.js).
 * Internal stage 10 displays as "Stage 3" — see OL_ACTIVE_STAGE_NUMS.
 *
 * Index 336 ("Container Photos (PDF)") is the same kind of deliberate,
 * hand-added exception — added 2026-09-23 for Stage 1's "Container Photos"
 * field: several photos picked at once, combined client-side into one PDF
 * before upload (ImagesToPdfFieldInput in StageDetailModal.jsx) so Stage 1A
 * only ever has one file to open (see getOffLeaseApprovalData's
 * displayIndices/displayHeaders in offlease.service.js, which surface it
 * there).
 *
 * Index 337 ("Client to Client - New Client Name") is the same kind of
 * deliberate, hand-added exception — added 2026-09-23 for Stage 1A's own
 * "Client to Client" decision (alongside Approve/Send Back/Reject): the
 * container is going straight to a different client instead of physically
 * returning, so it's recorded here and the Approval Status column gets
 * "Client to Client" instead of "Approved" — which deliberately keeps it OUT
 * of Stage 2 onward's queues (see the intimation-approval gate check in
 * getOffLeaseData) while still updating the Master workbook to Off-Lease,
 * same as a normal Approve (see saveOffLeaseApprovalClientToClient).
 *
 * Indices 338..344 ("Client to Client - Pending DO Number", "...Pending New
 * Client Name", "...Pending Remarks", "...Pending Lifting Date", "...Pending
 * Move To Stage Target", "...Pending Submitted By", "...Pending Submitted
 * Timestamp") are the same kind of deliberate, hand-added exception — added
 * 2026-09-24 for Stage 2 (Transportation)'s OWN "Client to Client" Move To
 * Stage reason (a completely separate feature from Stage 1A's, above,
 * despite the similar name): explicit request that Client to Client no
 * longer jump the container out of Transportation immediately. Submitting it
 * now only fills THESE pending columns (a draft, holding a manually-entered
 * DO Number) — the real OL_MOVE_* columns (290-297, "Move To Stage ...")
 * stay blank, so _isMovedOut(row) stays false and the container correctly
 * keeps showing in Transportation's own pending queue. A background job
 * (checkPendingClientToClientMoves, offlease.service.js) matches the pending
 * DO Number against STAGE-8 on a cadence, and once found, copies this draft
 * into the real OL_MOVE_* columns to actually execute the jump — see
 * saveOffLeaseMoveToStageClientToClientPending's doc comment.
 */
export const OL_HEADERS = [
  "Container No", "Lease ID", "Size", "Type",
  "Client Code", "Client Name", "Location", "Deployed Date",
  "Valid Upto", "Rate", "OL Intimation Date", "OL Date",
  "Email Notification URL", "Final Billing Date", "Stage 1 Remark", "Stage 1 Timestamp",
  "Stage 1 User", "Stage 1 Status", "Lifting Date", "Arrival Date",
  "Stage 2 Remark", "Stage 2 Timestamp", "Stage 2 User", "Stage 2 Status",
  "Container Received Date", "Stage 3 Remark", "Stage 3 Timestamp", "Stage 3 User",
  "Stage 3 Status", "Rentals Billed Till Date", "Outstanding Amount", "Date Billed Till",
  "Est Repair Charges Billed", "Transport Cost Billed", "Adjust Security Deposit", "Security Deposit Amount",
  "Last Date Of Billing", "Accrued Rental Amount", "Accrued Rental Date", "Reconcile Billing Cycle",
  "Approval From", "Stage 4 Remark", "Stage 4 Timestamp", "Stage 4 User",
  "Stage 4 Status", "Vehicle Placed By", "Quotation Number", "Order Received Number",
  "DO Number", "Vehicle No", "Cash Memo Number", "Cash Memo Date",
  "Cash Memo Received Date", "Vehicle Reached at Pick-up", "Loading City", "Destination City",
  "Loading Date", "Transit Days", "Km", "Expected Delivery Date",
  "Size", "Container Type", "Quantity", "Vehicle Type",
  "Movement Type", "Transportation Type", "Container Number", "WT",
  "Pick-up Address", "Delivery Address", "Delivery Pin Code", "Customer Name",
  "Driver Photo", "Payment Type", "Payment Terms", "Immediate Payment",
  "Payment Due Date", "Other Charges", "Detention Charge", "Less Late Delivery",
  "Crane/Hydra Charge", "Unloading Labour", "Cleaning Charge", "Collection Memo",
  "LR Scanned Copy", "Vehicle Name Plate", "Container Photo", "Door Photo",
  "Inside Full View", "Machine Photo", "Full Video", "Bill",
  "Driving Licence", "RC Book", "Transporter Name", "Freight Cost",
  "Stage 6 Remark", "Stage 6 Timestamp", "Stage 6 User", "Stage 6 Status",
  "Billing & Filing", "FMS Closure", "All Docs Uploaded to FMS", "Stage 7 Remark",
  "Stage 7 Timestamp", "Stage 7 User", "Stage 7 Status", "Intimation Approval Status",
  "Intimation Approval Timestamp", "Intimation Approval User", "Intimation Approval Remarks", "Move to Container master",
  "Email ID", "Mail Status", "Gate Status", "Gate Date",
  "Gate Location", "Gate Transporter Name", "Gate Transporter Number", "Gate Vehicle Number",
  "Gate LR Copy", "Gate Photo: Left Side", "Gate Photo: Right Side", "Gate Photo: Back View",
  "Gate Photo: Inside Front", "Gate Photo: Inside Rear", "Gate Photo: Roof", "Gate Photo: Floor",
  "Gate Photo: Door Lock", "Gate Photo: Container Close Up", "Gate Repair Required", "Gate Est Budget",
  "Stage 8 Remark", "Stage 8 Timestamp", "Stage 8 User", "Stage 8 Status",
  "Insp Outside/Undercarriage Status", "Insp Outside/Undercarriage Estimate", "Insp Outside/Undercarriage Photo", "Insp Inside and Outside Doors Status",
  "Insp Inside and Outside Doors Estimate", "Insp Inside and Outside Doors Photo", "Insp Right Side Status", "Insp Right Side Estimate",
  "Insp Right Side Photo", "Insp Left Side Status", "Insp Left Side Estimate", "Insp Left Side Photo",
  "Insp Front Wall Status", "Insp Front Wall Estimate", "Insp Front Wall Photo", "Insp Ceiling/Roof Status",
  "Insp Ceiling/Roof Estimate", "Insp Ceiling/Roof Photo", "Insp Floor (Inside) Status", "Insp Floor (Inside) Estimate",
  "Insp Floor (Inside) Photo", "Insp Contamination Status", "Insp Contamination Estimate", "Insp Contamination Photo",
  "Insp Curtain Status", "Insp Curtain Estimate", "Insp Curtain Photo", "Insp Tube Light Status",
  "Insp Tube Light Estimate", "Insp Tube Light Photo", "Insp Mantrap Status", "Insp Mantrap Estimate",
  "Insp Mantrap Photo", "Insp Outside/Undercarriage Remark", "Insp Inside and Outside Doors Remark", "Insp Right Side Remark",
  "Insp Left Side Remark", "Insp Front Wall Remark", "Insp Ceiling/Roof Remark", "Insp Floor (Inside) Remark",
  "Insp Contamination Remark", "Insp Curtain Remark", "Insp Tube Light Remark", "Insp Mantrap Remark",
  "Machine Compressor Status", "Machine Compressor Estimate", "Machine Compressor Photo", "Machine Compressor Remark",
  "Machine Condenser Coil Status", "Machine Condenser Coil Estimate", "Machine Condenser Coil Photo", "Machine Condenser Coil Remark",
  "Machine Evaporator Coil Status", "Machine Evaporator Coil Estimate", "Machine Evaporator Coil Photo", "Machine Evaporator Coil Remark",
  "Machine Condenser Fan Status", "Machine Condenser Fan Estimate", "Machine Condenser Fan Photo", "Machine Condenser Fan Remark",
  "Machine Evaporator Fan Status", "Machine Evaporator Fan Estimate", "Machine Evaporator Fan Photo", "Machine Evaporator Fan Remark",
  "Machine Controller / Microprocessor Status", "Machine Controller / Microprocessor Estimate", "Machine Controller / Microprocessor Photo", "Machine Controller / Microprocessor Remark",
  "Machine Power Cable & Plug Status", "Machine Power Cable & Plug Estimate", "Machine Power Cable & Plug Photo", "Machine Power Cable & Plug Remark",
  "Machine Refrigerant Gas Charge Status", "Machine Refrigerant Gas Charge Estimate", "Machine Refrigerant Gas Charge Photo", "Machine Refrigerant Gas Charge Remark",
  "Machine Temperature Sensors / Probes Status", "Machine Temperature Sensors / Probes Estimate", "Machine Temperature Sensors / Probes Photo", "Machine Temperature Sensors / Probes Remark",
  "Unused (reserved)", "Marked (legacy, unused)", "Machine Defrost System Status", "Machine Defrost System Estimate",
  "Machine Defrost System Photo", "Machine Defrost System Remark", "Insp Gasket Door Status", "Insp Gasket Door Estimate",
  "Insp Gasket Door Photo", "Insp Gasket Door Remark", "Machine Cable 4 Core 4mm 18Mtr Status", "Machine Cable 4 Core 4mm 18Mtr Estimate",
  "Machine Cable 4 Core 4mm 18Mtr Photo", "Machine Cable 4 Core 4mm 18Mtr Remark", "Machine Motor Condition Status", "Machine Motor Condition Estimate",
  "Machine Motor Condition Photo", "Machine Motor Condition Remark", "Machine Contractor Status", "Machine Contractor Estimate",
  "Machine Contractor Photo", "Machine Contractor Remark", "Machine ISO Plug Status", "Machine ISO Plug Estimate",
  "Machine ISO Plug Photo", "Machine ISO Plug Remark", "Machine Technician Hours", "Machine Technician Cost",
  "Cabin Fan Available", "Cabin LED Available", "Cabin 5 Amp Switch Available", "Cabin Window Available",
  "Cabin 15A Switch Available", "Cabin Bulkhead Available", "Cabin AC Point Available", "Cabin MCB Available",
  "Cabin Manager Table Available", "Cabin Table Available", "Cabin Overhead Storage Available", "Cabin Chair Available",
  "Cabin Partition Available", "Insp Gasket Door Remark", "Machine Cable 4 Core 4mm 18Mtr Status", "Machine Cable 4 Core 4mm 18Mtr Estimate",
  "Machine Cable 4 Core 4mm 18Mtr Photo", "Machine Cable 4 Core 4mm 18Mtr Remark", "Machine Motor Condition Status", "Machine Motor Condition Estimate",
  "Machine Motor Condition Photo", "Machine Motor Condition Remark", "Machine Contractor Status", "Machine Contractor Estimate",
  "Machine Contractor Photo", "Machine Contractor Remark", "Machine ISO Plug Status", "Machine ISO Plug Estimate",
  "Machine ISO Plug Photo", "Machine ISO Plug Remark", "Machine Technician Hours", "Machine Technician Cost",
  "Cabin Fan Available", "Cabin LED Available", "Cabin 5 Amp Switch Available", "Cabin Window Available",
  "Cabin 15A Switch Available", "Cabin Bulkhead Available", "Cabin AC Point Available", "Cabin MCB Available",
  "Cabin Manager Table Available", "Cabin Table Available", "Cabin Overhead Storage Available", "Cabin Chair Available",
  "Cabin Partition Available", "Source DO No",
  "Move To Stage Reason", "Move To Stage New Client Name", "Move To Stage Remarks", "Move To Stage By", "Move To Stage Timestamp",
  "Move To Stage Comment / Type", "Move To Stage Date", "Move To Stage Jump Target", "Move To Stage Client Scope",
  "Move To Stage Arrival Date",
  "Hold Timestamp", "Hold By", "Hold Remarks",
  "Off-Lease Tracking Remarks", "Off-Lease Requested By",
  "Billing Rentals Billed Upto Last Date", "Billing Outstanding Amount", "Billing Date Billed Till",
  "Billing Estimated Repair Charges", "Billing Transport Cost Billed", "Billing Adjust Security Deposit",
  "Billing Security Deposit Amount", "Billing Last Date Of Billing", "Billing Accrued Rental Amount",
  "Billing Accrued Rental Amount Date", "Billing Reconcile Entire Cycle", "Billing Remark",
  "Transportation PO", "Transportation PO Amount", "Transportation PO Required",
  "Invoice Amount", "Invoice Upload", "Invoice Date", "Invoice Remarks", "Invoice No",
  "Invoice Additional (JSON)",
  "Transportation Amount Paid", "Total Outstanding Paid", "Inspection/Quotation Amount Paid", "Inspection/Quotation Payment Proof",
  "Transportation Payment Proof", "Total Outstanding Payment Proof",
  "LR Return Transportation Remark", "LR Return Transportation Timestamp", "LR Return Transportation User", "LR Return Transportation Status",
  "Container Photos (PDF)", "Client to Client - New Client Name",
  "Client to Client - Pending DO Number", "Client to Client - Pending New Client Name",
  "Client to Client - Pending Remarks", "Client to Client - Pending Lifting Date",
  "Client to Client - Pending Move To Stage Target", "Client to Client - Pending Submitted By",
  "Client to Client - Pending Submitted Timestamp",
  /* Indices 345-347 — same kind of deliberate, hand-added exception as 289
     and 290-297 above: added 2026-10-01 for Stage 6 (SD Refunds, internal
     stage 11 — see OL_STAGE_INFO[11] in offlease.service.js), not captured
     from an existing live column. _ensureOffLeaseSheet() widens the live
     sheet to match this array's new length and creates these columns there
     automatically — no manual sheet edit needed. Keep these 3 entries if
     this file is ever regenerated from the live header row. */
  "SD Refunds Timestamp", "SD Refunds User", "SD Refunds Status",
  /* Indices 348-351 — same deliberate, hand-added exception as 345-347
     above: added 2026-10-03 for Stage 7's own VR/UTR payment pipeline (see
     OL_VR_STATUS_COL/OL_UTR_NUMBER_COL in offlease.service.js). Keep these
     4 entries if this file is ever regenerated from the live header row. */
  "VR Status", "VR Timestamp", "VR User", "UTR Number",
  /* Index 352 — same deliberate, hand-added exception as above: added
     2026-10-17 for Stage 1's own "Final Billing Remark" field (col_352,
     OL_FINAL_BILLING_REMARK_COL in offlease.service.js), a dedicated
     remark distinct from the generic "Stage 1 Remark" (col_14) — only
     meant to explain why Final Billing Date isn't exactly one month after
     OL Intimation Date. Keep this entry if this file is ever regenerated
     from the live header row. */
  "Final Billing Remark",
  /* Index 353 — same deliberate, hand-added exception as above: added
     2026-10-29 (explicit request, "add the sd amounts", re-added after a
     momentary revert the same day) for Stage 1's own "SD Amount" field
     (col_353, OL_SD_AMOUNT_COL in offlease.service.js) — the security
     deposit amount on file at intimation time, captured early rather than
     only at Stage 5 Final Billing's own, separate "Security Deposit
     Amount" column (col_35) or Stage 6's "SD Amount to be Refunded"
     (refunds.service.js) — neither of those is filled yet this early in
     the process. Keep this entry if this file is ever regenerated from the
     live header row. */
  "SD Amount",
  /* Indices 354-355 — same deliberate, hand-added exception as above: added
     2026-10-30 for Transportation's "Move To Stage" Reason = "Purchased"
     path (col_354/355, OL_MOVE_NEW_ORDER_NO_COL/OL_MOVE_PROOF_FILE_COL in
     offlease.service.js) — the new Order No a sold container's purchase
     was billed under, and a proof document (invoice/sale confirmation).
     Keep these 2 entries if this file is ever regenerated from the live
     header row. */
  "Move New Order No", "Move Proof File",
  /* Index 356 — same deliberate, hand-added exception as above: added
     2026-10-30 for Stage 5's (Billing Reconciliation) own "Ledger" file
     upload (col_356, OL_BILLING_LEDGER_COL in offlease.service.js). Keep
     this entry if this file is ever regenerated from the live header row. */
  "Billing Ledger",
  /* Index 357 — same deliberate, hand-added exception as above: added
     2026-10-30, same batch as "Billing Ledger" above, for Stage 5's own
     "Final Payable Amount (post adjustment, if any)" field (col_357,
     OL_FINAL_PAYABLE_AMOUNT_COL in offlease.service.js). Keep this entry
     if this file is ever regenerated from the live header row. */
  "Final Payable Amount",
  /* Index 358 — same deliberate, hand-added exception as above: added
     2026-11-13 for Stage 3's (Inspection Checklist, UI "Stage 4") own
     compulsory "Email ID" field (col_358, OL_STAGE3_EMAIL_COL in
     offlease.service.js) — the submission notification email goes TO this
     address. Keep this entry if this file is ever regenerated from the
     live header row. */
  "Stage 4 Email ID",
  /* Indices 359-397 — same deliberate, hand-added exception as above: added
     2026-11-16 (explicit request: "qty se available kam hota hai tho...
     good damage missing... not working good raha tho upload and remarks
     nahi open hoga") — three new columns PER Site Cabin fitting item
     (Condition / Photo / Remark, OL_CABIN_ITEMS in offlease.service.js),
     shown only once that item's Available count falls short of its
     expected Qty, mirroring the Inspection Checklist's own Status/Photo/
     Remark pattern for a damaged point. 13 items x 3 columns, in the same
     order as OL_CABIN_ITEMS (Fan, LED, 5 Amp Switch, Window, 15A Switch,
     Bulkhead, AC point, MCB, Manager Table, Table, Overhead Storage, Chair,
     Partition). Keep these 39 entries if this file is ever regenerated from
     the live header row. */
  "Cabin Fan Condition", "Cabin Fan Photo", "Cabin Fan Remark",
  "Cabin LED Condition", "Cabin LED Photo", "Cabin LED Remark",
  "Cabin 5 Amp Switch Condition", "Cabin 5 Amp Switch Photo", "Cabin 5 Amp Switch Remark",
  "Cabin Window Condition", "Cabin Window Photo", "Cabin Window Remark",
  "Cabin 15A Switch Condition", "Cabin 15A Switch Photo", "Cabin 15A Switch Remark",
  "Cabin Bulkhead Condition", "Cabin Bulkhead Photo", "Cabin Bulkhead Remark",
  "Cabin AC Point Condition", "Cabin AC Point Photo", "Cabin AC Point Remark",
  "Cabin MCB Condition", "Cabin MCB Photo", "Cabin MCB Remark",
  "Cabin Manager Table Condition", "Cabin Manager Table Photo", "Cabin Manager Table Remark",
  "Cabin Table Condition", "Cabin Table Photo", "Cabin Table Remark",
  "Cabin Overhead Storage Condition", "Cabin Overhead Storage Photo", "Cabin Overhead Storage Remark",
  "Cabin Chair Condition", "Cabin Chair Photo", "Cabin Chair Remark",
  "Cabin Partition Condition", "Cabin Partition Photo", "Cabin Partition Remark",
  /* Index 398 — same deliberate, hand-added exception as the batch above:
     added 2026-11-16 for the Lease Expiry "Off-Lease Container" modal's new
     required Email Confirmation upload (OL_EMAIL_CONFIRMATION_COL in
     offlease.service.js), captured at the SAME moment as Person Name/
     Remarks (col 303/304) — the client's email confirming this off-lease.
     Keep this entry if this file is ever regenerated from the live header
     row. */
  "Email Confirmation",
  /* Index 399 — same deliberate, hand-added exception as above: added
     2026-11-19 for Stage 7's own "Voucher Number" (col_399,
     OL_VR_NUMBER_COL in offlease.service.js) — NOT 359, which this file's
     own 359-397 Cabin block above already claims (Fan's own Condition
     column); confirmed free before picking 399, right after Email
     Confirmation (398). Keep this entry if this file is ever regenerated
     from the live header row. */
  "VR No.",
  /* Indices 400-403 — same deliberate, hand-added exception as above: added
     2026-11-19 for the new Stage 8 (Payment Done, internal 12 — see
     OL_STAGE_INFO[12] in offlease.service.js), explicit request "add the
     one stage add stage 8 paymnet done". Same Remark/Timestamp/User/Status
     column ORDER as every other real stage block (e.g. Stage 1's own
     14-17) — this exact order is what lets getOffLeaseDashboardData's own
     generic `remarkCol = info.statusCol - 3` + header-text guard correctly
     find this stage's remark too, not just OL_STAGE_INFO[12]'s own
     startCol..endCol read. Keep these 4 entries if this file is ever
     regenerated from the live header row. */
  "Payment Done Remark", "Payment Done Timestamp", "Payment Done User", "Payment Done Status",
  /* Indices 404-408 — same hand-added-exception convention as 399/400-403
     above: added 2026-12-02 for Stage 4A (Inspection Approval, internal
     stage 3's own approval gate — see OL_INSPECTION_APPROVAL_STATUS_COL in
     offlease.service.js), explicit request "stage 4 ke baad stage 4A
     inspection approval stage add". Remark/Timestamp/User/Status in the
     SAME column ORDER as every other real stage block (e.g. Stage 1's own
     14-17, Payment Done's own 400-403 just above) — this exact order is
     what lets the generic `remarkCol = info.statusCol - 3` + header-text
     guard correctly find this stage's remark too. One extra JSON-blob
     column holding Akash's own edited/added line items follows (there is
     no fixed per-item column scheme for these — see that constant's own
     doc comment for why). Keep these 5 entries if this file is ever
     regenerated from the live header row. */
  "Inspection Approval Remark", "Inspection Approval Timestamp", "Inspection Approval User", "Inspection Approval Status", "Inspection Approval Items",
  "Final Confirmation Remark", "Final Confirmation Timestamp", "Final Confirmation User", "Final Confirmation Status",
  /* Index 413 — added 2026-12-04, explicit request ("stage 4.5 jo new
     satge hai ek hai na from create karna hai", table screenshot showing
     Repair Estimate (Inspection) / Transport Bill / SD Amount / Outstanding
     Amount rows, each with Amount / Client Emails Send / Client Approval /
     File Upload / Invoice columns). One JSON-blob column, same convention
     as Inspection Approval Items above — a fixed 4-row table per
     container, not a per-row sheet column scheme. Keep this entry if this
     file is ever regenerated from the live header row. */
  "Final Confirmation Table",
  /* Indices 414-415 — added 2026-12-04, explicit request ("jo pending hai
     woh pending stauts dikhaye and an link bhi ek col mai deo"): the real
     OL_INSPECTION_APPROVAL_STATUS_COL (col 412 above) MUST stay blank while
     a row is pending — every read of this sheet (getOffLeaseInspectionApprovalData,
     the dashboard KPI, saveOffLeaseStage's own clear-on-resubmit check) keys
     off "blank = still pending", so writing a literal "Pending" into THAT
     column would silently drop every pending row out of Stage 4A's queue.
     These two are purely a sheet-reading-staff convenience instead: a
     literal "Pending" label (so a human scanning the raw sheet doesn't read
     a blank cell as "nothing to do here") and the no-login review link
     (_mintInspectionApprovalReviewLink) for that same row, both written the
     moment Stage 3 completes WITHOUT auto-approving (see autoApproveNoEstimate
     in saveOffLeaseStage) and both cleared the moment Akash actually decides
     (saveOffLeaseInspectionApprovalAction(Fast)). Keep these 2 entries if
     this file is ever regenerated from the live header row. */
  "Inspection Approval Pending Status", "Inspection Approval Review Link",
  /* Indices 416-417 — added 2026-12-04, explicit request ("sd refunds to
     pay amount and file upload", confirmed as a standalone Stage 5 field,
     unrelated to the SD Refunds module's own "Amount to Pay" or Stage 4.5's
     "SD Amount" row). Plain Stage 5 (Billing Reconciliation) form fields,
     same as OL_BILLING_LEDGER_COL/OL_FINAL_PAYABLE_AMOUNT_COL above — no
     special write-side handling needed. Keep these 2 entries if this file
     is ever regenerated from the live header row. */
  "Stage 5 SD Refund Amount To Pay", "Stage 5 SD Refund Document",
];
