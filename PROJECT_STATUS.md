# Project Status — Vyapar-style workflows upgrade

Updated: 2026-11-03. Earlier audit notes remain in `APP_STATUS.md`.

Stack (unchanged): Express + EJS + TypeScript, Prisma 5 + PostgreSQL, Puppeteer for PDFs, decimal.js for money.

## 1. What the inspection found (before changes)

Data lives in one PostgreSQL database (`DATABASE_URL` in `.env`). Uploaded files are stored in `public/uploads/`, which git ignores, so git does not back them up.

| Data | Table(s) |
|---|---|
| Business profile, bank details, logo path | `Business` |
| Invoice numbering, round-off, negative-stock policy | `BusinessSettings`, `InvoiceSequence` |
| Customers (now also suppliers) | `Customer` |
| Items, stock level | `Product`, `Category`, `Unit`, `TaxMaster`, `HSNMaster` |
| Sale invoices (now all trade documents) | `SaleInvoice`, `SaleInvoiceItem` |
| Payments (old, unused, 0 rows) | `Payment` |
| Stock history | `StockTransaction` |
| Login sessions | `session` (not in the Prisma schema; never touch) |

Existing data at upgrade time: 2 businesses, 10 customers, 77 items, 34 invoices (₹99,015.00, all unpaid), 64 invoice lines, 272 stock movements. All checks passed: stock = opening stock + movements for every item, every invoice total = taxable + tax + round-off, and invoice numbers were consecutive (INV-0001 … INV-0034).

These problems were found and fixed:
- Cancelling an invoice twice restored its stock twice. A second cancel is now rejected, including under concurrent requests.
- Editing an invoice recalculated tax from the item's *current* GST rate and price type, which could change historical tax. Lines now keep their issued values.
- No protection against double-clicks or repeated submits creating duplicate bills.
- Payments could exceed the invoice total and could be recorded on cancelled invoices.
- Discounts larger than the line or subtotal produced negative amounts.
- The printed tax summary ignored the invoice-level discount, so it didn't add up to the header totals. No existing invoice had such a discount, so no printed invoice changes.
- More than 21 line rows broke form parsing (Express turns them into an object).
- Invoices didn't record the business or customer details they were issued with.
- Fixed earlier the same day: the logo file was missing from disk, and PDF download failed after Chromium died (the browser now relaunches automatically).

## 2. Backups and verification

| Backup | Location | Notes |
|---|---|---|
| Before any change | `~/vyapargst-backups/2026-11-03_205552/` | `database.dump` + `database.sql` + `uploads.tar.gz` + `SHA256SUMS` + `counts.txt` |
| Right before migrating | `~/vyapargst-backups/2026-11-03_210117_pre-migration/` | dump + uploads + checksums + counts |
| After the upgrade (new format) | `~/vyapargst-backups/2026-11-03_212344_post-upgrade/` | `manifest.json` format used by `npm run restore` |

Verification of the first backup: restored into a separate database `vyapargst_restore_test`. Row counts, money totals and stock total matched. A row-by-row checksum of `SaleInvoice`, `SaleInvoiceItem`, `Product`, `Customer` and `StockTransaction` was identical, and the uploads matched file for file.

The two older backups (no `manifest.json`) can be restored by hand:
`pg_restore --no-owner -d <new empty database> database.dump`, then `tar -xzf uploads.tar.gz -C public`.

## 3. Migration `20261103120000_vyapar_workflows`

The migration is additive only. No table, column or row was dropped or rewritten.

- New optional columns: `Business` (UPI ID and name, signature, invoice terms), `BusinessSettings` (one prefix per document type), `Customer` (party type, opening balance and date, active flag), `SaleInvoice` (document type, conversion and return links, charges, supplier bill number, set-off amount, snapshots, idempotency token, cancel reason), `SaleInvoiceItem.priceType`.
- New tables: `PaymentVoucher`, `PaymentAllocation`, `ExpenseCategory`, `Expense`, `AuditLog`.
- New enum values: stock movement types `SALE_RETURN`, `PURCHASE_RETURN`, `REVERSAL`.
- Invoice-number uniqueness changed from (business, number) to (business, document type, number). This only relaxes the rule: every existing row is a sale invoice.
- Any old `Payment` rows, and any received amount without a payment row, are copied into vouchers. There were 0 at migration time.
- `prisma migrate diff` generated a `DROP TABLE "session"` line, which was removed by hand.

How it was verified:
1. Applied first to the restored test copy. Counts, totals and stock were unchanged, and every original column of every invoice and line was identical.
2. Then applied to the real database after a fresh backup, with the same checks.

Apply only with `npx prisma migrate deploy`. Never use `migrate dev` or `migrate reset` on the real database: they can reset it.

