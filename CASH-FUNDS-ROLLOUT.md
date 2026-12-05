# Branch cash funds

## Deployment sequence

1. Run the existing regression suite with `BWC_PGLITE_PATH` pointing to an isolated PGlite installation. The cash tests exercise both known invoice cash-sync implementations.
2. Apply migrations 106 through 109, in order. They are additive and do not activate or seed any branch. Migration 107 saves the existing function definitions privately and rejects an unexpected sync/receiving implementation.
3. Publish the versioned frontend and service worker.
4. Activate only explicitly approved branches with separately reviewed opening values. Never commit customer opening balances or seed data to this repository. Compare the private installation fingerprints before activation.
5. Verify original invoice, expense, stock, payroll and cash records remain unchanged; then verify each branch's balances and access rules without inserting fictitious production transactions.

## Rules

- Legacy `cash_transactions` CIB means cash **in hand**. CIH and petty cash read these original rows directly; do not copy them or add another opening balance.
- New bank/named openings are separate balances. Openings lock after movement. Removing a name archives it only and requires zero balance.
- Bank details are returned only to the owner and branch-specific approved viewers. Only the owner changes access or records bank cash-out. All cash-fund tables deny direct authenticated/anonymous API access.
- Each digital receipt explicitly selects an active named receiver in its branch. There is no default receiver; blank, inactive and cross-branch selections are rejected.
- New cash receipts enter CIH once. Checks are pending until the owner confirms actual bank credit. Historical receipts are never replayed.
- Expense and PO receiving fund deductions commit atomically with their records. Retried connected manual-payment/expense requests use the same request ID. Voiding a new fund expense reverses its deduction; retaining spent cash needs an owner-reviewed correction.
- Transfers are paired movements, not sales/expenses. Sharing drafts do not deduct; recording an actual completed payout deducts once and locks the month. Historical shareholder allocations stay frozen. Contingency allocations are planning figures, not bank withdrawals.
- Saved source names are retained on expenses after a holder rename. Approved sharing, request before-state and financial movements remain in private history.
- The paused legacy payroll's issue action uses an atomic expense/fund RPC. This does not change payroll-v2 calculations or silently introduce a new payroll-v2 cash deduction.

## Operational cautions

- Keep the branch inactive if installation, deployment or balance verification fails.
- After activation, refresh old browser tabs before entering transactions. Old payment-source labels are retained in history but cannot create new connected expenses.
- Backdated receipts before account opening and changes to cash-routed invoice payment amounts require an owner-reviewed correction; do not bypass the guard or replay a payment.
- Do not roll back financial tables or remove committed entries after activation. Any later correction must preserve an audit trail and compensate actual movements.
- The UI keeps bank responses in memory only. Permission/branch/logout changes clear private dialogs. Server checks remain authoritative.
## Named-fund bank transfer shortcuts

- Active named ledgers have **Deposit to CIB** and owner-only **Withdraw from CIB** actions. The source and destination are fixed to that name and the branch bank account.
- Both reuse the existing atomic `transfer` operation: equal cash-out/cash-in entries, sufficient-funds checks, actual date/reference and confirmation, plus request and reference duplicate protection. No new migration or balance initialization is required.
- A completed transfer refreshes the named ledger and cash cards. Bank balances remain private; staff permitted to record a deposit see only the named source balance. Purchases still belong in Expenses, not these transfer forms.
- Verify with fictional local transactions only. Publishing this interface does not post any live movement or initiate a real bank transaction.

## Late-encoded invoices before cash opening

- Apply migration 110 before publishing the versioned invoice review scripts. It preserves the existing atomic creator behind a private checked wrapper. Installation does not upload any saved copies, approve reviews or change financial records.
- Pre-opening failures stay on hold on the original staff browser. Preserve its recovery backup and immutable request IDs. Automatic retries skip held copies; even older clients cannot upload an approved review without the updated manual Retry upload flag.
- Staff explicitly send a review request from the saved copy. The owner can review it from another laptop in Invoice Making → Late-payment reviews. Sending or deciding a review does not create an invoice or cash entry.
- The owner verifies the receipt, possible existing invoices, duplicates and actual opening funds. If already included, upload records the invoice and payment without adding cash again. If genuinely missing, upload creates one separately labelled opening reconciliation; it does not rewrite the opening amount or actual invoice/payment dates.
- A reviewed opening must still match at upload. Only the original staff user can explicitly upload the exact approved saved request. Rejected duplicate copies remain held and are not deleted. A repeated successful upload returns its original receipt.
- Publish and verify using isolated fictional data. Do not request, approve, reject or retry real pending invoices as part of deployment.

## Explicit invoice payment receivers

