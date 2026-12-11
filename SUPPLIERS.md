# Supplier directory and monthly purchases

Release: migration `116_supplier_registry.sql` and the versioned `supplier-directory.js`, `supplier-report.js`, `supplier-directory.css` assets.

## Usage
- Expenses tools → Manage Suppliers → Add Supplier. Name required; contact, phone, address optional. Pin regular suppliers.
- The active branch's directory supplies suggestions to Expenses and Purchase Orders. New real expense/PO names register automatically. Existing free-text entry workflows remain available.
- Expenses → Purchases by Supplier (collapsed initially) → supplier/month/year. Open each item group for original dates, supplier wording, receipts, quantity and saved unit amount. This report uses its own period filters, not Dashboard or category filters.
- Switching branch clears the directory/report context and waits for verified data. No browser-local or seeded records are used.
- Opening or refreshing the report performs a separate, fully paginated read of online expenses with branch, count and duplicate-ID checks. It does not reload the expense form or discard an unsaved draft.
- Purchase totals count Expense lines only. Received POs already present as expenses are not counted twice; unreceived POs are excluded.
- Historical package sizes are unknown where not stored. Quantities remain recorded quantities, not inferred bottles/litres. Similar item descriptions are not merged automatically.

## Safety and permissions
- Additive directory, alias and change-log tables; original financial records are never updated by supplier management.
- Exact letter-case/whitespace variants share a directory entry. Distinct spellings stay separate.
- Owner-only edit/rename, archive/restore, name link and undo. Users with existing Expense edit or PO manager access can add suppliers. Server validates existing branch/business access for every request.
- Archive hides a supplier from new-entry suggestions, not old history; it does not invalidate previously saved orders or remove original free-text records.
- Renaming keeps previous spellings as aliases. Linking requires confirmation/reason, both revisions and same branch. Undo reverses the grouping, not financial history. Chains/cycles are refused.
- Writes use unique request IDs, payload matching, branch locks and revision checks. Direct anonymous/authenticated table access is denied. A permanent metadata change log records actor, input, outcome and time.
- Failed/delayed saves retain inputs and the retry identity. An unavailable or incomplete expense list never displays a misleading partial total.
- Only real existing names are backfilled. No Vordix/Axe/Alphamart sample names or demo purchases are imported. Requested regular suppliers are pinned only if registered in the approved 15M business; VURDIX and ALFAMART spelling variants are not renamed or merged.

## Rollout / rollback
Apply migration before publishing the frontend. Run isolated PostgreSQL and report tests. Compare source row counts/hashes in a single transaction during installation.
To roll back the UI, revert its three script/style references and cache version; additive metadata may remain safely. Do not delete source expenses, supplier history or metadata to roll back the display. Do not disable existing cash/inventory guards.
