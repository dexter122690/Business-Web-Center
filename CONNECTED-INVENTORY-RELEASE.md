# Invoice / PO / Tracker connection — 30 November 2026

## Scope

- New 15M invoices opt in by default to creating a same-branch Tracker unit. Only unit name and plate are displayed. Existing active plate matches require an explicit job choice. Old invoices are not imported automatically.
- Re-saving an invoice updates an existing active link, not a new unit. Releasing/deleting a Tracker unit suppresses its invoice link; re-saving the invoice does not resurrect it. Other tab records are never deleted by Tracker actions.
- Premixed basecoat PO lines reserve a measured batch for a chosen active unit. Quantity is stored as one purchase batch; its volume is separate in mL. Unit cost is the total batch purchase cost. Regular lines continue to General Inventory.
- Confirmed receipt atomically adds expenses, general stock and/or reserved paint batches. A receipt retry cannot duplicate them. No historical received PO is backfilled.
- Record actual basecoat usage in Tracker. Its cost is apportioned from that batch; cumulative rounding never exceeds the purchase cost. Usage does not create another Expense. Legacy custom/past basecoat stays intact and must not be entered again for the same paint.
- Delete removes an empty Tracker unit; units with material/PO history are archived. Release and archive never undo received stock, expenses or financial records.

## Deployment

1. Verify the target is project `bcgrzfrxuccvmznafake`; inspect installed function signatures and legacy 15M inventory exclusion.
2. Record read-only row counts and content fingerprints of existing public business tables. Do not put customer records or credentials in Git.
3. Run the isolated test suite with `BWC_PGLITE_PATH` configured, plus local browser tests against production scripts and a mock database. No sample invoices or receipts in production.
4. Apply `supabase/102_invoice_tracker_basecoat.sql`, then `103_purchase_order_basecoat_receiving.sql`. Both use bounded lock/statement timeouts and transactions. No row backfill or amount changes. Existing implementations remain private under `_before_102` / `_before_103` names for owner-reviewed rollback.
5. Publish the reviewed source commit to main. Verify deployed scripts, service worker v62 and read-only RPC permissions. Recheck pre-existing table fingerprints, excluding only newly added null/default metadata columns.

## Rollback / compatibility

Old regular PO receipt clients remain compatible. Old clients cannot route a basecoat line into general stock. If frontend rollout fails, revert only this frontend commit; retain additive database tables and all receipts/batches. Do not drop the new data tables or restore old receipt functions after basecoat has been received without an owner-reviewed reconciliation. Existing invoice-outbox and PMS implementations are preserved and wrapped, not replaced with older source.

## Testing

The isolated PostgreSQL tests cover atomic invoice+unit creation, outbox retry, explicit same-plate matching, no resurrection, invalid-line rollback, stale edits, both branches, authenticated role, proportional usage/cent rounding, history preservation and private helper revocation. Browser checks exercise the actual production invoice selector, mixed PO save/approve/receive form and basecoat usage form without network database access.
