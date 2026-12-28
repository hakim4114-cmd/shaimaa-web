# Business rules

Rules marked **[DB]** are enforced by PostgreSQL and covered by `npm run db:test`. Rules marked **[planned]** are decisions for later phases.

## Roles

| Capability | owner | admin | operator | warehouse | finance | viewer |
| --- | :-: | :-: | :-: | :-: | :-: | :-: |
| Manage members | ✓ | | | | | |
| Organization settings, locations, carriers, campaigns | ✓ | ✓ | | | | |
| Edit catalog | ✓ | ✓ | ✓ | | | |
| Receive / adjust / damage stock | ✓ | ✓ | | ✓ | | |
| Create orders, confirm, cancel, mark returned/exchange | ✓ | ✓ | ✓ | | | |
| Prepare, ship, deliver, refuse; shipments | ✓ | ✓ | ✓ | ✓ | | |
| Receive and inspect returns | ✓ | ✓ | | ✓ | | |
| Close returns | ✓ | ✓ | ✓ | | | |
| COD remittances, refunds, expenses | ✓ | ✓ | | | ✓ | |
| Read customer PII | ✓ | ✓ | ✓ | ✓ | | |
| Read orders, stock, shipments, returns | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Read audit log | ✓ | ✓ | | | | |

An organization always keeps at least one owner **[DB]**.

## Money

- Stored as integer minor units; arithmetic happens in integers **[DB]**. Input accepts `890`, `890.5`, `890,50`; thousands separators are rejected because `1,150` is ambiguous.
- Order prices come from the catalog at creation time; there is no per-line price override. Price concessions are recorded as `discount_cents` so they stay visible in reporting **[DB]**.
- `total = subtotal − discount + shipping_fee`, `discount ≤ subtotal`, `0 ≤ cod_amount ≤ total` **[DB]**. COD defaults to the total; a lower value records a deposit.
- Cost is snapshotted per order line. A variant with unknown cost has `cost_cents = NULL`; reports must flag such lines instead of treating cost as 0 **[DB stores NULL; reporting planned]**.

## Customers

- Phones are normalized to E.164 (`+212` + 9 digits starting with 5, 6 or 7) **[DB check; normalizer in `lib/phone.ts`]**.
- One customer per phone per organization. A new order with a known phone reuses the customer and refreshes name, and city/address when provided **[DB]**.
- Duplicate-order warning: before creating an order, the app looks up orders from the same phone in the last 7 days that are not cancelled and shows them **[planned, Phase 2]**. It warns; it does not block.

## Order workflow

```
new ──► confirmation_pending ──► confirmed ──► preparing ──► ready_to_ship ──► shipped ──► delivered
 │              │                    │             │               │              │            │
 └──────────────┴────────────────────┴─────────────┴───────────────┴► cancelled   └► refused   ├► returned
                                                                                                └► exchange_requested
```

- Only the transitions above are possible **[DB: `app.order_transitions`; UI mirror checked by a unit test]**.
- `new → confirmed` directly is allowed (confirmed on the first call).
- Cancelling requires a reason **[DB]**. Shipped orders cannot be cancelled; they end as delivered or refused.
- Every change is appended to the immutable timeline with actor and note **[DB]**.

### Stock effects

| Transition | Effect | Movement type |
| --- | --- | --- |
| → `confirmed` | `reserved += qty` for each line; fails with `INSUFFICIENT_STOCK` if `available < qty`, leaving the order unchanged | `reservation` |
| → `cancelled` (if reserved) | `reserved −= qty` | `reservation_release` |
| → `shipped` | `on_hand −= qty`, `reserved −= qty` | `shipment` |
| → `refused` / `returned` / `exchange_requested` | opens a return case; **no stock change yet** | — |

Stock is reserved at confirmation, not at creation: unconfirmed COD orders are frequently fake or abandoned and must not block sellable stock. Overselling is prevented because reservation locks the stock row and checks `available` in the same transaction **[DB, concurrency-tested]**.

### Payment status

| Status | Meaning |
| --- | --- |
| `unpaid` | Not delivered yet. |
| `awaiting_remittance` | Delivered with COD > 0: the carrier/courier holds the cash — a **receivable**. |
| `settled` | Cash received (remittance recorded), or delivered with COD = 0. |

## Shipping

