# E2E Test Plan (PM Directive 003 Phase E) — plan only, run against previews
Framework: Playwright, real authenticated sessions against orbis-dev, fictional data.
Verify UI values against PostgreSQL records (via acceptance-style API checks).

Money: register/login, accounts, income/expense, transfers, reversals, refunds,
budgets, goals+contributions, recurring, debt+loan proceeds, EMI split, net
worth, CSV import/export, persistence after reload/re-login.
POS: business creation, products/categories, staff roles, inventory adjust,
checkout, discount/tax, invoice+PDF, order history, full refund, daily sales,
expenses, low stock, concurrent checkout, duplicate submission.
One: workspace creation/switching, owner draw/contribution, personal+business,
unified dashboard, consolidated flow, transfer elimination, staff privacy,
URL/payload/workspace-id manipulation attempts.
Shared: invalid inputs, expired session, network interruption, duplicate
clicks, reload mid-operation, multi-tab, unauthorized direct requests, DB
errors, loading/empty/error states, mobile+desktop, keyboard a11y, session/
cache isolation, logout clears sensitive cache.
Gate: partial POS refunds (Phase F) start only after core UI workflows pass.
