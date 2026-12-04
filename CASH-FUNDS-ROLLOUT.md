# Branch cash funds

## Deployment sequence

1. Run the existing regression suite with `BWC_PGLITE_PATH` pointing to an isolated PGlite installation. The cash tests exercise both known invoice cash-sync implementations.
2. Apply migrations 106 through 109, in order. They are additive and do not activate or seed any branch. Migration 107 saves the existing function definitions privately and rejects an unexpected sync/receiving implementation.
3. Publish the versioned frontend and service worker.
4. Activate only explicitly approved branches with separately reviewed opening values. Never commit customer opening balances or seed data to this repository. Compare the private installation fingerprints before activation.
5. Verify original invoice, expense, stock, payroll and cash records remain unchanged; then verify each branch's balances and access rules without inserting fictitious production transactions.

## Rules

- Legacy `cash_transactions` CIB means cash **in hand**. CIH and petty cash read these original rows directly; do not copy them or add another opening balance.
- New bank/named openings are separate balances. Openings lock after movement. Removing a name archives it only, and requires zero balance and no default receiver assignment.
- Bank details are returned only to the owner and branch-specific approved viewers. Only the owner changes access or records bank cash-out. All cash-fund tables deny direct authenticated/anonymous API access.
- One named digital receiver per branch handles future digital receipts. No default means new digital receipts are blocked with a setup instruction, not silently routed elsewhere.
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