- At most one non-cancelled shipment per order; tracking numbers are unique per carrier **[DB]**.
- Carrier status updates also move the order so the two never disagree **[DB]**: picked up / in transit / out for delivery / failed attempt while `ready_to_ship` → order `shipped`; `delivered` → order `delivered`; `returned_to_sender` → order `refused`.
- A parcel cancelled by the carrier **after** pickup counts as `returned_to_sender`: the order is refused and a return awaits its pieces **[DB]**. Before pickup, the order goes back to `preparing`.
- An open parcel with no change for 4 days is in the bell, unless its delivery was put off to a later day.
- When Sendit gives no clear answer to a new parcel, the order is not sent again until the problem is marked as handled.
- `delivered`, `returned_to_sender` and `cancelled` shipments are closed **[DB]**.
- `failed_attempt` and `delivered` increment `delivery_attempts` **[DB]**.
- `shipping_cost_cents` is what the carrier charges the merchant. `orders.shipping_fee_cents` is what the customer pays. They are different numbers.

## COD reconciliation

- A remittance lists the orders it pays. Each order must be `awaiting_remittance`, and `collected_cents` must equal the order's COD amount exactly; otherwise the whole remittance is rejected (`COD_AMOUNT_MISMATCH`) **[DB]**. Carrier invoices accept a difference once the owner has seen it (below). Discrepancies are recorded, never absorbed silently.
- Fees withheld by the carrier are recorded per order; `net_received = gross_collected − fees` **[DB]**.
- An order can be settled only once **[DB]**.

## Returns, refusals, exchanges

1. A return case opens automatically when an order becomes `refused`, `returned` or `exchange_requested`, listing all lines.
2. **Receive:** units enter the `inspection` bucket. They are **not** sellable **[DB]**.
3. **Inspect each line:** `resellable` → back to `on_hand` (restock); `damaged` → `damaged` bucket; `missing` → written off **[DB]**.
4. When every line is decided the case is `inspected`; refunds can be recorded (≤ order total), then the case is closed **[DB]**.

Exchanges: the replacement is a new order linked through `orders.exchange_of_order_id` **[schema ready; UI planned]**.

## Inventory

- `on_hand` = physically present and sellable (includes reserved), `available = on_hand − reserved`, `damaged` and `inspection` are separate, non-sellable buckets **[DB]**.
- Every change is a movement row; levels always equal the sum of their movements **[DB, tested]**.
- Manual adjustments require a note **[DB]**.
- Low-stock alert: `available ≤ min_stock_level` **[planned, Phase 2]**.
- Inventory valuation = Σ `on_hand × cost_cents` for variants with known cost; the value of stock with unknown cost is reported separately as "not valued" **[planned, Phase 2]**.

## Financial definitions

All figures are computed from records — never entered as totals. For a date range, orders are attributed by the date of the event that matters (`delivered_at` for revenue, `received_on` for cash, `incurred_on` for expenses).