- Apply migration 111 before publishing the receiver module and service worker v69. Installation adds nullable payment snapshots and checked functions/triggers; it does not rewrite old payments, balances, openings, approvals or stored route snapshots. Verify all existing table fingerprints in the same transaction, excluding only the two new nullable columns.
- Cash continues to CIH; checks enter CIB only after the existing confirmed-clearing action. GCash, Maya, online banking/bank transfer and credit card payments require an explicit active named receiver for every initial or installment payment. The invoice admin/preparer is unrelated to its receiver.
- Remove default controls from the interface. Legacy default flags become inert metadata; they are not replayed or used for routing. Attempts to create a new default assignment are rejected on the server.
- Receiver names are saved with each payment. Printed history separates Method from Payment account / Receiver and reads old saved route snapshots where available. Missing historical receiver data is shown as Not recorded, never inferred from today's default, account name or preparer.
- Preserve immutable pending requests and recovery backups. Old digital copies with no receiver require explicit owner review, including copies dated on/after opening. Review records the chosen account without silently routing to a former default. Existing approved reviews retain their original fingerprint and manual-upload requirement.
- The receiver-choice RPC exposes only active named IDs/names to branch invoice editors, not balances or bank details. Payment snapshot lookup is restricted to an authorized exact branch/invoice. Private financial tables remain inaccessible directly.
- Validation: 777 regression tests passed, including isolated database installation fingerprints, no-default enforcement, branch isolation, installments with different receivers, retry idempotency, frozen names, legacy owner review, cash/check routing and print snapshots. Browser checks use fictional local transactions only; never upload real pending copies during deployment.

## Expenses cash movement history and transfer corrections

- Apply additive migration 112 before deploying service worker v70 and the new cash-history module. Verify all pre-existing public table fingerprints in the same transaction. Installation creates no movements, approvals or correction rows and changes no historical data.
- Expenses includes one-fund-at-a-time Cash Movement History with date range, opening before the range, cash-in/out totals, closing balance, running balance and 100-row pages. CIH and petty cash include their original legacy cash rows. These movement totals include corrections/openings and are not sales or expense-report totals. Bank accounts are absent without existing bank-view permission; server checks remain authoritative.
- Add to Petty Cash and Return from Petty Cash use the same existing paired-transfer RPC as CIH remittance. Transfers retain sufficient-funds and backdated-daily-balance checks, unique references and idempotency. Bank cash-out remains owner-only. The balance-navigation shortcut supports the live recovery navigation.
- Reverse / Correct is available only to the owner and only for a verified connected transfer pair. Existing legacy cash rows, purchases and receipts are read-only here. Reversal adds opposite entries without deleting or editing the original. An optional replacement uses the standard transfer checks in the SAME transaction; any failed replacement rolls back the entire correction.
- The owner supplies an evidence/reason, correction effective date (not before the original or after today), and explicit encoding-error confirmation. Actual returned money is a normal transfer instead. Original entries are marked Reversed/Replaced through a separate private audit link. A transfer can be corrected once; safe retry returns the original result. Insufficient receiving funds blocks reversal; no negative cash is manufactured.
- The private correction table enables RLS and denies direct public/anonymous/authenticated access. Only checked RPCs can read and write. Original requests/entries remain immutable, and invoice, payroll, PO and expense records are unaffected.
- Verification: 788 tests passed. Local browser QA verifies funding, replacement, both-sided balances, retained originals, working Dashboard navigation, and mobile layout using fictional records only. Never post a live transfer or correction merely to test deployment.

## Compact Expenses presentation

- Frontend-only follow-up to migration 112; no additional SQL migration or data updates. Offline shell v71 includes the versioned presentation assets.
- Expense Tools and the original receipt form come first. The register retains its existing Dashboard-linked period and full totals. Category drill-down and records are inside a closed-by-default Show expense records panel; rows reveal ten at a time without removing their original DOM nodes or action handlers.
- Transfers and cash history sit below the register. Cash history defaults to Petty Cash and the current Philippine month/year, independently of the Dashboard reporting period. It never requests all dates by default. The current all-date account balance is separate from selected-month cash-in/out and opening/closing amounts.
- Cash records start collapsed. Green Cash In and red Cash Out lists show eight entries each, within bounded scroll areas. Show more reveals eight more and pages the same checked read-only RPC when needed; changing totals during paging requires a refresh. Reversal actions and their original owner checks remain unchanged.
- Only existing nodes are moved by the layout layer. It writes no financial data and preserves unsaved receipt fields. Bank visibility, connected receipt posting, transfer validation and audit history remain unchanged.
- Verification: 795 tests passed. Isolated browser QA covers original receipt form placement, closed panels, 10/20 expense-row reveal, exact November/December filters, current-versus-monthly balances, 100-row backend paging, correction-dialog access, draft retention and phone-width overflow. No live financial entries are used for testing.
