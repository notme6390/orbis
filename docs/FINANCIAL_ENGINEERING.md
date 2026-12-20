# Financial Engineering

All examples are fictional and match the implemented rules.

## Integer paise
Money is stored and computed as integer paise (₹1 = 100 paise); floating point
is never used for money. ₹346.50 is `34650`. Addition, caps and comparisons are
exact, so a refund cap can never be passed by a rounding error.

## Proportional discount allocation
A ₹20 discount on a ₹350 bill with 5% tax: subtotal ₹350 − ₹20 = ₹330;
tax 5% of ₹330 = ₹16.50; total **₹346.50**. When a discount spans several
lines it is allocated proportionally in paise with a deterministic remainder
rule, so allocated parts always sum exactly to the discount.

## Partial refund
Invoice ₹420 refunded in three parts — ₹105, then ₹210, then ₹105 — reaches
exactly the cap; a fourth refund of even 1 paise is rejected. Each refund
snapshots the original line price, discount and tax, requires a reason, and
issues an immutable credit note. Restocking is off by default and allowed only
for items explicitly marked resellable.

## Weighted-average costing (WAC)
Buy 10 L milk at ₹60/L (₹600), then 10 L at ₹70/L (₹700): average ₹65/L.
Consume 5 L → COGS ₹325, remaining 15 L = ₹975. Buy 5 L more at ₹80/L (₹400):
20 L = ₹1,375, new average **₹68.75/L**. Costing is perpetual and
residual-safe: consuming the last unit takes the exact remaining value, so no
paise are stranded. Stock with unknown cost is reported as uncosted (N/A),
never silently as ₹0.

Recipe example: a cappuccino costing ₹28.45 in ingredients, sold 10 times at
₹120, gives revenue ₹1,200, COGS ₹284.50, gross profit ₹915.50.

## EMI principal and interest
Each EMI payment splits into interest on the outstanding principal and a
principal repayment; only the interest part is an expense, the principal part
reduces the liability. Paying an EMI therefore never double-counts the original
purchase as a second expense. Linked liability/EMI records keep the balance and
schedule consistent, including the final adjusted instalment.

## Owner-transfer elimination
Owner draws ₹50,000 from the café (business) to personal. Business cash falls
₹50,000 and personal cash rises ₹50,000, but combined external income/expense
changes by **₹0** — it is the same money moving. Orbis One eliminates these
internal transfers from consolidated income/expense while keeping both sides
visible in their own workspaces.

## Reconciliation
Reports are derived from the same immutable postings, so account balances,
sales, refunds, COGS and P&L reconcile to the ledger by construction.
Profitability uses matched populations: fully-costed, partially-costed and
uncosted revenue are reported separately, margins are N/A when the denominator
is zero/negative or cost is unknown, and supplier receipts create inventory +
payable (not expense) while supplier payments settle the payable once — no
double counting. This is management reporting, not statutory/GST accounting.