| Metric | Definition |
| --- | --- |
| **Booked order value** | Σ `total_cents` of orders created in the range, excluding cancelled. A demand signal, **not revenue**. |
| **Delivered revenue** | Σ (`subtotal − discount + shipping_fee`) of orders delivered in the range. |
| **Refunds** | Σ `refund_amount_cents` of returns refunded in the range. |
| **Net revenue** | Delivered revenue − refunds. |
| **COGS** | Σ `quantity × unit_cost_cents` of delivered lines, minus the cost of returned units inspected as `resellable` (they are back in stock). Lines with unknown cost are excluded and counted in a "cost missing" indicator. |
| **Shipping cost** | Σ `shipments.shipping_cost_cents` for shipments that left in the range (delivered **and** refused — refusals still cost shipping) + Σ `return_shipping_fee_cents` + **carrier extra**: Σ (`fees + other_charges`) of invoices received in the range − the cost of the parcels they charge, so a refusal fee counts once. A credit lowers it. |
| **Damaged goods** | Cost of refused pieces inspected as `damaged` or `missing`, and of pieces marked damaged in stock (at today's cost price). Pieces of a delivered order are already in COGS. Count corrections (`adjustment`) are not a loss. |
| **COD difference** | Σ `difference_cents` of invoices received in the range: what delivered orders were to bring minus what the carrier collected. |
| **Operating expenses** | Σ `expenses` in P&L categories: `packaging`, `shipping` (not tied to a shipment), `advertising`, `salaries`, `rent`, `software`, `other`. |
| **Net profit** | Net revenue − COGS − shipping cost − damaged goods − COD difference − operating expenses. |
| **Cash collected** | Σ `cod_remittances.net_received_cents` received in the range. |
| **COD receivable (outstanding)** | Σ `cod_amount_cents` of orders currently `awaiting_remittance`. A balance, not a range figure. |
| **Cash out** | Σ all expenses (including `inventory_purchase` and `production`) + refunds paid. |
| **Return rate** | (refused + returned orders) ÷ orders that reached `shipped`, in the range. |
| **Cost per delivered order** (marketing) | Advertising spend ÷ delivered orders attributed to the campaign. |

`inventory_purchase` and `production` expenses are cash out but **not** P&L expenses: their cost enters profit through COGS when goods are sold. Counting both would double-count.

These formulas will be implemented as SQL functions (one source for dashboards, exports and the AI assistant) in Phase 2 and tested with fixed fixtures.

### Carrier invoices (0.7.0)

- A carrier invoice is recorded once (unique reference per carrier).
- A delivered parcel whose amount differs from its order's COD does not block the invoice: once the owner accepts, the order is settled, and the difference is kept on it (`difference_cents`, order history) and taken from the profit **[DB]** (`20261228000900_invoice_difference_and_profit.sql`, `supabase/tests/95g_invoice_difference_and_profit.test.sql`). A parcel that is unknown or not delivered here still blocks it.
- Refusal fees, pickup fees and credits are stored as `other_charges_cents`, so that `net_received_cents` always equals the money actually paid.
- When those lines do not fully explain the gap, the owner must confirm the gap explicitly before recording.

### Marketing attribution (0.7.0)

- An order counts for a campaign only when it is linked to it, at entry or later.
- Spend counts when entered as an `advertising` expense with that campaign.
- Cost per delivered order and return on ad spend use **delivered** orders only. In COD, a confirmed order is not yet money.

## Assumptions (Phase 1)

- Single currency (MAD) per organization.
- Returns cover whole order lines; partial-quantity returns are added in Phase 2 by editing return items before receipt.
- Order lines cannot be edited after creation yet (Phase 2: allowed only before confirmation).

## Order intake and confirmation (0.3.0)

Rules marked **[DB]** are enforced by migration `20261116000400_order_workflow.sql` and covered by `supabase/tests/20_order_workflow.test.sql`.

### Cities and shipping fees
- A shared reference list of Moroccan cities (French and Arabic names, region, lower-case aliases such as "casa") is seeded; each organization can add its own (villages, neighbourhoods) **[DB]**. Free-text cities are still accepted so an order is never blocked, but only referenced cities count in per-city analytics.
- `shipping_rates` holds, per city, the fee charged to the customer, the carrier's cost and the return fee; `provider_id` empty = the default rate **[DB]**. A new order with a `city_id` and no explicit fee takes the default rate's customer fee **[DB]**.
- **Delivery pricing (1.13.0):** `organizations.delivery_included` chooses the default for new orders: off = the customer pays the city fee (above); on = delivery is included in the product price, so the default fee is 0 **[DB]**. A fee typed on the order always wins **[DB]**. Only owners and admins can change the setting (RLS `org_update`) **[DB]**. The carrier's cost (`shipping_cost_cents`) still counts in profit either way.

### Confirmation calls
- Each call is an immutable record: outcome (`confirmed`, `cancelled`, `no_answer`, `busy`, `unreachable`, `wrong_number`, `call_back_requested`, `other`), note, call-back time, who called **[DB]**.
- The first unanswered call moves a `new` order to `confirmation_pending`; `confirmed` confirms it (and reserves stock — if stock is short, the whole call is rejected and nothing is logged); `cancelled` cancels it and needs a reason; `call_back_requested` needs a time and schedules `next_call_at` **[DB]**.
- Orders keep `call_attempts`, `last_call_outcome` and `next_call_at` for the "calls to make today" list **[DB]**.
- Call notes are visible to owner, admin and operator only **[DB]**.

### Confirmation channel (1.8.0)
- Every confirmation attempt records its channel, `phone` (default) or `whatsapp`; a confirmation through `log_call_attempt` stores the channel on the order (`confirmed_via`); a direct status change leaves it empty ("manual") **[DB]**.
- `confirmation_channel_report(org, from, to)` counts, per channel, confirmed orders created in the period and how many were delivered, refused or returned, or are still in progress **[DB]**. Refusal rate = refused or returned ÷ (delivered + refused or returned).

### Risk and blocklist
- `customer_history(org, phone)` returns orders, delivered, refused, returned and cancelled counts and whether the number is blocked, for display at order entry **[DB]**.
- A blocked phone cannot get a new order; an owner or admin may override explicitly (`allow_blocked`) **[DB]**. Operators can add numbers; only owner/admin can edit or remove them **[DB]**.

### Editing before confirmation
- While an order is `new` or `confirmation_pending` (stock not reserved yet), lines, discount, shipping fee, COD, city, address and name can be changed; lines are re-priced from the catalog and totals recomputed; COD follows the total unless it was a deposit **[DB]**. After confirmation the order is locked (`ORDER_LOCKED`) **[DB]**. Every edit is logged in the timeline with what changed **[DB]**.

## Delivery day (1.23.0)
- An order can carry the day the customer wants it (`orders.deliver_on`), set while confirming, on the order, or from Delivery follow-up; only owners, admins and operators, only for orders not yet delivered, refused, returned or cancelled, never in the past nor more than 60 days ahead (`INVALID_DATE`); each change is written in the order history **[DB]**.
- The parcel goes to the carrier the day before that day: automatic sending skips it until then, and "to prepare" and the waiting-to-ship alert leave it out until the day before.
- A parcel already with the courier keeps its carrier status; the owner tells the courier or Sendit (the app does not change the carrier's schedule).

## Store orders (1.5.0)

Rules marked **[DB]** are enforced by `20261118000100_store_connections.sql` and covered by `supabase/tests/95_store_intake.test.sql`.

- A store order is imported at most once per store (`external_orders` and `orders` are unique on store + external id); repeated deliveries change nothing **[DB]**.
- An imported order starts as `new` with source `website`: it is called and confirmed like any other order, and stock is reserved only at confirmation **[DB]**.
- It is not imported, but kept as **needs attention** with a reason, when: the store is paused, the currency is not MAD, there are no lines or more than 50, the phone is not a valid Moroccan number, the customer is blocked, a SKU matches no active product, or there is no default warehouse **[DB]**. The merchant fixes the cause and retries, or dismisses it (owner, admin, operator) **[DB]**.
- Lines keep the price the customer saw in the store, and the catalog cost; the store discount is capped at the subtotal; a prepaid order has a COD amount of 0 **[DB]**. Editing a store order before confirmation re-prices its lines from the catalog, as for any order.
- The typed city is matched to the city list (French or Arabic name, or alias); otherwise kept as free text **[DB]**.
- Signing secrets are readable only by the server; connections and secrets are managed by owner/admin; the inbox is visible to owner, admin and operator **[DB]**.

### Order form on the Shopify product page (1.26.0)

Rules marked **[DB]** are enforced by `20261228000300_shopify_order_form.sql` and covered by `supabase/tests/95b_shopify_form.test.sql`.

- The order is saved in Merchant OS before the shopper is told it arrived; Shopify receives it afterwards. A failure there never loses the order: it stays `pending` and is sent again **[DB]**.
- One form makes one order, whatever the number of taps or retries **[DB]**. Before a second attempt the server looks in Shopify for the first one.
- The price and SKU come from Shopify, never from the browser. If Shopify does not answer, the catalog price of the SKU applies **[DB]**. Delivery is inside the price: no fee is added.
- At most 3 orders per phone number in an hour **[DB]**. There is no limit per connection since 1.28.2: every form arrives from Shopify's servers, so it would count all shoppers as one.
- The parcel carries the name typed on the order; the customer card keeps the name it already had. Another open order of the last 24 hours with the same phone and item is named in the internal note as a probable duplicate; both are kept **[DB]** (`20261228000600_form_name_duplicate.sql`, `supabase/tests/95d_form_name_duplicate.test.sql`).
- A blocked customer stays in the inbox and is not sent to Shopify **[DB]**.
- App keys are managed by owner/admin and readable only by the server; they are only ever sent to the shop address saved with them **[DB]**.

### Orders cancelled here (1.28.0)

Rules marked **[DB]** are enforced by `20261228000500_shopify_cancel.sql` and covered by `supabase/tests/95b_shopify_form.test.sql`.

- An order from the form cancelled in Merchant OS is cancelled in Shopify once **[DB]**. Shopify is asked for the order's state before and after; an order already cancelled or deleted there counts as done.
- Its pieces go back once. When Merchant OS sends the stock, Shopify is told not to restock: the next figure already includes them.
- An order cancelled before it was sent is never sent **[DB]**; one cancelled on its way is cancelled as soon as Shopify has it **[DB]**.
- A failure goes to Problems with its order, and stays to do until it succeeds **[DB]**.
- An order cancelled in Shopify is cancelled here when the home, orders or calls page opens, or at the next change; its pieces are free again. With a parcel it is left as it is and shown in Problems, once **[DB]** (`20261228000800_parcel_and_shopify_cancel.sql`, `supabase/tests/95f_parcel_and_shopify_cancel.test.sql`). An order deleted in Shopify changes nothing here.

### Products, prices and stock sent to Shopify (1.27.0)

Rules marked **[DB]** are enforced by `20261228000400_shopify_products.sql` and covered by `supabase/tests/95c_shopify_products.test.sql`.

- Merchant OS decides price and stock; a change made in Shopify is replaced the next time that product is sent.
- Stock for sale = on hand − reserved − pieces of orders not confirmed yet (`new`, `confirmation_pending`), never below zero **[DB]**. An order holds its pieces for 48 hours after it arrives, then they are for sale again and the order stays (1.28.3, `20261228000700_stock_hold.sql`, `supabase/tests/95e_stock_hold.test.sql`) **[DB]**. Confirming it later is refused when the pieces are gone **[DB]**. Shopify hears of the end of a hold at the next change, or when the home, orders or calls page is opened.
- The order form refuses more pieces than that, whatever Shopify shows **[DB]**, and more than 3 pieces in one order.
- Drafts stay here; products and variants switched off here get a stock of zero in Shopify **[DB]**.
- Only owner/admin turn it on or off **[DB]**.
- A new product gets a readable, unique address from its name and colour, else its SKU. The address of a product already in Shopify is never changed from here; when the merchant changes a published one, a redirect must go with it.

## Carrier scorecard (planned — with shipping, Phase 2)

Carrier choice is decided on the merchant's own measured data, not on carriers' marketing. Per carrier, and per carrier × city, over a chosen period:

| Measure | Definition (from shipments, returns, remittances) |
| --- | --- |
| Delivery rate | delivered ÷ (delivered + returned_to_sender) |
| Time to deliver | median shipped_at → delivered_at |
| COD payout delay | median delivered_at → remittance `received_on` |
| Outstanding COD | Σ COD awaiting remittance, aged |
| Cost per delivered order | (Σ shipping cost + return fees) ÷ delivered |
| Return handling | returns received ÷ refused/returned; damaged on inspection |
| COD discrepancies | Σ `difference_cents` of invoice lines |

Shown as a comparison table with sample sizes; a carrier with fewer than 20 shipments in the period is marked "too few to judge".

## Owner routines (planned — Phase 2b)

Requested by the owner (2026-11-16), from the "numbers and weekly habits" method: a solo merchant runs the business through fixed daily / weekly / monthly / quarterly / yearly routines. Every figure below is computed from records; anything that depends on a choice the app cannot make (such as a religious ruling) is a setting the owner chooses, shown next to the result.

### Additional records

| Record | Purpose |
| --- | --- |
| **Payables** ("ما عليك") | Money owed to suppliers and others: counterparty, amount, due date, paid amount/date. Distinct from expenses (a payable can be paid in parts, later). |
| **Cash accounts** | Cash box and bank accounts with an opening balance and dated movements, so *cash available today* is a real balance, not an estimate. COD remittances, expenses paid, refunds and owner withdrawals post to an account. |
| **Complaints** | Lightweight log before the full support inbox: customer, order, category (size, quality, delay, wrong item, other), resolution. Feeds the "repeated pattern" indicator. |
| **Decision log** | One decision per weekly review: what, why, the metric it should move; reviewed later as worked / did not work. |

### Weekly review page

The nine indicators, this week vs last week, each answering one question:

| Indicator | Question | Definition |
| --- | --- | --- |
| Cash available | How much do I really have today? | Σ cash account balances |
| Receivable | How much do carriers and customers owe me, since when? | COD awaiting remittance, aged (0–7, 8–14, 15+ days since delivery) |
| Payable | How much do I owe, when? | Open payables by due date |
| Inventory value | How much money is in stock? What is dormant? | Σ on_hand × cost; dormant share (see below) |
| Delivered orders | How much did I really sell? | Orders delivered in the week |
| Delivery rate | Improving or worsening? | delivered ÷ (delivered + refused + returned) among orders that reached `shipped` |
| Cost per delivered order | What does each real customer cost me? | advertising spend ÷ delivered orders |
| Contribution margin | What is left after variable costs? | delivered revenue − refunds − COGS − shipping cost − damaged goods − COD difference − advertising (= net profit before fixed costs) |
| Complaints & returns | Is there a repeated pattern? | counts by reason, product, city, carrier |

Then: an ads review block (spend, delivered orders and cost per delivered order per campaign) and the **decision of the week** field.

### Safe owner pay (1.3.0)

`safe = max(0, min(pay earned − withdrawn, cash balance − obligations due ≤ 30 days − reserve floor))`.

- **Pay earned** is the owner-pay fund's share of closed months only.
- **Cash balance** = opening + capital in ± corrections + carrier payouts − expenses − withdrawals, counted from the opening date.
- **Withdrawals** above `safe` need a written reason and are flagged.
- **Obligations** become expenses when paid.

### Monthly close

1. Net profit for the month (formulas above), with the unknown-cost indicator.
2. **Fund allocation ("الصناديق")**: the owner sets percentages once (e.g. restock, reserve, owner pay, zakat provision); the app proposes amounts from the month's net profit, the owner confirms, and confirmed allocations are recorded. Owner pay is a withdrawal from a cash account, never taken from restock money.
3. **Dormant stock report**: variants with no outbound movement for 30 / 60 / 90 days, quantity and value at cost.

### Yearly: zakat summary (assistance, not a ruling)

Zakat base on the owner's hawl date (set in the Hijri calendar):

```
zakat base = cash (all cash accounts)
           + inventory held for sale (valuation method chosen by the owner)
           + receivables expected to be collected
           − debts due (open payables due by that date)
zakat      = 2.5 % × zakat base, if base ≥ nisab
nisab      = value of 85 g of gold on the calculation day (gold price entered by the owner, with its date)
```

- Inventory valuation method is a setting: *market (selling) value on the day* (majority view) or *current purchase/wholesale cost*. The default is left unset; the owner chooses.
- Fixed assets (phone, computer, shelves, camera) are excluded.
- Doubtful receivables (e.g. COD aged 60+ days, disputed) are listed separately and excluded by default, with a switch to include them; a note says many scholars pay their zakat when collected.
- The page shows every line of the calculation with its source records, states that it is a calculation aid, and recommends confirming with a scholar. No price feed is assumed: the gold price is entered manually.
- Optional monthly zakat provision through fund allocation.

Also yearly: full evaluation (12-month trend of the nine indicators, best/worst products, decision log outcomes) and goals for next year (target values for chosen indicators, tracked on the weekly page).

## Product performance (reports, 1.15.0 / 1.16.2)
- Profit per product = delivered revenue (after its share of the discount, plus its share of the delivery fee paid) − cost of delivered pieces − its share of the carrier cost of delivered and refused parcels − its share of the ad spend (a campaign's spend for the period over the orders it brought, then over their lines by value).
- Verdict: winning when delivery ≥ 65 % and margin after ads ≥ 25 %; losing when profit after ads ≤ 0 or delivery < 50 %; too early under 20 orders; sleeping when in stock with no sale for 30 days.

## Money guardrails (1.16.0)
Defaults chosen by the owner on 2026-11-21; each can be changed in Pay and cash → Rules **[DB]**. Since 1.18.0 every amount is a **share of the capital**, so the same rules fit any capital: reserve 25 %, ad budget 15 % a month, loss cap 10 % per test (with 6,000 MAD: 1,500 / 900 / 600). A fixed amount can still be set (minimum reserve, fixed ad budget, a campaign's own cap). With no capital entered, these shares are zero: the rules start with the money **[DB]**.
- **Business value** = cash (same definition as the safe amount) + stock at cost + COD waiting at the carrier (orders awaiting remittance, net of the carrier fee) − unpaid obligations (stock bought on credit is not value). **Capital** = opening balance + money put in, from the opening date like cash **[DB]**.
- No expense, cash entry or withdrawal may be dated before the opening date (`BEFORE_OPENING_DATE`): it would escape the cash count **[DB]**. A recorded expense cannot be edited (only its description); to correct one, delete it and record it again, which passes the guard **[DB]**.
- **Capital floor (80 %):** when the business value is below 80 % of the capital, no owner withdrawal is accepted, even with a reason (`CAPITAL_BELOW_FLOOR`); the bell and the pay page say so **[DB]**. Since 1.18.1 an ad expense recorded below the floor needs a reason and is flagged `below_floor` (a new test should not start there) **[DB]**.
- **Reserve** = the larger of 25 % of the capital and the fixed minimum: no owner withdrawal may leave cash below the reserve (`RESERVE_PROTECTED`) **[DB]**. An expense that would needs a written reason of 10 characters or more and is flagged `reserve` **[DB]**.
- **Ad budget per calendar month:** the fixed amount if one is set, else 15 % of the capital. Since 1.17.0 the share of last month's delivered revenue (30 %, returned orders excluded) counts only when last month made money after ads (revenue − cost of delivered pieces − carrier − ads > 0); then the budget is the larger of the two. An ad expense that takes the month above it needs a reason and is flagged `ad_budget` **[DB]**. The app cannot stop the card: set the same limit in the ad platform.
- **Stock cap:** one stock purchase above 50 % of free cash (cash − obligations due within 30 days − reserve) needs a reason and is flagged `stock_cap` **[DB]**.
- **Loss cap per campaign (1.17.0):** one campaign = one product test, with a cumulative loss cap: its own amount if set, else 10 % of the capital (600 MAD with 6,000). Its result since the start = delivered revenue − cost of delivered pieces − carrier cost of delivered, refused and returned parcels − all its ad spend. When the loss reaches the cap, the bell and Reports say "stop this test", and any new ad expense on it needs a reason and is flagged `loss_cap` **[DB]**. A test ends at whichever comes first: 20 orders (judge it) or the cap. Past the cap with confirmed or shipped orders still out, Reports says "pause ads and wait" as long as those orders, if all delivered, could bring the result back above the cap; otherwise "stop" (1.17.1). Since 1.17.2 the result also subtracts the cost of returned pieces found damaged or missing, the best case subtracts the carrier cost of the pending parcels, and an ad expense with no campaign while a campaign runs needs a reason (`no_campaign`) **[DB]**. Situations checked against these rules: `docs/SCENARIOS.md`.
- Expenses are refused only for a missing reason, never for the amount: money spent outside the app must still be recorded. Paying a planned obligation is not checked **[DB]**. Every flagged expense and every withdrawal above the safe amount is listed in Reports → Money rules crossed, and in the Excel report.

## Taxes — draft specification (research 2026-11-16, NOT verified)

Provided by the owner's research. Every value here must be checked against the official text (CGI, law 114.13, DGI/ae.gov.ma, CNSS) or an accountant before it is loaded into the app. Confidence labels are the owner's research labels, downgraded where the source is secondary.

### Design rules (fixed)

- The app models a **merchant**: business figures only. It never asks for or stores the owner's personal situation (employment, salary, other income); combining activities is the owner's matter with their accountant.

- No rate, cap or bracket in code. A **`tax_rules`** table keyed by regime, parameter and **fiscal year** (`valid_from`/`valid_to`), each row with its source URL and the date it was verified. A missing rule shows "not configured", never a guess.
- **Every business form is supported by design**, not only auto-entrepreneurs. Three independent organization settings (each with an effective date, so a business can change form without losing history):
  - `legal_form`: `auto_entrepreneur`, `sole_proprietorship` (entreprise individuelle), `sarl`, `sarlau`, `sa`, `snc`, `other`, `not_registered`.
  - `tax_regime`: `auto_entrepreneur`, `cpu`, `rns` (résultat net simplifié), `rnr` (résultat net réel), `corporate_tax` (IS, companies), `not_set`.
  - `vat_status`: `not_liable`, `liable_monthly`, `liable_quarterly`, `not_set`.
  The valid combinations (e.g. IS only for companies; auto-entrepreneur regime only for the auto-entrepreneur form) are data, checked when the owner saves.
- **Regimes are data, not code paths.** Each regime in `tax_rules` declares its *base* (cashed turnover, invoiced turnover, turnover × coefficient, net profit) and its *method* (flat rate, rate + fixed amount by bracket, progressive brackets, minimum contribution). Adding a regime or a new finance-law year means adding rows, not changing the app.
- The app computes the base from its own records (cashed and invoiced turnover, expenses by category, net profit) and shows which figures each regime uses. Where a regime needs accounting the app does not keep (depreciation, payroll, non-deductible items), it exports the figures and marks the result as needing the accountant.
- The app produces **estimates and reminders**, never a filing.

### Regime 1 — auto-entrepreneur (the starting point)

| Rule | Value | Status |
| --- | --- | --- |
| Tax | cashed turnover × 0.5 % (commerce) / 1 % (services); liberatory (final tax on this income) | [مرجَّح] — consistent across sources; verify CGI art. 42 ter / 73 |
| Base | turnover actually **cashed** in the period; no expense deduction | [مرجَّح] |
| Annual caps | 500,000 MAD commerce / 200,000 MAD services | [مرجَّح] |
| Exceeding the cap | regime lost only after **two consecutive years** above it | [مرجَّح] |
| Deregistration risk | no declaration, or zero turnover declared, from the second year | [مرجَّح] |
| Services, single client | part above 80,000 MAD/year from one client: 30 % withholding | [مرجَّح]; not relevant to B2C commerce |
| Declaration and payment | monthly or quarterly, before the end of the following month | [مرجَّح] |
| AMO contribution | unknown | [تخمين] — no value until confirmed with CNSS |
| Excluded activities | include importers/exporters and jewellery traders (wholesale and retail) | [مرجَّح] per DGI guide as reported; the app shows this list as help text when choosing the regime |

Open question for the accountant: for COD, is "cashed" the gross amount paid by the customer or the net remittance after carrier fees? The app reports both.

App behaviour: per-period cashed turnover and estimated tax; progress to the annual cap (warning at 80 %, alert at 100 %, note on the two-year rule); reminder before each declaration deadline; alert when a period with sales has no declaration recorded; alert when sales are recorded while `tax_regime = not_registered` ("register before your first real sales").

### Regime 2 — CPU (after the auto-entrepreneur cap)

- CPU = (turnover × profession coefficient) × 10 % + annual complementary amount. Commerce cap 2,000,000 MAD. [مرجَّح]
- Complementary amount by CPU due (2021 schedule, check for changes): < 500 → 1,200; 500–1,000 → 1,560; 1,001–2,500 → 2,280; 2,501–5,000 → 2,880; 5,001–10,000 → 4,200; > 10,000 → 14,400 MAD. [مرجَّح, possibly outdated]
- E-commerce coefficient: unknown (CGI art. 40 table). [تخمين] Without it the app shows the formula and "coefficient not configured".

### Regime 3 — real regime (RNR)

- Taxed on net profit (revenue − deductible expenses) with the progressive income-tax scale. Scale reported for 2026: 0–40,000: 0 %; 40,001–60,000: 10 %; 60,001–80,000: 20 %; 80,001–100,000: 30 %; 100,001–180,000: 34 %; > 180,000: 37 %. [مرجَّح]; a reform to three brackets with a 30 % top rate was reported as proposed, unverified.
- Out of scope for automatic calculation: it requires full accounting. The app exports the year's revenue, expenses and profit for the accountant.

### Companies — corporate tax (IS) and VAT (to research)

Required for SARL / SARLAU / SA and any business that outgrows the individual regimes. Not yet researched: IS rates and minimum contribution (cotisation minimale), VAT rates and declaration rules, invoicing obligations. Nothing is specified until the official texts are checked. Supporting records the app will need regardless: invoices with sequential numbering, VAT per line (rate, base, amount) when `vat_status` is liable, purchase invoices with deductible VAT.

### Not covered yet

Customs and import duties, local taxes (e.g. professional tax), social contributions (AMO/CNSS). To be researched separately.