## 4. Implemented (working and tested)

**Business settings**
- Name, address, GSTIN, contact details, logo, signature image, bank details, UPI ID and name, invoice terms.
- Settings → Numbering & Billing: a prefix for each document type, a first invoice number, and optional restart every financial year (April–March).
- Numbers are checked against the GST 16-character limit.
- Also on that page: the round-off rule and the negative-stock rule.

**Parties**
- Customer, supplier or both, with contact details, billing and shipping addresses, GSTIN, and an opening balance (to receive or to pay) with its date.
- Balances are calculated live from the documents and payments, never stored, so they can't drift.
- Party statement with a date range, opening balance carried forward, running balance, and CSV/PDF export.

**Items**
- Existing: SKU/item code, HSN/SAC, category, units, purchase and sale prices with tax-inclusive/exclusive settings, GST rate, opening stock, low-stock level, search.
- New: manual stock adjustment with a required reason, and a stock history that shows notes.

**Sales**
- Estimates (no stock or balance effect).
- Convert an estimate to an invoice: allowed once only (enforced by a database constraint), and the estimate shows the link.
- Sale invoices with due date, line and invoice discounts, delivery/other charges taxed at their own GST rate, round-off, a payment received at creation, and Record Payment.
- Credit notes (sale returns) against an invoice: return quantity can't exceed the quantity sold minus earlier returns, stock comes back, and the amount can be set off against the invoice balance.
- Print and PDF for every document type.

**Purchases**
- Purchase bills with the supplier's bill number and date; stock goes up and a payable is recorded.
- Debit notes (purchase returns) against a bill, with the same safeguards as credit notes.

**Payments and expenses**
- Payment In and Payment Out with cash, UPI, bank, card or other mode, and a reference number.
- Allocated to bills automatically (oldest first) or by chosen amounts; any surplus stays on the party's account as an advance.
- Cancelling a payment reopens the bills it settled.
- Expenses with categories, payment mode and paid-to.

**Editing and cancelling**
- An edit first reverses the document's recorded stock movements, then applies the new ones.
- It is refused if the new total would be less than what has already been paid or set off.
- Cancelling keeps the document and its number and reverses its effects. It is refused while payments or returns are still active against it.
- Every create, edit, cancel, opening-balance change, stock adjustment and settings change writes an `AuditLog` row.

**Not double counting**
- Sales and purchase reports count documents. The Cash & Bank book counts payments and expenses.
- A payment taken while creating an invoice is stored once, as a payment allocated to that invoice.

**GST**
- CGST+SGST within the state and IGST across states, decided from the business state and the party state. On purchases, the supplier's state is used.
- HSN-wise tax summary on documents, place of supply, a "Reverse Charge: No" line, original invoice number and date on credit/debit notes, an "Authorised Signatory" box, and a "Bill of Supply" title when the business isn't GST-registered.
- Decimal arithmetic with round-half-up to paise throughout.
- Historical documents never change when item prices or tax rates change: lines are snapshots, and new documents also store snapshots of the business and party details.

**Reports** (all with date filters where relevant, CSV and PDF export)
- Sales register, purchase register, expenses, stock summary, stock movement, receivables, payables, GST summary (rate-wise outward and inward, plus HSN-wise outward), and Cash & Bank book.
- Party statements are on each party's page.

**Backup and restore**
- Settings → Backup ("Create Backup Now"), or `npm run backup`.
- `npm run restore -- <folder> --confirm`. See section 6.

**Duplicate protection**
- Each form carries a one-time token stored as a unique column, so a repeated submit returns the existing document.
- The Save button is disabled after the first click.

## 5. Test results (2026-11-03)

- `npx tsc --noEmit`: clean. `npm run build`: OK.
- `npm test`: 18/18 GST engine unit tests. New ones cover charges, discount limits, inclusive pricing, and total = taxable + tax + round-off.
- `TEST_DATABASE_URL=… npm run test:integration`: 16/16 against the separate `vyapargst_test` database. They cover:
  - invoice totals, stock, payment and balance saved together
  - IGST for inter-state sales
  - a double submit creating one document
  - 6 concurrent invoices getting consecutive numbers with exact stock
  - editing reversing stock correctly
  - an edit below the paid amount being refused with nothing changed
  - historical rate and price type kept after the item changes
  - business snapshot kept after a rename
  - the negative-stock rule rolling back everything, including the number
  - cancelling being blocked by payments, reversing stock once, and refusing a repeat
  - an estimate converting exactly once
  - credit note quantity limits and set-off
  - a purchase → payment out → debit note chain
  - over-allocation being rejected
  - statement, balances, cash book and GST summary agreeing with each other
  - editing an invoice saved by the previous app version
