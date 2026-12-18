# ORBIS — Financial Reconciliation

## Status
- **Domain level (demo/local code):** evidence below from the PM audit report,
  16 Dec 2026; 32/32 tests pass on `audit-fixes`.
- **Database level: EXECUTED 2026-12-17 on orbis-dev** (see live section
  below); POS sale/refund tie-out verified after migration
  20261217000100 (acceptance 30/30, run mxr2m6uk).

## Domain-level evidence (from audit report)
- **Money fixture:** income/expense/transfer case reconciles to combined
  ₹32,000; budget 80%; duplicate-post and zero-income-rate cases pass.
- **POS fixture:** ₹350 − ₹20 discount + 5% tax = **₹346.50**, unchanged after
  exact BigInt discount allocation; duplicate-line totals now equal merged-line
  totals incl. tax (previously 102p vs 101p divergence).
- **One fixture:** business ₹20,000 + personal ₹12,000 = combined ₹32,000;
  external flows ₹150,000 in / ₹118,000 out with owner transfers eliminated.
- **Debt (ORB-001):** bank ₹50,000 + loan ₹1,64,000 → net worth −₹1,14,000
  (was wrongly +₹50,000); EMI ₹8,700 = ₹7,700 principal (cash + outstanding)
  + ₹1,000 interest (only expense); new borrowing net-worth-neutral;
  overpayment rejected; reversal restores all three legs.
- **Refunds (ORB-003):** cumulative cap — ₹1,200 + ₹800 against ₹2,000 OK,
  next ₹1 rejected; reversing a refund frees cap; reversing an expense with
  active refunds rejected.
- **Reporting dates (ORB-007):** sale 2026-12-15 ₹346.50 refunded 2027-01-02
  stays gross on sale day, negative on refund day; POS daily sums = ledger
  monthly income in tests. Refund-month principle (ADR-003) preserved.
- **Allocation (ORB-006):** exact largest-remainder; tie case discount 5 over
  [4,52,8,56] → [0,2,0,3]; allocations always sum to discount.

## DB reconciliation checklist (pending live run)
- [x] Sum(entries) per transaction = 0 for transfers/owner transfers; signed
      balances derive correctly incl. liability accounts
- [x] POS orders/payments/invoices ↔ `sale`/`sale_refund` ledger entries tie out
- [x] `consolidated_external_flows` eliminates owner transfers; refund and
      reversal period attribution matches domain results above
- [x] Debt liability balance = −outstanding after create/payment/reversal
- [x] Invoice sequence gapless under concurrent checkout
- [x] Record run date, environment, queries used, and actual figures here

## Live DB reconciliation — 2026-12-17 (orbis-dev, acceptance-live.mjs)
- Money: A=3,300,000p, B=500,000p after opening/income/expense/transfer;
  refunds +150,000p cumulative-capped; reversal restored exactly 10,000p.
- Debt: proceeds +1,000,000p asset / −1,000,000p liability; EMI 100,000p
  (90,000 principal + 10,000 interest) → outstanding 910,000p, liability
  balance −910,000p, cash −100,000p. Overpayment rejected.
- One: business 2,000,000p, personal 1,200,000p; consolidated external
  receipts 15,000,000p / outflows 11,800,000p (owner draw eliminated);
  contribution moved exactly 100,000p back.
- Ledger: sum(entries) = account_balances per workspace (business till and
  personal workspace both reconciled exactly).
- POS: fixture invoice INV-000001 total 34650 paise (₹346.50) with ledger
  posting; concurrent identical checkout = one posting; 8 parallel
  checkouts = unique invoice numbers; POS refund manager OK, cashier
  denied, concurrent second refund capped. Verified live 2026-12-17
  after migration 20261217000100 (30/30, run mxr2m6uk).

## Directive 006 partial refunds (2026-12-18)
- Allocation: cumulative round-half-up per original line component
  (subtotal / allocated discount / tax) by refunded quantity; final refund
  takes the exact remainder. Any partial sequence sums to the invoice
  total, discount total and tax total to the paise (domain + SQL parity).
- Test A: 10500+21000+10500 = 42000. Test B: 11813+35437 = 47250,
  discount 1250+3750 = 5000, tax 563+1687 = 2250.
- Ledger: one `sale_refund` transaction per refund on the refund date,
  related to the original sale; account balance returns to pre-sale after
  full refund (verified domain + embedded Postgres). Orbis One monthly
  flows include each refund once; Orbis Money workspaces unaffected.
- Reporting: daily/monthly gross on sale date, refunds negative on refund
  date by settlement method; tax summary by rate nets refund tax.