- The integration setup refuses to run unless the database name ends in `_test`.
- End-to-end check through the real web forms, on a server running against the restored copy of the real data:
  - every page and report returns 200
  - existing invoice preview, edit and PDF work
  - the sales register total equals the original ₹99,015.00
  - the double-submit, payment, cancel-guard, purchase, debit note, payment-out, estimate conversion, expense, stock adjustment, prefix validation and in-app backup flows all behave correctly
- Restore test, on test copies only:
  - a change made after the backup was rolled back
  - the previous database and uploads were kept under new names
  - login sessions survived
  - a corrupted backup was refused before anything changed
- Data persistence: everything is stored in PostgreSQL. The running app's data survived code reloads, and the test server's data survived a stop and restore. A full computer restart wasn't tested, but PostgreSQL keeps its data on disk.

## 6. Backup and restore

**Back up** (app can keep running): Settings → Backup → *Create Backup Now*, or `npm run backup -- <label>`.
- Writes `~/vyapargst-backups/<date>_<time>_<label>/` containing `database.dump`, `uploads.tar.gz` (logos, signatures, item images) and `manifest.json` (checksums, record counts, totals, migrations).
- Each backup is verified as soon as it is written.
- Copy these folders to another drive or a cloud folder regularly: a backup on the same disk won't survive a disk failure.

**Restore** (stop the app first):
```
npm run restore -- ~/vyapargst-backups/<folder> --confirm
```
It checks the backup's checksums, saves the current data as a new `pre-restore` backup, restores into a new database, and compares counts and totals with the manifest. Only then does it rename the current database to `<name>_before_restore_<time>`, give the restored one its name, move `public/uploads` aside to `uploads.before-restore-<time>`, and run `prisma migrate deploy`. Nothing is dropped. To undo, rename the databases and folder back.

**Move to another computer:**
1. Install Node.js 22 (developed on v22.23.4, npm 10.9.9) and PostgreSQL 18 (developed on 18.6). The PostgreSQL server must be the same version as the backup's or newer.
2. Copy the project folder (or `git clone`) and a backup folder.
3. `npm install`, then `npx prisma generate`.
4. Create `.env` from `.env.example` with your own `DATABASE_URL` and a long random `SESSION_SECRET`. Never commit `.env`.
5. Create an empty database (`createdb <name>`), then run `npx prisma migrate deploy`.
6. `npm run restore -- <backup-folder> --confirm`. It needs the database to exist and the app to be stopped.
7. `npm run dev` (or `npm run build && npm start`).

If `pg_dump`/`pg_restore` can't be found, or are older than the server, set `PG_BIN_DIR` in `.env`.

## 7. Not implemented or limited (stated plainly)

- **No GST filing, GSTR-1/3B JSON export, e-invoice (IRN/QR) or e-way bill.** The GST summary is for checking figures only.
- **No Profit & Loss report.** Cost of goods sold isn't tracked, and the stock value uses the current purchase price, not FIFO or weighted average.
- Reverse charge is always printed as "No"; there is no reverse-charge flow.
- Cess: tax rates have a cess field, but invoice lines don't apply it, so cess is always 0.
- No opening cash or bank balances and no separate bank accounts. The Cash & Bank book shows movements by payment mode for the selected period only.
- Payments can't be edited; cancel and re-enter them (keeps the audit trail clean).
- Expenses carry no input GST. Enter GST bills as purchase bills to include them in the GST summary.
- No UPI QR code on invoices (the UPI ID is printed), no batch/expiry/serial tracking, no multi-user roles, no sign-up.
- HSN length (4 or 6 digits depending on turnover) isn't enforced.
- Changing an item's opening stock after creation adjusts its current stock without a movement row (unchanged behaviour). Use Adjust Stock instead.
- Older invoices (INV-0001 … INV-0034) have no stored business/party details or price type. They print with the live details, as before. Editing one uses the item's current price type for its lines, as before.
- Fixed: unknown URLs now show the 404 page instead of redirecting to login (the issue noted in `APP_STATUS.md`); every router checks login per route.

## 8. Remaining tasks / next steps

1. UI pass, which was deliberately left for later.
2. Schedule automatic daily backups (for example a cron or launchd job running `npm run backup -- daily`) and copy them off this machine.
3. Optional GSTR-1 export, a UPI QR code, opening cash/bank balances, and a cost-based profit report once cost tracking exists.
4. Test databases left from this work, which can be dropped by hand when no longer needed: `vyapargst_restore_test`, `vyapargst_restore_test_before_restore_20261103155303`, `vyapargst_test`. Keep `vyapargst_test` if you want to run the integration tests.
