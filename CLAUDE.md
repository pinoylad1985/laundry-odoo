# Laundry POS — Claude Code Project Context

## What This Project Is
A custom Odoo 19 Enterprise module (`laundry_pos`) for **laundryx** that adds a laundry-specific
workflow to the Point of Sale (POS). It is self-hosted on a single VPS via **Docker Compose** (production + staging — see below).

> **Full feature/technical reference:** [docs/laundry-pos-customizations.html](docs/laundry-pos-customizations.html)
> documents every customization in detail. End-user guide: [docs/laundry-pos-module-guide.html](docs/laundry-pos-module-guide.html).
> Keep those in sync when behavior changes.

## Deployment
Self-hosted on a single VPS via **Docker Compose** (Odoo 19 + Postgres + Caddy reverse proxy with HTTPS),
fronted by Cloudflare.
- **Production** — `main` branch → `odoo.laundryx.app` (database `laundryx`).
- **Staging** — `staging` branch → `staging.laundryx.app` (database `laundryx_staging`).

Promotion flow: work → push to `staging` → run the staging deploy → test → open a PR to merge `staging` → `main`
→ run the production deploy (backs up first, pulls `main`, restarts, upgrades the module).

Deploy scripts live on the VPS in `/opt/odoo` and **take the module(s) as an argument** — bare invocation just
prints usage. They run the module upgrade themselves, so **do NOT** follow a deploy with
*Apps → Update Apps List → Upgrade*; that is handled.
```bash
ssh -t root@72.62.244.190 'cd /opt/odoo && ./deploy-staging.sh laundry_pos'   # pauses for a `yes` prompt
```
Deploy only the module(s) actually being promoted — `laundry_pos` and `laundry_account_reports` move separately.

- **GitHub repo:** https://github.com/pinoylad1985/laundry-odoo
- **Odoo version:** 19 (Enterprise) · **Python:** 3.13 · **Frontend:** OWL 2

## Module Structure
```
laundry_pos/
├── __manifest__.py                  # depends: point_of_sale; assets glob static/src/**/*.{scss,js,xml}
├── models/
│   ├── pos_order.py                 # laundry_* fields on pos.order (+ computed due/phone/address + laundry_secondary_type); PosOrderLine.laundry_actual_weight
│   ├── res_partner.py               # pos_tag_names computed char (for receipt tags)
│                                    #   + phone_last10() and the one-customer-per-number guard
│   ├── laundry_service_type.py      # laundry.service.type catalog model (5 seeded types)
│   └── laundry_order_service.py     # laundry.order.service — ONE ROW PER SERVICE per order
│                                    #   (staff / processed date / status) + the WDF mirror;
│                                    #   shown as stacked lines INSIDE the existing 3 columns
├── security/ir.model.access.csv
├── views/pos_order_views.xml        # backend POS Orders list → adds Service Type + Secondary Type columns
├── data/
│   ├── laundry_service_type_data.xml   # seeds the 5 service types
│   └── demangle_server_action.xml      # one-time Contacts maintenance action (not POS runtime)
└── static/src/
    ├── utils/
    │   ├── laundry_instructions.js  # LAUNDRY_MENU: 4 service products matched BY NAME
    │   ├── laundry_products.js      # name matching, TAT helpers, configured-line vals, wdfBilledQty
    │   ├── laundry_storage.js       # localStorage per-order persistence (keyed by uuid)
    │   └── partner_search.js        # multi-word partner match + server-search domain builder
    ├── new_order_modal/             # 4-step modal (customer / services / type / schedule)
    ├── settle_modal/                # Settle modal: customer search → settle orders/invoices/due/deposit
    └── overrides/
        ├── pos_store.js             # addNewOrder flag, selectPartner block, no-merge, printReceipt, getDefaultSearchDetails, pay gates (incl. WDF min-weight billing), addLineToCurrentOrder (WDF qty guard + grid-add weight)
        ├── navbar_patch.*           # New Order / Settle Order / Order List hub buttons (active-highlight + mutual-exclusion + z-index lift; refund locks New Order + Settle)
        ├── product_screen_patch.*   # New Order modal, setup banner, grid lock, rehydrate, _laundryPurpose (sell/settle)
        ├── ticket_screen_patch.*    # Order List customer-search bar (multi-word + server search); full-order refund (no partial) + reworded note
        ├── partner_search_patch.js  # multi-word partner search in the core Customer picker (⚠ upgrade note below)
        ├── partner_block_patch.*    # redirect core settle/deposit menu items into the Settle modal
        ├── order_display_patch.js   # fixed line order (WDF→Press→DWC→Shoe)
        ├── order_summary_patch.js   # tap a laundry line → fresh configurator; WDF billing sweep
        ├── order_line_patch.*       # per-line receipt attributes (incl. WDF Actual Weight), WDF/Press count lines, WDF qty shown to 1 decimal
        ├── pos_order_line_patch.js  # qty rules (DWC/Shoe=1; WDF = weight, LOCKED from manual numpad edits; Press>1) + allowWdfQty guard
        ├── product_configurator_popup_patch.* # Actual Weight input (required) + weight stash, pre-fill, TAT lock, crash guard
        ├── order_receipt_patch.*    # multi-copy thermal receipt
        ├── receipt_header_patch.* + receipt_header.xml + laundry_receipt.scss
        └── opening_control_popup_patch.* / closing_popup_patch.* / cash_control.scss  # cash control
```

> **No `product_template.py` and no product views.** The old "Laundry Services tab" / `laundry_service_type_ids`
> M2M / `productsToDisplay` filtering were **removed**. Products are now recognised by NAME (Wash-Dry-Fold,
> Dry/Wet Clean, Shoe Clean, Press) via `LAUNDRY_MENU`.

## Key Technical Decisions
- **No `_load_pos_data_fields` override on `pos.order`** — its default returns `[]` (read ALL fields), so our
  selection fields load automatically. Overriding it to a specific list would drop lines/partner/amounts.
- **Order fields are computed-stored, NOT `related`** — a stored `related` is writable and would push values back to
  `res.partner` (POS could wipe the customer's phone on sync). Computed = one-way (partner → order).
- **`addNewOrder` stays synchronous** — it's called 10+ places without `await`; async leaves `order.uuid` undefined
  before navigation → `/product/undefined` crash. We set `order._needsLaundrySetup` and let ProductScreen react.
- **Products matched by NAME, not IDs/tags** — survives DB restores and re-seeding; no per-product config needed.
- **localStorage for laundry meta** — the `laundry_*` JS fields aren't server-synced, so they're rehydrated across reloads.
- **Turnaround (TAT) is computed from the schedule and locked** — not a free cashier choice; keeps lines/receipt consistent.
- **Configurator crash guard** — `initAttributes()` pre-seeds `state.attributes` for every value's `attribute_id` so
  malformed products (e.g. after a DB restore) don't crash the popup.
- **Nothing is pre-selected in the configurator on a laundry service** (v1.5.8) — core ticks the FIRST
  value of every attribute, so a size/type nobody chose could ride onto the line and its price just by
  pressing Add. `initAttributes()` clears them back to `[]` (core's own empty shape) for the 5 laundry
  products. **Turnaround is exempt** — the schedule sets it and it renders locked. The gate already
  existed: `confirm()` refuses to Add while `laundryAllAttributesSelected` is false, and the template
  prints "Please select all options before adding." Same reasoning as the New Order date strip.
  ⚠ **Core has CHANGED the key of `state.attributes` once already, and it broke this silently.**
  Builds before `19.0-20261123` keyed it by the line's **`attribute_id.id`**; that build and later
  key it by the attribute **LINE's own `id`**. Every pre-select, the TAT lock and the clear above
  write into that object, so the wrong key writes nowhere: on the 2026-11-26 staging core update the
  popup opened with core's first value ticked on all 5 services AND refused to Add
  ("Please select all options before adding"), because the clear missed and the check read an empty
  key. It is no longer assumed - `_laundryKeyMode()` **probes** the keys core's own `setup()` seeded
  (one entry per line) and `_laundrySetSelected()` writes through it, so one file serves either core;
  and `laundryAllAttributesSelected` asks core's own **`selectedValues`** instead of a state key, so
  it cannot disagree with what is about to be submitted. Probe FIRST, before the crash guard adds any
  entry - a stray key makes it lie.

## Navbar hub buttons (New Order / Settle Order / Order List)
The navbar (`navbar_patch.*`) carries three buttons (desktop = text, mobile = icons). A blank order has no chosen
purpose; clicking decides it. **There is NO setup banner for a blank/idle order** — only the navbar buttons + a locked
product grid ("Tap New Order or Settle Order above to begin").
- **New Order** → opens the New Order setup modal **for the current order** (does NOT create/navigate to a new order —
  that navigation fails under the POS service worker; use the native ＋ to start the next order). Dispatch: navbar fires a
  `laundry-action` DOM event; `ProductScreen._runLaundryAction` handles it.
- **Settle Order** → opens the Settle modal (`settle_modal/`), a customer search where each row surfaces that customer's
  real `pos_settle_due` action (Settle orders / invoices / due / Deposit). The Control Button customer pre-fills it.
- **Order List** → navigates to `TicketScreen`; `ticket_screen_patch.*` adds a customer-search bar above the core SearchBar.
- **Mutual exclusivity via `order._laundryPurpose`** (`'sell'|'settle'`, set on click in `_runLaundryAction`): once set,
  the navbar getters `laundryActiveSell`/`laundryActiveSettle` disable the *other* button and highlight the active one
  (solid primary). Restored after reload from stored status / settle lines. To switch an order's type, start a fresh order.
- **Buttons need `position-relative; z-index`** — the core `pos-leftheader` has an invisible `position-relative w-100`
  layer that (per CSS painting rules) sits over the leftmost button and eats its clicks; the lift fixes it. Don't remove it.
- **Order List is independent of the Customer Control Button** — `PosStore.getDefaultSearchDetails` is overridden to
  always return a blank search; core otherwise seeds the order search with the current order's partner name.

## Service Types (seeded data + frontend list)
| Code | Label |
|------|-------|
| `dropoff` | Drop-off |
| `dropoff_delivery` | Drop-off & Delivery |
| `pickup_delivery` | Pickup & Delivery |
| `locker` | Locker |
| `self_service` | Self-service |

## Receipt tax lines, disclaimer, ORDER # — v1.4.18
- **Disclaimer at the very BOTTOM of every copy** (v1.4.18; it was at the top in 1.4.17): "THIS IS NOT AN
  OFFICIAL TAX INVOICE. FOR LAUNDRY CLAIM TRACKING AND INTERNAL REFERENCE PURPOSES ONLY." — appended with
  `position="inside"` on `.pos-receipt`, so it lands after core's company/contact block and the hidden
  "Powered by Odoo" line. Reuses the `laundry-copy-header` class for the same size/bold + print override.
- **Subtotal / VAT lines only for a VAT Registered fiscal position.** `order_receipt_patch.xml` adds
  `laundryShowTaxBreakdown` to core's `pos-receipt-taxes` `t-if`; the getter matches
  `order.fiscal_position_id.name` **exactly** (trimmed, case-insensitive) against `VAT Registered`. Exact, not
  substring, so "Non-VAT Registered" doesn't match. Renaming that fiscal position hides the breakdown. Total
  always prints.
- **"ORDER # "** is prefixed to the Order Number (`tracking_number`, NOT `pos_reference` which is the Receipt
  Number) inside core's tracking-number wrapper, so it shows only when core shows the number.

## New Order modal keys — v1.4.32 (supersedes 1.4.21–1.4.31)
The modal's choices are laid out as flush blocks of **numpad keys** — core's own
`.numpad-button` (`point_of_sale/.../numpad/numpad.scss`), double height at **88px**, in
`static/src/new_order_modal/new_order_modal.scss` scoped to `.laundry-touch.laundry-neworder`.
- **Colour means ONE thing: selected.** The chosen key is solid `btn-primary`, every other key
  is plain `btn-secondary` grey. The service **+/−** steppers are the only tinted keys left
  (`o_colorlist_item_numpad_color_1` / `_10`) — there red/green IS the control. The v1.4.22
  per-key tints on customer types / service types / dates / hours were removed for this.
  ⚠ A key gets colour ONLY from `o_colorlist_item_numpad_color_N` (it sets `--bg`); with no
  tint class `--bg` is unset and `btn-primary` falls through to solid primary. That's the
  mechanism — don't "fix" it by hard-coding backgrounds.
- **Compound scope `.laundry-touch.laundry-neworder` is deliberate** — the asset glob loads
  `new_order_modal/` before `touch/` (alphabetical), so a plain `.laundry-neworder .btn` would
  lose to `.laundry-touch .btn`. Don't simplify the selector.
- **Service types: 2 columns filled DOWN** (`.laundry-grid-types`, `grid-auto-flow: column` +
  `grid-template-rows: repeat(3, 1fr)`) — left column Drop-off / Drop-off & Delivery /
  Self-service, right column Pickup & Delivery / Locker. The column split is the *order of
  `SERVICE_TYPES`* in `new_order_modal.js`, not markup — reordering that list re-lays the grid.
- **Hours: AM and PM are two separate blocks** with a gutter between them
  (`laundry_pos.HourPills` wraps two `laundry_pos.HourBlock` calls; `amHours`/`pmHours`
  in the JS). Each block is 2 columns of 6 filled DOWN, so a column is a block of time
  (12 AM–5 AM | 6–11 AM · 12 PM–5 PM | 6–11 PM) and 9 AM is never adjacent to 9 PM.
  The halves use `flex: 1 1 0` (`.laundry-hour-half`), NOT Bootstrap's `flex-fill`
  (`1 1 auto`), which would size them by their labels instead of evenly.
- **A date is picked on ONE full-width key: the horizontal date strip** (`DateWheel`,
  `new_order_modal/date_wheel.{js,xml}`). It replaced the 📅 `input[type=date]` in v1.4.23
  and the separate Today / Tomorrow keys in v1.4.29 — those two are now items in the strip
  like any other, marked `(Today)` / `(Tomorrow)` under the date.
  - **It flicks SIDEWAYS**, spanning the last 5 days through ~2 months out (`startOffset: -5`,
    `days: 67`), so a backdated order and a far booking are both reachable.
  - **Every field OPENS centred on today, but NOTHING is pre-selected** (`_initialIndex`
    falls back to today; the state's dates stay `""`). Opening there saves the flick for the
    common case; not selecting keeps a schedule from being confirmed without being looked at.
    While nothing is picked, no item is dimmed either — there is no selection to make stand
    out, so blurring the whole strip would only cost legibility.
  - **`ITEM_W = 120` in `date_wheel.js` MUST equal `$laundry-wheel-item-w` in the SCSS** — the
    scroll offset is read back as an item index (`round(scrollLeft / ITEM_W)`).
  - **`padding-inline: calc(50% - item-w/2)` on the list** is what lets the first and last
    dates reach the centre band, AND what makes `scrollLeft = index * ITEM_W` centre item
    `index` at any modal width. Change one of the two and the JS index goes wrong.
  - `onSelect` fires only after a **150 ms settle**, so sliding past a date doesn't pick it.
  - ⚠ **A programmatic scroll must not count as choosing.** `_scrollToIndex` mutes selection
    for the scroll it triggers (`this._muted`), and `onPointerDown` unmutes the moment the
    cashier touches the strip. Without this the `onMounted` scroll fires the scroll handler,
    whose settle then selects whatever date the strip opened on — which is exactly the
    "default date" that was supposed to be gone (the v1.4.24–1.4.31 bug; it only appeared
    once past days made the opening index non-zero, so `scrollTo` actually moved something).
  - **The selection is a band on the COLUMN; the key itself stays grey.** The key shows the
    neighbours too, so colouring the whole key highlights dates that were NOT picked (the
    v1.4.26 bug). `.laundry-wheel-item-active` = primary + white + bold;
    `.laundry-wheel-item-idle` = grey + `blur(0.7px)`.
  - **`onWillUpdateProps` rolls the strip to a date set from outside** (an order being edited)
    — otherwise the highlighted column would sit off-screen and the key would look empty.
  - The list is `position: absolute; inset: 0`, NOT `height: 100%`: the key's height comes from
    `min-height`, which a percentage height can't resolve against.
- All four date rows are ONE `laundry_pos.DateRow` sub-template (same `t-set` pattern as
  `HourPills`), so the strip exists once instead of four times.
- **Continue is ALWAYS enabled; pressing it when incomplete marks the gaps red.** It used to
  be `disabled` until `canConfirm`, which said nothing about *why*. Now `confirm()` sets
  `state.showErrors` and returns; every `missing*` getter (and `isMissing(stateKey)`, which the
  date/hour sub-templates call with the `field` they were handed) is gated on that flag, so the
  modal never scolds a cashier about a section they haven't reached. The marks clear themselves
  as each gap is filled. `.laundry-invalid` is an **outline**, not a border — the key grids are
  flush blocks, so a border would resize every key inside them.
- `fmtDateLabel` splits `YYYY-MM-DD` and builds a **local** `new Date(y, m-1, d)`. Do NOT pass
  the string to `new Date()` — a bare date string is parsed as UTC and renders as the previous
  day here.

## Touch sizing for our modals — v1.4.20
The POS runs on touchscreen laptops. Our dialogs were built at mouse metrics (lots of `.btn-sm`,
~31px, spaced `gap-1` = 4px); they are now held to a **44px tap-target floor with 8px between
adjacent targets**.
- **One stylesheet, `static/src/touch/laundry_touch.scss`, scoped to `.laundry-touch`** — passed by
  each of our dialogs as the Dialog **`contentClass`** prop. That prop lands the class on
  `.modal-content`, which is why it also covers the **footer** buttons; `bodyClass` would not, since
  the footer is a slot rendered outside the body div. Core POS dialogs keep their own metrics.
- `.btn` becomes `inline-flex` + centred, because `min-height` alone leaves the label pinned to the
  top of the button. `.btn.text-start` re-left-aligns the list-style buttons (service types, refund
  tabs).
- Template-side, `.btn-sm` was dropped and `gap-1` widened to `gap-2` on: the 24 hour pills, the
  quick-date row (both since rebuilt as numpad grids — see v1.4.23), the service +/− steppers, the customer-row Unselect / Edit Details, and every
  Settle row action (those take payments — they were the smallest, tightest targets in the module).
- **RefundGatePopup's three mode tabs left the `btn-group`** (flush, zero gap) for a stacked
  `gap-2` column, so two different approval paths are never a near-miss apart.
- `ReprintCopiesPopup` already followed this (whole row is the target, `p-3`) — it's the pattern.
- ⚠ The **product configurator** is CORE's dialog, so it has no `.laundry-touch`; its pills are
  already `btn-lg` and our weight/note inputs are `form-control-lg`.

## Express pricing per item — v1.4.19
Express used to be a flat **+50** (the `price_extra` on the Turnaround "Express" value). It is now a
**per-item price**: every attribute value carries **`laundry_express_price`** ("Express Price",
`models/product_attribute.py`), edited right next to Extra Price on the product's Attributes tab
(views inherit `product.product_template_attribute_value_view_tree` / `_view_form`).
- **Express Price REPLACES Extra Price, it is not added to it.** `0`/unset = charge the normal Extra
  Price even on an express order, so every non-laundry product and any item without an express price
  behaves exactly like core. The Turnaround Express value's own `price_extra` is set to **0** in Odoo.
- **"Is this express?" is read off the SELECTION**, not the order — `laundryIsExpressSelection(values)`
  looks for a selected value whose attribute name starts with `Turnaround` and whose own name contains
  `express` (same convention as `withTatTurnaround` / `isTurnaround`). `laundryEffectiveExtra(value,
  isExpress)` then returns the price one value contributes. Both in `utils/laundry_products.js`.
- **Three paths all had to be covered**, and they price independently:
  1. cart-tap re-configure → `buildConfiguredLineVals` (sums `laundryEffectiveExtra`);
  2. product-grid add → core's `computePayload().price_extra`, which reads the configurator's
     `get priceExtra()` — **overridden** in `product_configurator_popup_patch.js`;
  3. the modal's header total — same overridden getter (core builds the title from it).
  A schedule change re-prices existing lines for free: `_reapplyTatToLaundryLines` removes and re-adds
  each line through `buildConfiguredLineVals`.
- The **price pill** next to each option shows the effective price via `laundryValueExtra(value)`,
  patched onto `BaseProductAttribute.prototype` (both `RadioProductAttribute` and
  `PillsProductAttribute` templates), so the pill never disagrees with what gets billed.
- ⚠ `_load_pos_data_fields` on `product.template.attribute.value` is **extended with super()**, not
  replaced — dropping core's list would break the configurator entirely.

## Two price books: Makati and BGC — v1.5.26
The shop runs **two price sets** (its two customer estimators carry one each —
makati.laundryx.app, bgc.laundryx.app) and the difference is **item by item, not a
percentage**, so an order has to say which book it was rung up on:
**`pos.order.laundry_area`** (`'makati'` / `'bgc'`, `default='makati'`, a column on the Orders
list and a read-only field on the order form).
- **It cannot be read off the register — ONE register serves both areas.** Makati is the shop
  plus its two lockers; BGC is a locker **and pickup & delivery**, with no shop of its own. So a
  BGC job arrives two ways and only one of them carries a locker. Hence a field, not a lookup:
  - **Locker** → from the locker **SITE** (`laundry_locker`, below);
  - **Pickup & Delivery** → asked of the cashier in the New Order modal;
  - the other three → always `makati`; they only exist at the shop.
- **Defaulted, not left blank**, and that default fills every existing row on upgrade: every
  order ever taken was billed at Makati rates, so a blank would read as "no price book" on
  orders that plainly had one.
- **NO PRICELIST ANYWHERE.** An Odoo pricelist can only move a product's own Sales Price, and it
  **cannot vary an attribute value's Extra Price** — which is where most of a laundry line's
  price lives. The whole Makati→BGC difference is carried on the **attribute values** instead,
  because every laundry product has at least one mandatory attribute each line must answer
  (the configurator refuses to Add until it is), so there is always a value to hang the
  difference on. WDF soil 0/5/10 → 15/20/25 against a 45 base = 60/65/70; Press SMALL/LARGE
  0/20 → 10/30 against 30 = 40/60; and so on.
- **Four prices per option, one per book × turnaround** —
  `product.template.attribute.value`, edited side by side on the product's Attributes tab
  (`models/product_attribute.py`, `views/product_attribute_views.xml`):

  | | Regular | Express |
  |---|---|---|
  | Makati | Extra Price (`price_extra`, core) | Express Price (`laundry_express_price`) |
  | BGC | BGC Price (`laundry_bgc_price`) | BGC Express Price (`laundry_bgc_express_price`) |

  **The one that applies REPLACES the others, never adds to them**, and a box left at 0/unset
  falls back to its Makati counterpart in **ONE step**: BGC express → BGC Express Price, else
  the Makati express price (Express Price, else Extra Price); BGC regular → BGC Price, else
  Extra Price. So an option nobody has given a BGC price is charged at the Makati price, and
  every non-laundry product is untouched. One function decides it —
  **`laundryEffectiveExtra(value, isExpress, isBgc)`** in `utils/laundry_products.js`, and
  `laundryIsBgcOrder(order)` beside it is the only place that asks "is this BGC?".
- **The same three paths as express pricing, priced independently** — cart-tap re-configure via
  `buildConfiguredLineVals` (which reads the area off `pos.getOrder()`), the product-grid add
  via the overridden `get priceExtra()`, and the configurator's own price pill via
  `laundryValueExtra`. ⚠ `BaseProductAttribute` has **no `this.pos`** (unlike the popup), so
  the pill reads the order off `this.env.services.pos`.
- ⚠ **Both pricing paths SKIP values whose attribute is `create_variant === "always"`.** A BGC
  price on such an attribute is silently ignored and that product would need a different
  mechanism. The laundry item attributes must stay **`no_variant`**.
- **A schedule or area change re-prices what is already in the cart for free** —
  `_reapplyTatToLaundryLines` rebuilds each laundry line through `buildConfiguredLineVals`.
  ⚠ `order.laundry_area` is therefore set **BEFORE** that call in `product_screen_patch`'s
  submit block; set after it, the lines would keep the old book's prices.
- **The modal asks on Pickup & Delivery ONLY** (`areaAsked`), as a sub-choice **inside** the
  Service Type section rather than a numbered step — it is the one type that does not say where
  it is. Nothing is pre-selected (the areas price item by item, so a default is a price nobody
  looked at); `missingArea` marks it on a failed Continue like every other gap; and the area is
  cleared with the schedule in `selectServiceType`, so a pick made under one type cannot ride
  onto another.
  - **`payloadArea` returns `null` for a Locker order**, meaning *leave the order's area alone* —
    the site has already decided it. `product_screen_patch` writes the area only
    `if (result.area)`, which is also what puts it back to `makati` when a cashier picks
    Pickup & Delivery / BGC and then changes the type.
- **The locker side is keyed by CODE, like the site name** — **`LOCATION_AREAS`** beside
  `LOCATION_NAMES` in `laundry_locker/models/laundry_locker_sync.py`, read by
  `_location_area(code)` and carried on **`_pos_row()`** as `area` (so the claim result carries
  it too — a claim result IS a row). `new_order_modal_patch` sets `order.laundry_area` on claim
  and puts it back to `makati` in `releaseLockerClaim`.
  - ⚠ **An unmapped code yields `False`, NEVER a fallback to Makati**, and the register then
    leaves the order's area alone. A guess here would quietly bill a BGC bag at Makati rates.
    **A new locker's code must be added to `LOCATION_AREAS` before that locker goes live.**
  - The three sites: **`LX-0001`** THE RISE (Makati) · **`LX-002`** AIR (Makati) ·
    **`LX-003`** TURF (BGC — Avida Towers Turf BGC).
  - ⚠ **The digits are NOT a fixed width**, and the keys are the FEED's own spelling:
    Rise is `lx_0001` at the source while Air and Turf are `LX-002` / `LX-003`.
    `_location_code` settles only the separator and the case. It used to zero-pad every
    code to four digits, which looked canonical and was really Odoo inventing a code no
    other system used — PudoPro, Firebase and the dashboard all say `LX-002`, so Odoo was
    the one place Air had a different name. `laundry_locker/migrations/1.1.42` un-pads the
    rows it already wrote. **Add a new locker EXACTLY as the feed sends it.**
- **Printed on EVERY receipt** (`Area:`, `receipt_header_patch` + `receipt_header.xml`),
  Makati included: the line is there to settle a price query, and a line that is only there
  sometimes cannot do that — a receipt with nothing on it would mean "Makati" to the shop and
  nothing at all to the customer holding it. Read straight off `laundry_area`, a **stored**
  field, so unlike the schedule it is still right on a reprint from another device.

## Reprint copy picker — v1.4.16
Reprinting used to always print the FULL set of copies. Now `PosStore.printReceipt` opens
**`ReprintCopiesPopup`** (`static/src/reprint_picker/`) so the cashier picks which copies to print.
- **First print vs reprint:** the print straight after payment prints everything automatically (no extra tap
  at checkout); every print after that opens the picker. The ONLY reprint signal is **"this order has already
  been printed"** — `order._laundryPrinted` (in-memory) or `lsWasPrinted(uuid)` (localStorage, key
  `laundry_pos_printed`), set together at the end of `printReceipt`. Persisting it means a reload, or a later
  session's Order List reprint, still gets the picker.
- ⚠ **Do NOT use `opts.order` as a reprint signal.** That was the first attempt and it was wrong: core passes
  the order on the **post-payment** print too, so the picker appeared on the very first print.
- **Nothing is pre-ticked** and Print is disabled until at least one copy is selected, so a stray tap
  prints nothing. Cancel / empty selection prints nothing and returns early.
- **Copy order = SHOP → TRANSACTION (1/n…n/n) → CUSTOMER**, set once in `computeLaundryCopies` and used for
  BOTH the picker's row order AND the physical print sequence (the automatic post-payment print included).
  Shop copy leads because it's the one most often reprinted on its own.
- **`laundryReprintOptions(order)`** (in `overrides/order_receipt_patch.js`) = `computeLaundryCopies` plus a
  **disabled** CUSTOMER COPY row when the service type doesn't produce one (Pickup & Delivery, Locker) —
  greyed with a reason rather than hidden, so its absence is visible and not confusing.
- The tick is a **FontAwesome icon, not a native `<input type=checkbox>`** — OWL's `t-att-checked` sets the
  attribute, which desyncs from the DOM property once the browser toggles it natively. Don't "simplify" it back.

## Schedule display (Pickup / Delivery / Claim) — v1.4.15
The cashier's picked schedule lives on `order.laundry_schedule`, a **plain in-memory JS prop** — it does NOT
survive a page reload, an order re-sync, or a different device/browser. `laundry_service_type` (a real stored
field) always does. So **never gate a schedule fallback on `laundry_service_type` being missing** — that was
the v1.4.14 bug: both fallbacks (the localStorage rehydrate in `product_screen_patch`, and the receipt's own)
were `if (!svcType)`, which is never true for a set-up order → the Pickup/Delivery lines silently vanished
from the receipt + setup banner after any reload, while Service Type / TAT / Customer Type still printed.
- **The durable source is the stored fields** — `laundry_pickup_datetime` / `laundry_delivery_datetime` /
  `laundry_claim_datetime` on `pos.order`, written at modal submit. `fmtStoredDateTime()` in
  `utils/laundry_products.js` renders them in the same `YYYY-MM-DD h:mm AM` shape as `fmtDateTime12()`.
- **Resolution order** (receipt `receipt_header_patch` + banner `product_screen_patch`): in-memory
  `laundry_schedule` → localStorage → **stored datetime fields**. The last one always works.
- POS loads datetime fields as **luxon DateTime in local time**; `fmtStoredDateTime` also handles a raw
  string/Date defensively (serialized values are UTC and must be shifted to local, else PH time is off by 8h).

## Customer Account payment gate — v1.4.14
On a **Drop-off**, **Drop-off & Delivery**, or **Self-service** order, tendering via **Customer Account**
(the pay-later / on-account method, `pos.payment.method.type == 'pay_later'`) requires a **manager PIN**. The
remaining service types (**Pickup & Delivery**, **Locker**) are unaffected — Customer Account is allowed freely.
- The gated set lives in ONE place — `ACCOUNT_GATED_SERVICE_TYPES` in `overrides/payment_screen_patch.js` —
  used for both the gate check and the popup message (`No Customer Account for the following service types: …`).
- Gated in `addNewPaymentLine`: if the tapped method is `pay_later`, the order's `laundry_service_type` is in
  that set, and it isn't approved yet, the add is blocked and the **`ManagerPinPopup`** (`static/src/manager_gate/`)
  opens. On a valid PIN (`pos.order.check_laundry_manager`, the same `is_laundry_manager` check the refund gate
  uses) it records the manager and re-enters to add the line.
- **Approval is per-order and sticky:** once approved, `pos.order.laundry_account_approved_by` (a stored Char,
  set frontend-side, synced like the other laundry fields; an optional column on the POS Orders list) holds the
  manager's name and the tender can be added/removed/re-amounted without re-prompting.
- ⚠ **Operational dependency:** if NO employee has `is_laundry_manager` + a PIN, this gate can never be
  satisfied → Customer Account is effectively **blocked** on Drop-off orders. Configure managers first.

## Service Products (matched by name)
| Code | Name contains | Quantity behavior |
|------|---------------|-------------------|
| `wdf` | Wash-Dry-Fold | weight-based — **Actual Weight** entered in the configurator (required, 2 decimals); billed qty = `max(actual rounded to a WHOLE kg, min)` — decimal **above 0.40 rounds up**, 0.40 and below rounds down; min = 6kg single / 4kg each multi. Qty **locked from manual numpad edits**. See below. |
| `dwc` | Dry/Wet Clean | locked to 1; long turnaround |
| `shoe` | Shoe Clean | locked to 1; long turnaround |
| `cap` | Cap Clean | locked to 1; long turnaround |
| `press` | Press | may exceed 1 |

## Wash-Dry-Fold weight & billing
WDF is weight-based. The **Actual Weight (KG)** is entered in the product configurator (a custom input we
added; **required** — Add is blocked without it) and stored on **`pos.order.line.laundry_actual_weight`** (a
real, loaded field) so it survives reloads/reprints. It's shown as-is, like a variant attribute
("Actual Weight (KG): 3.2"), in the cart and on the receipt; the line **qty** displays to 1 decimal.
- **Billed qty = `wdfBilledQty(actual, count)` = `max(wdfRoundedKg(actual), minKg)`**. `wdfRoundedKg` rounds
  to a **WHOLE kg** — a decimal part **above 0.40 rounds UP**, 0.40 and below rounds DOWN (6.40→6, 6.41→7).
  minKg = **6** (single WDF line) / **4** (2+ lines). Helpers in `utils/laundry_products.js`, used below.
- **Applied at configure (Add)** — `OrderSummary._laundryApplyWdfBilling` sweeps all configured WDF lines for
  the current count — **and re-checked at payment** — `PosStore.pay` shows a **"Click here"** dialog that re-bills
  every WDF line (bumps short lines UP, and a previously force-bumped line back DOWN when the count/min changes).
  "Click here" does NOT auto-proceed; the cashier reviews and presses Pay again.
- **Manual qty edits are blocked for WDF** (numpad/typing) via a guard flag in `pos_order_line_patch.js`; only the
  configurator and the min-weight bump set qty (wrapped in `allowWdfQty(...)`; `PosStore.addLineToCurrentOrder`
  wraps line creation in it too). Setting 0 / removing the line still works.
- **Grid-add path:** adding a WDF from the product grid runs Odoo's *core* auto-configurator, which drops our
  custom payload — so the configurator stashes the weight on confirm (`consumeWdfWeight`) and
  `PosStore.addLineToCurrentOrder` applies it once the line exists. (The cart-tap path uses our own
  `_laundryConfigureLine`.)
- ⚠ **Three places REBUILD a laundry line (remove + re-add), and each must carry the line's data
  across by hand** — `buildConfiguredLineVals` returns product + attributes + price_extra and
  nothing else, so `qty`, `laundry_actual_weight` and `customer_note` are copied explicitly:
  `_laundryConfigureLine` (cart tap) and **`_reapplyTatToLaundryLines`** (a schedule change in the
  New Order modal). The latter copied only `qty` until v1.4.33 — changing the schedule after a WDF
  was configured wiped its Actual Weight, which silently dropped the weight line AND the rounding
  note from the receipt (both are gated on it in `order_line_patch.xml`) and let the pay-time sweep
  re-bill the line at the bare 6KG minimum. Anything added to a laundry line from here on has to be
  added to BOTH rebuilds.

## Per-service progress (staff / processed date / status) — v1.5.6
An order may carry several services at once, each handled by a different person and finished at a
different time, so the three progress values live on **`laundry.order.service`** — one row per
service per order (`name`, `staff_id`, `processed_datetime`, `status`), not on the order.
- **The rows are DERIVED from `laundry_services`**, the comma-joined list of service labels the POS
  already writes at modal submit. `pos.order._sync_laundry_services()` runs from `create` and from
  `write` (only when `laundry_services` is in the vals) and adds/retires rows. **A row that someone
  already signed for is never retired** — only untouched rows are dropped when a service leaves the
  order, so work done stays on the record as history.
- **Status is computed, never typed** — `staff_id` set = In Process, `staff_id` + `processed_datetime`
  = Done. This is the rule the old *"Orders Status Update"* automation applied to the order;
  that automation was **deleted** in v1.5.0 (removing the record from `data/automations.xml` deletes
  it on upgrade). Don't re-add it — it would fight the WDF mirror. The Firebase webhook in that file
  is untouched and stays enabled.
- **"Pending" now means `laundry_all_done = False`** — a stored roll-up on `pos.order`, True only when
  **every** service is Done. It replaced `laundry_status in ('Not Started','In Process')` in **three**
  places that must stay in step: the Orders Pending action (`views/pos_order_pending_views.xml`), the
  `PENDINGS` `ir.filters` (`data/pos_order_filters.xml`) and `_compute_laundry_due_icon` (the urgency
  icon clears only when all services are done).
  - **With no service rows it falls back to the order's own status — and asks whether that status is
    still OPEN**, `laundry_status not in LAUNDRY_OPEN_STATUSES` (`'Not Started'`, `'In Process'`;
    defined in `models/pos_order.py` and mirrored in `laundry_pos/__init__.py` for the SQL paths).
    Some fallback is needed or every order predating `laundry_services` floods Orders Pending.
  - ⚠ **Ask "is it open?", NEVER "is it finished?".** v1.5.0–1.5.2 asked `laundry_status == 'Folded'`,
    which put **161 finished orders from 2025-10-12…16 back into Orders Pending** — their status was
    the legacy `'Done'`, which is neither `'Folded'` nor an open status. Phrased as "is it open?", an
    unknown or blank status can never hold an order in the list.
  - ⚠ `data/pos_order_filters.xml` is `noupdate="1"`, so its domain does **not** reload on upgrade —
    the 1.5.0 migration rewrites that filter's domain in SQL. Any future change to the pending rule
    needs the same treatment.
- **NO new column, and one order stays ONE row.** The list keeps the three columns it always had —
  **Status / Staff / Processed Date** — and each *cell* now stacks **one line per service**
  (`static/src/backend/service_lines_field.*`: `laundry_service_status` / `_staff` / `_processed`,
  three subclasses of one component differing only in `static part`).
  - **The three cells stack in the same order** (and the same order as the Services column), with a
    fixed `min-height`/`line-height` per line, so a row reads **across** as well as down. An unworked
    value is an em-dash, never blank — a blank would slide the columns out of step.
  - **Each line is a tap target** that opens the PIN wizard on THAT service.
  - ⚠ v1.5.0 shipped this as a 4th "Services Progress" column instead; the owner's requirement is
    *the existing* columns, one row per order. Don't re-add a combined column.
- **All three widgets read ONE field, `laundry_service_block`** — a JSON string carried in the list
  arch as `column_invisible="1"` (a hidden carrier, not a column; its label is
  "Service Progress (internal)" so a stray Studio placement is self-explaining).
  - **JSON, not the One2many.** A list cell widget only receives the fields declared in the arch, and
    an x2many's sub-fields can't be declared inside a cell. Same trick as the `laundry_services_list`
    column; JSON rather than a delimiter because staff and service names are free text that would
    collide with any readable separator. Non-stored, or it would bump `write_date` on every order
    whenever a service moved.
  - The datetime is sent as stored **naive UTC** and converted in the widget (`deserializeDateTime`);
    formatting it server-side would bake the server's timezone into the cell.
  - **No service rows → the cell falls back to the order's own value** (the field the widget is
    attached to), so orders predating this still show their single staff/date/status, and tapping
    opens the wizard's order-level branch.
- **The three order-level fields keep their labels (Staff / Processed Date / Status) but hold
  WASH-DRY-FOLD values, read-only.** They always described WDF (the staff PIN dialog is titled
  "Wash-Dry-Fold Staff"); they are now a **one-way mirror** of the order's Wash-Dry-Fold row
  (`laundry_order_service._mirror_wdf_to_order`). The columns named after them show *every* service.
  - **One-way on purpose** — two-way would make two places able to disagree about one fact. Record
    progress by tapping a service line; the mirror follows.
  - **Kept stored, NOT computed** — a computed field would recompute over the whole order history on
    upgrade and wipe the legacy values. `laundry_account_reports` also reads `laundry_staff_id` as the
    cashier.
  - `laundry_status`'s stored value stays **`'Folded'`**, just relabelled **"Done"** (an order now
    holds services that are never folded). `laundry.order.service.status` uses `'Done'` outright —
    new table, no history to migrate. The mirror maps between them.
- ⚠ **A readonly `<field>` on a Selection crashes the whole view on a value that is no longer one of
  the options** — core reads the label as `options.find(...)[1]`, so an unknown value is
  `Cannot read properties of undefined (reading '1')` and the form/list dies (v1.5.0 bug, hit by
  clicking through to the order form). Our selections are read over years of Studio-era history, so
  the order form and the per-service list use **`laundry_selection_text`**
  (`static/src/backend/selection_text_field.js`), which falls back to showing the stored value. Use
  it for any readonly selection we add; the `_status` cell widget does the same lookup inline.
- **`laundry.staff.pin.wizard` now targets a SERVICE** (`service_id`), with the old `order_id` branch
  kept for `action_laundry_set_staff` on orders with no rows. ⚠ `service_id` must **not** be
  `readonly` — the web client drops readonly fields from the save payload, so a context default would
  arrive back empty; it is carried `invisible="1"` and displayed through the related `service_name`.
- **The order FORM records progress too, service by service** (v1.5.5). The inline Services list on
  `pos.order`'s form carries a **`Set Staff / Date` button per row** →
  `laundry.order.service.action_laundry_set_staff()`, which opens the same PIN wizard the list cells
  open, pre-filled from that row. The row's *values* stay read-only: typed straight in, they would
  skip the PIN, and the PIN is the signature on who did the work.
  - An order with **no** service rows shows a single **`Set Staff / Processed Date`** button instead
    (`invisible="laundry_service_ids"`), wired to the order-level `pos.order.action_laundry_set_staff`
    — the legacy branch, which until now had no button anywhere in the UI.
  - **The table sits directly under Due Date, above `All Services Done`** — the services are the
    progress; the roll-up only summarises them, so it is read after.
  - **The three order-level fields are HIDDEN on the form when the order has service rows**
    (`invisible="laundry_service_ids"`, v1.5.6). On such an order they repeat the table's
    Wash-Dry-Fold line word for word, and one fact printed twice looks like it could disagree with
    itself. They are untouched everywhere else — still mirrored, still the Orders-list columns, still
    read by `laundry_account_reports`. The table itself is hidden when there are no rows
    (`invisible="not laundry_service_ids"`), where it would be a header over nothing.
- ⚠ **`laundry_status` may hold a LABEL instead of a stored value, from Studio-era data.**
  `'Done'` is the *label* of `'Folded'`, and 161 orders (2025-10-12…16) stored the label — the 1.2.3
  copy of `x_studio_status` took it verbatim. It broke two things that both ask "is this a value I
  know?": Orders Pending (above) and the readonly Selection widget (`options.find(...)[1]` →
  `Cannot read properties of undefined (reading '1')`, which took the order form down). Fixed by
  **rewriting the data**: `_laundry_normalize_status(cr)` + `LAUNDRY_STATUS_FIXUPS` in
  `laundry_pos/__init__.py`, run from the `19.0.1.5.3` migration **and** from `_laundry_post_init`
  (a staging refresh copies `x_studio_status` verbatim and would reintroduce it). Any further legacy
  spelling goes in that dict. `_laundry_recompute_all_done(cr)` then redoes the roll-up in SQL by the
  same rule as the compute — it is shared with the backfill, so there is one copy of that rule in SQL.
- **Backfill** — `_laundry_backfill_services(cr)` in `laundry_pos/__init__.py`, called from BOTH the
  `19.0.1.5.0` migration (upgrade) and `_laundry_post_init` (install onto a database that already has
  orders, e.g. a staging refresh). It copies the order's single staff/date/status onto **every**
  service of the order — the owner's call: filling only the first service would make every finished
  multi-service order in the history look half-done and reopen it as pending.
- `staff_pin_field.*` is now **unreferenced** (the cells are read-only tap targets and the wizard
  uses a plain many2one + server-side PIN check). Left registered as a harmless fallback; delete it
  if those columns are never made editable again. `folding_pin_field.js` gained a PIN-less
  **`laundry_folding_roller`** variant for the wizard, where the PIN is taken once at Confirm.

## Employee PINs are never readable from this module — v1.5.2
The PIN is the signature on who did the work, so being able to READ one is the same as being able to
sign as that person. Nothing in `laundry_pos` / `laundry_locker` may display, return or route to a PIN.
- **Every PIN input is masked** — `password="True"` on the wizard field, `type="password"` in
  `laundry_pin_dialog`, `manager_pin_popup`, `refund_gate_popup` (both PIN inputs) and
  `rider_signoff_popup`.
- **PINs are compared SERVER-side and never travel to the browser** — `check_laundry_staff`,
  `check_laundry_rider`, `check_laundry_manager`, `check_laundry_rebook` and `get_laundry_staff` /
  `get_laundry_riders` return only `{"id", "name"}`. Don't ever add `pin` to one of those payloads.
- ⚠ **A Many2one to `hr.employee` is a PIN leak unless it is pinned to our own list view.** Past a
  handful of employees the dropdown offers **"Search more…"**, and that dialog opens the model's
  DEFAULT list view — whatever columns anyone (Studio, in this database) has since put on it, PIN
  included. So the wizard's `staff_id` carries
  `context="{'list_view_ref': 'laundry_pos.view_employee_list_laundry_picker'}"` →
  `views/hr_employee_views.xml`, a name / department / job-title list at **`priority` 99** so it can
  never become the model default and nothing can be added to it from Studio. Any new employee picker
  needs the same context.
- **`no_open` on every employee Many2one, readonly ones included** — a readonly M2O still renders as a
  link into the employee form, and the PIN field lives there.
- Core's `hr.employee.pin` is restricted to `hr.group_hr_user`, so a POS-only user can't read it
  anyway — this is about the owner/admin accounts, which can.

## Secondary Type (reporting classification)
`pos.order.laundry_secondary_type` (computed, **stored**) classifies each order **Order / Payment / Adjustment /
Refund** — a column on the backend POS Orders list (`views/pos_order_views.xml`).
- **Refund** wins: `is_refund` OR refunded. Depends on **`lines.refund_orderline_ids`** (NOT the non-stored
  `refund_orders_count`) so a refunded order actually recomputes to Refund.
- **Payment**: settles an order/invoice/deposit, or legacy `x_studio_category == 'Payment'`.
- **Adjustment**: legacy `x_studio_category == 'Adjustment'`.
- **Order**: has a service type (the 5 codes, or a legacy `x_studio_category` service label).
- **else blank** (truly-uncategorized legacy orders stay blank). Legacy data is read from the Studio field
  `x_studio_category`, guarded with `in self._fields` and intentionally **not** in `@api.depends`.
- The old list-view `laundry_manual_category` dropdown was **removed** (superseded by this).

## Refund behavior
- **Refund = whole order.** Clicking Refund (TicketScreen) refunds **every line at full remaining qty** — no
  per-line selection or qty entry. `_setToRefundDetail` snaps to full qty (⚠ full override — re-check on upgrade);
  `onDoRefund` auto-selects all lines. Note reads "Only full refund is allowed. Click Refund to proceed."
- **Refund control gate (v1.4.0, 3 paths @ v1.4.4):** clicking Refund opens `RefundGatePopup`
  (`static/src/refund_gate/`), gated in `ticket_screen_patch.onDoRefund` (blocks the refund unless approved). A
  **typed reason is required on ALL three paths**; pick one tab:
  1. **Rebooked order (same customer)** (`mode:'rebook'`) — reason + rebooked order #, validated by
     `check_laundry_rebook(orig, tn, same_customer=True)` (same `tracking_number` + same customer + later
     `date_order`; blocks on 0/ambiguous matches, since `tracking_number` is **NOT unique**).
  2. **Rebooked order (different customer)** (`mode:'rebook_other'`) — reason + rebooked order # (validated
     with `same_customer=False`: later `date_order`, ANY customer) **+ a manager PIN** (`check_laundry_manager`).
  3. **No rebooking** (`mode:'override'`) — reason + a **manager** PIN only (`hr.employee.is_laundry_manager`).
  Recorded on the refund order: `laundry_refund_rebook_ref` (paths 1–2) / `laundry_refund_manager` (paths 2–3) /
  `laundry_refund_reason` (all) — optional columns on the POS Orders list.
- **Refund payment lock (v1.4.2):** a refund is tendered EXACTLY like the original — same payment method(s) +
  amount(s), negated (partial refund is off, so it mirrors 1:1). `ticket_screen_patch.onDoRefund` stashes the
  original's tenders (`pos.order.get_laundry_refund_payments`) as `_laundryLockedPayments` on the refund order;
  `overrides/payment_screen_patch.js` (on PaymentScreen mount) clears any lines then re-adds the mirrored ones,
  and blocks manual add/delete/amount edits (scoped to locked refund orders only — normal payments untouched).
  ⚠ **Odoo 19 payment API** (verified @19.0 core `payment_screen.js` / `pos_payment.js` — re-verify on upgrade):
  the mirror drives ORDER-level `order.addPaymentline(method)→{status,data}` / `order.removePaymentline(line)` /
  `order.getSelectedPaymentline()` / `line.setAmount(v)` (camelCase — NOT the old `set_amount`); the lock
  overrides the SCREEN-level `addNewPaymentLine` (async) / `deletePaymentLine(uuid)` / `updateSelectedPaymentline`.
- **A refund order locks the hub:** navbar getter `laundryIsRefund` (`is_refund` / has refund lines) disables
  BOTH New Order and Settle Order.

## A number has to BE a number - v1.5.14 (variety rule v1.5.15)
Before anything asks whether a number is a duplicate, it is asked whether it is a phone number at
all: **digits only, and at least 11 of them** (`PHONE_MIN_DIGITS`). One function decides -
`phone_problem()` in `laundry_pos/models/res_partner.py`, which returns a short code
(`'letters'` / `'short'` / `'placeholder'`) or `None`, in that order.
- **11 because that is the length the shop deals in.** A PH mobile is 11 digits (`09171234567`),
  or 12 written with the country code (`+639171234567`), so 11 is the floor that accepts both
  spellings of one number.
  - ⚠ **A Manila landline is 10 digits** (`02 8123 4567`) and is therefore REFUSED. That is the
    trade: the shop reaches customers on mobiles, and the alternative floor (10) would accept a
    mobile with a digit missing. A corporate contact on a landline has to carry it somewhere
    other than the phone field.
- **Letters are refused, not just "unlikely to pass the digit count".** `PHONE_ALLOWED_RE` permits
  digits and the characters people separate them with (`+ ( ) . / -` and spaces) and nothing else,
  so `09171234567 (Globe)` is refused even though it holds 11 digits. The field is read by
  somebody about to dial it.
- **Eleven digits is not enough on its own.** `09111111111` clears the length floor and is still
  somebody leaning on the keypad, so `is_placeholder_phone` (above) also refuses a number built
  from fewer than **4 different digits** - the third of its three shapes, added in v1.5.15. The
  two tests answer different questions and both are needed: the floor catches a number that is
  *incomplete*, the variety test one that is *invented*.
- **A BLANK is still fine.** It is the honest answer when the shop has no number, and the one both
  phone rules deliberately leave open - see the service-type rule below. Every refusal message
  says so, because "that is wrong" is not an instruction and "leave it blank" is.
- **ONE sentence per problem, built server-side** - `res.partner.laundry_phone_problem_message()`.
  It is used by the refusal itself (`_laundry_check_phone`, renamed from
  `_laundry_check_phone_duplicate`), by `laundry_phone_twin_info` (which now answers
  `{'refused': True, 'message': ...}` where it used to answer `{'placeholder': True}`), and by the
  locker's `pos_check_phone`. Two wordings of one rule read as two rules, and invite a guess about
  which is really in force.
  - **TWO SHORT LINES: what is wrong, then what to do** (v1.5.19) - `<number> is too short - a
    mobile number has 11 digits (09171234567).` / `Enter a valid number.` It was a paragraph until
    then, carrying the reasoning behind the rule and the list of service types that require a
    number; the owner's call is that nobody reads a paragraph at a counter with a customer waiting.
    The reasoning lives here instead, read once by whoever maintains the rule. The dialog that
    carries it is titled **Invalid number**.
  - **It does NOT say "or leave it blank"** (v1.5.20, dropped from 1.5.19's wording). Where a
    number is optional is something the cashier learns from the New Order modal, which asks for one
    on three service types and not on the other two - a refusal is not the place to teach a rule it
    isn't enforcing. ⚠ The risk this accepts is the one that filled the book with `00000000000`: a
    cashier who thinks a number is compulsory invents one. What stands against it now is the modal
    not asking, plus `is_placeholder_phone` refusing the invention.
  - The two lines are joined with a newline and survive because core's `AlertDialog` body is
    `class="text-prewrap"` (`web/.../confirmation_dialog.xml`); a `ValidationError` keeps them too.
- **The locker catches it at the Check button, and on the row itself.** `pos_check_phone` returns
  `problem` and NO match, and `_pos_row` carries `phone_problem` so choosing a row whose feed
  number is unusable opens the correction fields immediately. Otherwise the cashier would call an
  unusable number, answer that it rang, press Confirm, and only then be refused by
  `res.partner.create` - having lost the thing Confirm was going to do. `customer_match` is
  cleared to `null` in both paths, which is what keeps Confirm disabled.
- ⚠ **Two waivers, not one, on `write`** - a save is waved through when the **last 10 digits**
  match the stored number, **or** when the value is re-sent **character for character**. The second
  exists because of this rule: a number it refuses has no last-10 key, so a contact whose phone
  somebody once typed as `N/A` would be locked out of the POS customer form for good - that form
  re-sends `phone` whatever was edited, so every attempt to fix the NAME would be refused over the
  number. The rule is about a number being *entered*; re-sending an untouched one is not entering
  it. `partner_form_controller.js` carries the same pair.
- **Not applied to a number ALREADY in the book.** `PHONE_OPTIONAL_SERVICE_TYPES`' `phoneOk` gate
  still asks only whether the selected partner has a phone, so a Pickup & Delivery order can still
  be taken for a legacy contact whose stored number is 10 digits. Tightening that would block the
  counter on data nobody can fix mid-order; this rule stops new ones arriving.

## One customer per phone number - v1.5.9
A contact cannot be CREATED, and its number cannot be SET, when another contact already holds the
same **last 10 digits** - `phone_last10()` in `laundry_pos/models/res_partner.py`, the same key
`laundry_locker` matches its transactions on (that module now imports it from here, so the two
spellings of the rule cannot drift apart).
- **Enforced in `res.partner.create` AND `write`**, server-side, so one rule covers the POS
  customer picker, the backend form, imports and the locker's "create the customer from this
  transaction" alike. Create alone would be a formality - saving the customer with no number and
  typing it in a second later would walk straight past it. `write` only fires when the number
  itself is being set, and never against the record's own number.
- **Matched on DIGITS, in SQL.** `0917 123 4567` and `+639171234567` are one number and no ORM
  domain can say so, so the query strips both sides with `regexp_replace`. No index: creating a
  customer is rare enough that the scan costs less than another stored column would.
- **Archived partners count**, and the message says when the twin is archived ("restore it to use
  it"). An archived duplicate is invisible to the cashier's search, which is exactly how a second
  record for somebody already in the book gets made.
- **Child contacts are exempt on both sides** (`parent_id IS NULL`) - a delivery address under a
  company legitimately carries its parent's number, and blocking that would stop addresses being
  added at all.
- The twin's name is read with **sudo** for the message only: "it exists but I cannot tell you
  which one" is not something a cashier can act on.
- ⚠ **Two people who share one handset now need two numbers** (spouses, a household). That is the
  trade this rule makes - the alternative is a book that silently splits one person's orders, dues
  and points between two contacts.
- **A FILLER number is refused outright** - `is_placeholder_phone()`, v1.5.11, checked
  **before** the duplicate lookup (and, since v1.5.14, after the shape rule above - both are
  decided by the one `phone_problem()`). Seven production contacts carry `00000000000`, from when the
  register asked every walk-in for a number whether the shop needed one or not.
  - ⚠ **v1.5.10 got this backwards and EXEMPTED fillers from the duplicate check.** That let
    `00000000000` be saved freely - which satisfied the required-phone gate below on a Pickup &
    Delivery or Locker order with digits that ring nowhere, i.e. exactly the thing both rules
    exist to stop. A filler is **worse than a blank**: a blank is honest, and a filler *matches*.
  - Refused before the duplicate check because the duplicate message would otherwise answer a
    filler with a stranger's name ("already used by STEVEN") - true, useless, and nothing a
    cashier can act on. The message instead says to leave it blank and names where a number is
    actually required.
  - **Deliberately narrow - three shapes:** one digit repeated; **fewer than
    `PHONE_MIN_UNIQUE_DIGITS` (4) different digits in it** (v1.5.15 - `09111111111`,
    `09090909090`, `09999900000`; min 6 digits, so three-out-of-four stays ordinary); or a
    straight run up or down (`1234567890`, `0987654321`, min 6 digits, counted **mod 10** so the
    9-to-0 wrap still reads as one step). Judged on the whole string **and** on its last 10
    digits, so a filler can't hide behind a country code (`+63 000 000 0000`).
    - **4, not 5.** A PH mobile opens `09`, so the other nine digits must bring at least two
      more between them - every real number does. 5 would refuse `0909 999 9999`, the kind of
      number somebody pays to own, and a refused real number is a customer turned away.
    - It will NOT catch an invented `09171111112` (five different digits) and is not meant to -
      a rule that guesses starts refusing real numbers. The real defence is that the number is
      no longer asked for where the shop doesn't need it.
  - ⚠ **A save that doesn't CHANGE the number is waved through** - judged on the **last 10
    digits**, the one key this module compares numbers on anywhere. The POS customer form
    re-sends `phone` whatever was edited, so without this the seven existing contacts could
    never be edited again - not even to give them a real number. It compared EVERY digit until
    v1.5.13, which read `0917 123 4567` and `+639171234567` as different numbers - the opposite
    of what the duplicate rule itself says. (Harmless as it happened, since the lookup that then
    ran excludes the record's own id, but two tests on one question must not disagree.) Both
    sides must HAVE a key: a number too short for one gives `''` on either side, and treating
    `''` as a match would wave a change from one short number to another straight past the
    filler check.
- It does **not** clean up the duplicates already in the book; it only stops new ones. The seven
  `00000000000` contacts keep that value until someone blanks it.

## The twin is OFFERED, not just refused - v1.5.12
The one-customer-per-number rule above still refuses a duplicate server-side, and has to - it is
what covers imports, the locker and anything else that writes a contact. But a refusal is the
wrong thing to show a cashier: the number being in the book means there IS a customer to serve,
so both places a number gets typed now **ASK** first and offer that customer.
- **One lookup answers both screens** - `res.partner.laundry_phone_twin_info(phone, exclude_id)`
  (`@api.model`): `False` when the number is free, `{'placeholder': True}` for a filler, else
  `{id, name, lines, archived}`. `lines` is **`_laundry_contact_block()`** - name, phone, address,
  the same three lines in the same order as `laundry_customer_block` on `pos.order`. The refusal
  message prints them too: "already used by MARY" is not something anyone can act on, because the
  book holds several people called MARY and the address is what tells them apart.
- **One dialog asks it** - `static/src/phone_twin/phone_twin_dialog.{js,xml}` plus
  `laundryPhoneTwinChoice({orm, dialog, phone, excludeId, confirmHint, cancelHint})`, which
  returns `{status: 'free'|'placeholder'|'confirm'|'cancel', twin}`. Closing the dialog counts as
  Cancel, the gentler of the two.
- **ONE form controller serves the register AND the back office**, because they are the same form:
  `PosStore.editPartner` opens `point_of_sale.res_partner_action_edit_pos`, whose `view_id` is
  **`base.view_partner_form`** with `target="new"` - the very view `views/res_partner_views.xml`
  hangs `js_class="laundry_partner_form"` on. Hence
  `static/src/phone_twin/partner_form_controller.js`, and hence the folder:
  ⚠ **`phone_twin/` must stay loaded by BOTH bundles** (the POS glob picks it up; the manifest adds
  it to `web.assets_backend` by hand). Moved under `backend/`, the POS bundle's
  `('remove', 'backend/**')` would strip it and the register would open a view whose `js_class`
  resolves to nothing.
- **Hooked on `onWillSaveRecord`** (core: "if it returns false, it will prevent the save"), not on
  the phone field - the question is only worth asking about a number somebody has finished typing,
  and a field-level check would put it to them between a 0 and a 9.
- ⚠ **Confirm's work is DEFERRED out of the hook** (`setTimeout`, v1.5.17). The hook runs inside
  `record.save()`, which core wraps in the model's mutex (`save()` = `mutex.exec(() =>
  this._save())`, and `_save` is what calls the hook - `web/.../relational_model/record.js`).
  `discard()` queues on that same mutex, so awaiting it from the hook waits for a lock the call
  itself is holding: the hook never returns, the save hangs with the form still dirty, and
  **Confirm does nothing at all** (the v1.5.12-1.5.16 bug). The hook now returns `false` and the
  navigation runs after `save()` has unwound. Anything else added here that touches the record
  has to be deferred the same way.
- **Confirm means different things in the two places, so each passes its own `confirmHint`:**
  at the register "use that customer" = put them on the order; in the back office there is no
  order, so it = open their record and discard what was typed (no second prompt - they have just
  been shown who holds the number and answered that it is them).
- ⚠ **The register's answer travels through `PosStore.editPartner`**, which is overridden to return
  the customer named by `pos._laundryPhoneTwinPick`. Confirm stops the save, which leaves core
  reading back the form's own record: **nothing** on a new contact (the choice would be dropped) or,
  on an existing one being re-numbered, **the contact that was being edited** - which the customer
  list would then put on the order in place of the twin. The flag puts the choice back on core's
  path, so the list selects it exactly as if it had been tapped.
- **A save that does not CHANGE the number is waved through**, like the server rule - on the **last
  10 digits** (`laundryPhoneKey`, the browser's spelling of `phone_last10`), and judged by
  re-reading the stored `phone`, not the form's dirty state, because that is the value the rule is
  really about. Without it the seven `00000000000` contacts could never be edited again.
- **An archived twin is OFFERED too, under its own button: `Restore and use`** (v1.5.18). It used
  to get Cancel only, on the reasoning that it was taken out of the book deliberately and restoring
  it belongs to whoever can see why. In the shop that is a dead end - the cashier has the customer
  in front of them and is being sent to find backend access - and the way out of a dead end is a
  SECOND contact for the same person, the exact thing this rule exists to prevent. The owner's call.
  - The button is **named for what it does**, and the hint is its own sentence (`restoreHint`,
    beside `confirmHint`), so a contact never goes back in the book behind a tap labelled Confirm.
  - **Restored BEFORE it is used** - `res.partner.laundry_restore_phone_twin(id)`, called from the
    controller's deferred block. An archived contact is invisible to the customer list, to
    `get_new_partner` and to an ordinary read, so using it first would quietly find nothing.
  - **Not sudo**, unlike the twin's name: restoring is the cashier's own action on their own
    rights, and the record's history should say so. "I cannot tell you who holds it" is useless to
    a cashier, which is why the READ is elevated; that reasoning does not stretch to writing.
  - Still **said rather than hidden** ("That contact is archived."): an archived twin is invisible
    to the cashier's search, which is how a second record for somebody already in the book gets
    made in the first place.
- **A filler gets a plain alert, never a Confirm.** There is no customer behind `00000000000` to put
  on an order, only a number to fix, and answering it with the stranger who holds those zeros would
  be true and useless.
- **The locker picker prints a contact as FOUR LABELLED FACTS - Name / Phone / Address / Tags -
  and prints BOTH contacts that way** (v1.1.17, labelled v1.1.38, `laundry_locker`): the customer
  the number MATCHED, and the contact Confirm is about to CREATE. ONE sub-template,
  `laundry_locker.ContactFacts`, called twice; labels down one column and values down the other
  (`.laundry-contact-facts`). The cashier reads the same shape whether the customer is new or
  known, so there is one layout to learn and never a question about which fact is which - and the
  four are the four a Locker order asks of a contact (`CONTACT_REQUIREMENTS` in `laundry_pos`), so
  the block IS that list, answered. The matched customer printed as three unlabelled lines (plus a
  tag line, v1.1.28) until 1.1.38, and the new contact's two address lines alone until v1.1.37.
  - **The matched customer's values come from the server** -
    `res.partner._laundry_contact_parts()` (`laundry_pos`), carried by `_pos_row()` and
    `pos_check_phone()` as **`partner_parts`**: `{name, phone, address: [street, street2], tags}`.
    The register, the contact form and the Orders list must not describe one customer three ways.
  - ⚠ **`_laundry_contact_block()`'s lines cannot be labelled by position** - it DROPS a line the
    contact does not have, so a contact with no phone returns the address second. That is why the
    labelled parts are a second method rather than a re-read of the block, and why
    `with_tags=True` is gone (v1.1.38) - the picker was its only caller. The block itself stays as
    it was for the duplicate refusal and the phone-twin dialog, which only have to say WHICH
    customer holds a number.
  - **The tag is in the block because Locker is the one service type that REQUIRES one**
    (`CONTACT_REQUIREMENTS`), so whether the matched customer already carries one decides whether
    the order can be taken - and this screen is where a cashier can still act on it. Without it
    the only news of a gap is the New Order modal refusing to continue, a screen later.
  - **A fact the contact does not carry PRINTS what is missing** - "No tag", "No address on this
    contact" - the same reasoning as the em-dash in the table cells: a line that is simply absent
    cannot be told apart from one nobody printed. Red, because it is something the order will be
    refused over later; the ONE exception is `muted`, for a gap the cashier is about to fill on
    this very screen (the new contact's "Not picked yet" tags).
  - **The two fillings are built in the component** (`returningFacts` / `newContactFacts`), not in
    the template, because what each says about a MISSING fact is the only thing they differ in.
  - ⚠ The tag keys asked for below are for a contact the picker CREATES. The matched customer's
    Tags row is about one the book ALREADY holds, whose own tags are the book's answer and are not
    re-picked here.
- **A contact the picker CREATES gets the locker as its address, and its tag is picked there**
  (v1.1.20). `_apply_locker_address` writes the locker site on **Street Address 1** and the word
  **LOCKER** on **Street Address 2**, onto an empty address block only - a customer the shop
  already knows by an address is not re-housed by a drop-off.
  - **The whole contact is SUMMARISED before it is written** ("Confirm will create this new
    contact:") - the same four labelled facts as the matched customer above (`ContactFacts`,
    `newContactFacts`). It showed the two address lines ALONE until v1.1.37; the cashier is about
    to create a customer out of a bag and a phone call, and this is the last screen before it
    happens, so the other two facts were left to be checked on the contact form afterwards -
    which is where a mis-keyed name or a missing tag then has to be chased.
    - **Tags fill in from the box BELOW as they are picked** (`selectedTagNames`, joined the way
      `pos_tag_names` joins them). The row prints "Not picked yet" rather than vanishing - same
      reasoning as the em-dash in the table cells - and in muted grey, not red: red is for a
      Confirm that has been refused, and nothing has been refused yet.
    - A drop-off with **no `location_name` says so in red** in the Address row - the contact
      would get no address at all, and every service type needs one. A name not keyed in says so
      the same way.
  - **The TAG is asked for in the picker**, below the address lines, and is used ONLY on a contact
    `pos_claim` creates (`tag_ids`); a returning customer's own tags are the book's answer, not
    this screen's. Locker is the one service type that requires a tag (`CONTACT_REQUIREMENTS`) and
    a drop-off cannot supply one, so the picker is the only place that can ask - after Confirm it
    has to be chased on the contact form. Confirm refuses without one.
  - **It is shaped like the CONTACT FORM's tags field** (v1.1.21, the owner's call): chips inside
    the box, a caret, and a list that narrows as it is typed into. It shipped as a row of buttons
    in 1.1.20 - the cashier should be picking a tag with the control they already use on the
    contact itself. Written out in `locker_picker_popup.{js,xml,scss}` rather than borrowed:
    the web client's `Many2ManyTagsField` needs a record and a field, and a POS dialog has
    neither. The box and each list row keep the module's **44px** tap-target floor.
  - **The empty box is marked BLUE** (v1.1.25, `.laundry-tag-needed`), the same two colours the
    contact form uses for a box an order is asking for
    (`laundry_pos/static/src/contact_form/laundry_required_fields.scss` - keep them in step).
    Blue means "still to do", not "wrong". Without it the one required field on this screen
    looked like the optional ones.
  - **A Confirm refused for want of a tag turns the box RED** (v1.1.26,
    `.laundry-tag-invalid`, driven by `state.tagRefused`) - core's own behaviour on a refused
    save, and the reason the contact form leaves red alone. The refusal sentence prints under the
    whole screen, so on its own it leaves the cashier working out which box it is about.
    ⚠ `tagRefused` is set by the refusal and by **nothing else**: it means "has just been
    refused", not "is empty", so emptying the box again goes back to blue rather than red.
    Picking a tag clears the flag and the sentence - but only *that* sentence, since another
    refusal on screen is about something the tap did not answer. Both marks go as soon as a tag
    is in the box.
  - **The list is CUT INTO BLOCKS - Wash, Dry, Other** (v1.1.32, the owner's call), by
    `TAG_GROUPS` in `locker_picker_popup.js`, matched on the start of the tag's NAME on a word
    boundary (`WASH COMBINED`, `DRY HIGH`). The shop's tags are standing instructions and the
    cashier is answering two questions in turn; one flat alphabetical list makes them read every
    name to work out which question it belongs to. Nothing is configured per tag, and a tag named
    for neither block falls to Other - so a tag added in Contacts is grouped without a code change.
    - **A heading is drawn only where there is more than one block to tell apart.** Typing `dry`
      leaves one block, and "Dry" over the whole list is a heading for nothing.
    - `tagChoices` is sorted into the same order the blocks are drawn in, because **Enter picks
      its first item** - it has to be the one at the top of the list the cashier is looking at.
    - The heading is deliberately **shorter than the 44px rows** under it: a target-sized heading
      invites a tap that does nothing.
  - **SIX named tags stand OUTSIDE the box, as a key apiece** (v1.1.33, cut to the named six in
    v1.1.35 - the owner's call) - `.laundry-tag-pills`, fed by **`tagKeys`** from the
    **`TAG_KEYS`** list in `locker_picker_popup.js`: WASH WHITE SEPARATE / WASH COMBINED / WASH
    PER BAG / DRY MEDIUM / DRY HIGH / DRY LOW, drawn in that order. The box's own list can pick
    the same tags, but only once the cashier has thought to open it; the keys are on the screen
    with a bag in hand and a customer waiting. Picking one moves it into the box, so a key
    leaving the row IS the tag arriving as a chip.
    - ⚠ **Named one by one, and matched on the WHOLE name** - `tagKeyName` forgives only
      spacing and case. Two earlier tries matched a PATTERN and both drew a wall of keys:
      1.1.33 took every unpicked tag, and 1.1.34 took every tag *starting* with wash or dry -
      which is ~60 of them, because the book holds years of near-duplicates and typos (WASH
      COMBIM, WASH PER PAG, DRY MEDIM, DRY MEDUIM). A pattern cannot tell the shop's six from
      the sixty; only a list can. **Edit `TAG_KEYS` when that list changes.**
    - **A name the book does not carry draws NO key** - never the nearest spelling. Picking a
      tag for the cashier writes it onto their customer. The same name twice in the book
      (WASH PER BAG is in there three times) takes the first.
    - **A black line separates the wash keys from the dry ones** (v1.1.36, the owner's call) -
      `.laundry-tag-divider`, drawn where `TAG_KEYS`' `block` changes. The row is two
      questions, not one run of six names. ⚠ it is read off the key BEFORE it, not off the
      list, so a row whose wash keys are all picked opens on a dry key and NOT on a line.
      `align-self: stretch` takes its height from the keys beside it, so the two cannot fall
      out of step.
    - `TAG_GROUPS` is unrelated to this and groups the DROP-DOWN only.
    - **NOT narrowed by what is typed in the box** either, unlike `tagChoices`: the keys are a
      fixed row whose shape the cashier learns, and a row that rearranges itself as somebody
      types could not be learned.
    - They **wrap rather than scroll**: a tag that has to be scrolled to is a tag the cashier
      does not know is there.
    - **Plain grey, every one of them.** A picked tag shows as a chip inside the box, so colour
      out here would be a second answer to a question the box has already answered.
    - The box, its chips and its narrowing list all stay - this is a quicker way in, not a
      replacement. v1.1.20 shipped the tags AS buttons and v1.1.21 replaced them with the
      contact form's control; this is both.
  - The hint under the box is **"Pick at least one."** (v1.1.32). It read "Pick at least one - a
    Locker order needs one" until then; the cashier is on the Locker screen and does not need to
    be told which service type they are in.
  - The list comes from **`laundry.locker.transaction.pos_customer_tags()`**, because
    `res.partner.category` is **not loaded into the POS** (`pos_tag_names` exists for that reason).
    A tag list that fails to load leaves the keys hidden and Confirm **open** - a bag must not go
    unbillable over something the cashier cannot fix from the picker.
- **The call step says what the call is FOR** (v1.1.32): *Step 1 - Call 0917…: confirm the
  transaction and instructions.* It read only "Call 0917…" until then, which made it a ring test.
  The cashier has the bag and the customer does not, so this is the one moment the drop-off and
  what to do with it can be agreed out loud - and the number proves itself by being answered by
  the person who left it. Step 2's two answers are unchanged: it rang / it did NOT ring.
- **A four-step strip at the top left says where in the job the cashier is** (v1.1.29, four
  steps and Back v1.1.30), drawn as the pointed keys Odoo uses for a record's stages:
  **Pick a drop-off -> Check the number -> Correct the number -> Confirm the customer**. The
  picker is one screen that does four things in a fixed order, and until now the only sign of
  which one was in hand was which half of the dialog was on screen.
  - **The lit key is `currentStep`, read off the state the SCREEN branches on** - no row =
    Pick, `editing` = Correct, no `match` or one still to be called = Check, else Confirm. So
    the strip cannot say one thing while the screen shows another, and there is no second
    copy of the rule to drift.
  - **Not every order walks all four, and the skipped keys stay on the strip.** A returning
    customer goes from the queue straight to Confirm; a number that checks out skips the
    correction. The strip is the ROUTE, and a route with pieces missing could not be learned -
    the cashier would see a different strip on nearly every bag.
  - **Only the CURRENT key is coloured** - the steps behind are the same grey as the ones ahead,
    as in Odoo's own statusbar and in the New Order modal keys: colour means where you are, and
    nothing else.
  - ⚠ **The outline on the current key cannot be a `border`** - `clip-path` cuts a box's border
    off with the corners it removes. The key is filled with the outline colour and `::before`
    lays an inset shape over it for the white fill, taking `clip-path: inherit` so the cut is
    re-resolved against its own smaller box and the outline stays an even width round the point.
    The label needs `position: relative` to sit over that fill.
- **Back goes back ONE step, along the route actually walked** (v1.1.30). It used to clear
  `selectedId` and land on the queue from wherever it was pressed, so a number keyed in wrong
  could only be fixed by finding the row again and starting the drop-off over - the thing a
  cashier presses Back to avoid.
  - **`state.trail` is a stack of the steps BEHIND the current one**, pushed on each forward
    move: `selectRow` starts it at `["pick"]`, the two call answers push `"check"`, and a
    lookup that comes back pushes `"correct"` (the Check button exists only in the correction,
    so a returned lookup IS the correction being left). A trail, not a fixed order, because
    the order is not fixed - with steps skipped, "the previous step" is only answerable by
    what was actually done.
  - **`_applyStep` touches only the flags the step is read off** - never the typed name and
    number, because the reason to go back to the correction is to fix what is in those boxes.
  - ⚠ **A step can stop holding while it is behind you**, so what `back()` checks is that
    the screen MOVED - not that it landed on the step the trail named (v1.1.41). Correcting a
    number onto a customer already in the book settles it, and there is no longer a call gate
    to go back to. It used to keep walking until `currentStep` matched the popped step, which
    on that very case unwound past every step and **threw the whole drop-off away** - the one
    thing Back exists to avoid. Only a step that landed nowhere keeps the walk going.
  - **Back SAYS where it lands when that is not one step back** - `backLabel` (v1.1.41):
    "Back to the queue", or "Back to the order" on a recheck. A drop-off can open straight on
    the correction (a recheck, or a number the rules refuse - the feed's own or one corrected
    in the Lockers app), and then there is no step behind it. The strip shows the ROUTE, not
    what this drop-off has walked, so a button reading "Back" looked like one step along the
    strip and dropped the bag instead.
  - **A recheck still LEAVES at the queue step** (`isRecheck` + a popped `"pick"` closes the
    dialog). It was opened on one drop-off from the New Order modal, so the queue is not
    where it came from - but inside it, Back now walks the correction like anywhere else.
- **An ARCHIVED contact is OFFERED here too, under `Restore and use`** (v1.1.41) - the same
  answer the contact form gives (the phone-twin dialog in `laundry_pos`), for the same reason.
  - **Both lookups now see archived contacts** - `_compute_partner_id` and `pos_check_phone`,
    with `active_test=False`. They saw only ACTIVE ones, while the one-customer-per-number rule
    in `res.partner.create` COUNTS archived - so a number an archived contact held read **New**,
    the cashier called it and keyed a name, and Confirm was then refused flat by the server.
    That mismatch was the one way the picker could still hit that refusal.
  - **An ACTIVE contact still wins** (`order='active desc, id'`): the book holds legacy
    duplicates on one number, and a live record must not lose to an archived one.
  - **The row carries `partner_archived`** (`_pos_row` and `pos_check_phone`); the picker prints
    "That contact is archived." under the matched-customer facts, and Confirm is renamed
    **`Restore and use`** - named for what it does, so a contact never goes back into the book
    behind a tap labelled Confirm.
  - **Restored SERVER-side, BEFORE the partner is used** - `pos_claim(restore_partner=True)`
    calls `res.partner.laundry_restore_phone_twin` (not sudo - the cashier's own action, written
    in their own history). It has to happen before the register reads the partner back:
    `get_new_partner`, the customer list and an ordinary read cannot see an archived contact, so
    the order would quietly end up with no customer on it. `pos_claim` **refuses** an archived
    match without that flag, so nothing is restored quietly.
- **Step 2 is the chosen drop-off as a ROW of the same table, in the same columns** (v1.1.20) -
  12, plus the two `(Corrected)` columns this table alone carries. It was a strip of labelled
  values plus a name/phone summary until then; a cashier matching paper to a bag has just read the
  queue across, so the detail is that same reading. One `laundry_locker.RowHeadings` sub-template
  feeds both tables, so the columns cannot drift apart; it takes **`withCorrected`** (a `t-set` in
  the `t-call` body, passed explicitly by both callers) and that is the only difference between
  them.
  - **The two `(Corrected)` cells and Customer Match read off `state`**, not the row - those are
    what a correction changes, and the cells are now the only place they are shown. An em-dash
    stands in for the match while a number is being corrected; the badge the old number earned
    would be an answer about a different number.
  - `matchLabel()` / `matchClass()` take the **match value**, not a row, so the queue cell and the
    detail cell cannot label one answer two ways.
- **The customer's name and number are each a PAIR of FIELDS, and a pair of columns everywhere
  they are shown** - `customer_name` / `customer_name_corrected` and `phone` / `phone_corrected`
  on `laundry.locker.transaction` (v1.1.39; the columns alone since v1.1.22-1.1.23, the owner's
  call). **One fact, one name, in both apps**: the four fields, the four keys `_pos_row()` sends
  the register, and the four column labels are the same four names.
  - **The left-hand field is what the customer keyed in at the locker, and is NEVER written
    over** - not by the picker, not from the back-office form (where it is **read-only**). It is
    what is printed on their drop-off and what they quote when they ring up about it, and the
    sync refreshes it from the feed on every pull.
  - **The right-hand field is the shop's note against it**, blank where nothing was corrected,
    an **em-dash** wherever it is printed. It is the only pair the form lets anyone **edit**.
  - ⚠ **Before v1.1.39 the correction was written STRAIGHT OVER the locker's value**, with the
    feed's own kept in hidden `source_name` / `source_phone` columns purely so the sync could ask
    "did a cashier correct this?" and skip the row if so. That pair is **gone**: a hidden field
    could never be the list column the owner asked for, and the sync's guard - whose wrong answer
    put the customer's typo back - is **no longer needed at all**, because the feed has no opinion
    about a field it never sends. `migrations/1.1.39/pre-migrate.py` moves the corrections already
    made into the new columns (pre-migrate, because `source_*` still exists there; it adds the two
    new columns with `IF NOT EXISTS` first, since the ORM creates them later in the same upgrade).
    ⚠ **A correction to BLANK cannot be represented any more** - a blank correction field means
    "nothing was corrected" - so the migration puts the locker's own value back on such a row.
  - **"The value IN FORCE" is the correction, falling back to the locker's own.** It is
    deliberately NOT a third field or column: the pair is "what the customer typed" and "what the
    shop put in its place", and a third column reading "whichever of those applies" is one nobody
    can act on. It is two methods and their browser twins -
    `_laundry_phone_in_force` / `_laundry_name_in_force` (`laundry_locker_transaction.py`) and
    `rowPhoneInForce` / `rowNameInForce` (`static/src/utils/locker_rows.js`) - and **the two
    spellings have to stay in step**: the register calls the number it reads in the browser, the
    server creates the contact under the name it reads in Python. The in-force number is what
    `phone_last10` is keyed on, what the match runs on, and what the New Order modal's claim line
    prints (`lockerClaimPhone`).
  - **A corrected number has to BE a number** - `_laundry_check_corrected_phone`, run from
    `create` and `write` (v1.1.41), raising the server's own two-line message
    (`res.partner.laundry_phone_problem_message`). The FEED's number is never refused: it
    arrives as somebody keyed it at the locker, and putting it right is what the correction is
    for. The correction is the shop's own writing, and an unusable one typed into the Lockers
    list made the register open that drop-off straight into its correction fields and refuse to
    go on - the cashier undoing at the counter, customer waiting, what the back office had just
    typed. Only the value being WRITTEN is judged, so rows already carrying one can still be
    edited.
  - **A correction that corrects NOTHING is blanked on save** - `_laundry_clean_corrections`, run
    from `create` and `write`. The register sends both boxes back on **every** claim, touched or
    not, so without this every row would read as corrected and the em-dash would never appear.
    That is what makes "is this field filled?" and "was this really changed?" the same question.
  - ⚠ **The two comparisons deliberately differ.** A phone is compared on **DIGITS**
    (`corrected_phone` / `correctedPhone`): `0917 555 0002` and `09175550002` are one number, so
    re-spacing is not correcting. A name collapses whitespace but keeps **CASE**
    (`corrected_name` / `correctedCustomer`): two spellings of one number are the same number, two
    spellings of one name are not the same text, so `Mary Smith` retyped as `MARY SMITH` IS a
    correction. Server and browser must draw each line the same way.
  - **A number that CHANGES un-ticks Verified** (`write`), judged on the number **in force** - a
    number nobody has called is a number nobody has called, whichever of the two fields it came
    from.
  - **Once the drop-off is BILLED, the correction is LOCKED** (v1.1.40, the owner's call) -
    `readonly="billed"` on both corrected fields plus `_laundry_check_corrections_unlocked`, which
    refuses the write server-side so an import cannot walk around the form. The sale was rung up
    on these values - the number called, the name the contact was created under, the customer the
    order points at - so retyping them would change this row alone while the order, the receipt in
    the customer's hand and the contact the money went against all went on saying something else:
    two records of one bag that disagree, with nothing on either to say which is right. A mistake
    found after billing is fixed **on the contact** (where the order already points) or by
    **refunding the order**, which frees the drop-off, puts it back in the picker and makes it
    correctable again. The register needed no change - `pos_claim` has always refused a billed ref
    outright - and a write that leaves the stored value as it is still passes, like every other
    no-op here.
  - **The `(Corrected)` columns are on the CHOSEN drop-off only** (v1.1.24, the owner's call).
    A correction is made on one drop-off, so down the queue those two columns are an em-dash on
    nearly every row - two columns' width spent saying nothing, pushing the columns the cashier is
    scanning further off the screen. The queue is read to FIND a bag; the correction is read once
    it has been found. The queue keeps the left-hand pair, which is what a customer quotes.
  - Those cells read the **state**, so a column fills in **as the correction is typed**, not after
    Confirm - the cashier is looking at this table while they type. `*_corrected` stays on every
    row for the search, below.
  - **The Lockers list in the back office carries all four**, `optional="show"` like its other
    columns so Studio can reposition them, and its search finds a row by **either** spelling of
    either fact (plus the last-10 form of the number).
  - The picker's search covers **every** spelling: a customer ringing about a corrected drop-off
    quotes the ones THEY typed.
  - The matched-customer line says the drop-off "was keyed in as" **`customer_name`**, the
    locker's own, which is what "keyed in" means - it is contrasting the book's spelling with the
    locker's.
  - **A corrected number that lands on a customer already in the book brings their NAME with
    it** (v1.1.31, the owner's call) - `checkPhone` writes `partner_name` into
    `state.customerName` on a `returning` match. The name in the box was typed against the OLD
    number, so once that number turns out to belong to a known customer it is a guess about the
    wrong person; and it is no longer a name anything is created under, since the contact
    exists. All it could still do is be written onto the drop-off as a `(Corrected)` name that
    disagrees with the contact the drop-off is attached to.
    - **Only on a match.** A number that matched nobody is about to create a contact under
      whatever the cashier typed, so that name stays theirs.
    - ⚠ **The book's name only stands while its match does.** `state.nameFromBook` /
      `nameBeforeBook` remember that the box was filled from a contact and what it replaced, and
      `onPhoneInput` - which already clears the match - puts the old name back, unless the
      cashier has since typed over it. Without that, correcting onto a customer and then away
      from them again would create the next contact under *their* name.

## The TURF launch promotion - half off Wash-Dry-Fold - locker v1.1.44
A bag left at the BGC locker gets **50% off every Wash-Dry-Fold line**, up to and including
**15 January 2027** (extended from 31 December 2026 at v1.1.46). All three facts live in ONE object - **`TURF_PROMO`** in
`laundry_locker/static/src/utils/turf_promo.js` (`code` / `percent` / `lastDay`). Extend it by
moving `lastDay`; end it early by moving `lastDay` into the past. Nothing else is touched.
- **It is a DISCOUNT on the line, not a lower price** - the owner's call. Core's own orderline
  template already prints `50% discount off on 480.00` beside the line, so the customer sees what
  they saved and the Odoo reports can say afterwards what the promotion cost. A quietly halved
  price would appear nowhere except in the takings.
- **Keyed on the site's CODE (`LX-003`), never its display name.** The name is a label - TURF
  today, AVIDA TOWERS TURF BGC if anyone spells it out - and a rule keyed on it stops matching the
  day somebody retypes it, with nothing on screen saying so. Same reasoning as `LOCATION_AREAS`,
  which keys the price book on the code too. The code reaches the order through a new
  **`pos.order.laundry_locker_code`** (stored, beside `laundry_locker_location`), written at claim
  and cleared in `releaseLockerClaim`, and carried on `_pos_row()` as `location_code`.
  - It is therefore **TURF only**, not "all BGC" - a BGC pickup & delivery order carries no locker
    code, and a second BGC locker would need its code adding here deliberately.
- ⚠ **It SWEEPS the order's lines; it does not set the discount once when a line is made.** A
  laundry line is never edited - it is REBUILT (remove + re-add) by the cart-tap re-configure, by
  a schedule change and by the configurator's Add, and a rebuild starts from product + attributes
  alone. A discount set at creation would be silently dropped, exactly as the WDF Actual Weight
  was in v1.4.33. `laundryApplyTurfPromo(order)` re-derives it from the order every time.
- **Two hooks cover every path** (`overrides/turf_promo_patch.js`):
  1. **`PosStore.addLineToCurrentOrder`** - all three rebuild paths call it, so one hook catches
     the grid add, the cart tap and the schedule change alike. The discount is a percentage, so it
     does not matter that the WDF billed quantity is settled afterwards.
  2. **`PosStore.pay`** - the last gate before money, and the only thing that catches a cashier who
     claims TURF, rings up the wash, then presses Change and swaps to a Makati drop-off. Nothing is
     rebuilt when the turnaround happens not to move, so without this the Makati bag would keep
     BGC's half-price.
  Claim and release sweep too, so the **cart** is right immediately - the cashier quotes the price
  off the cart, not off the payment screen.
- ⚠ **It touches ONLY a discount it wrote ITSELF** (v1.1.44), and it knows which those are
  because it remembers the figure it wrote - **`_laundryTurfPromo`** on the line - and compares
  the line's discount against it. A discount the cashier typed, or one the **Discount button** put
  on every line at once, belongs to whoever decided it: the sweep leaves it alone when the order
  qualifies AND when it stops qualifying.
  - ⚠ **Judging it by the FIGURE alone is what broke it** (the v1.1.43 bug): a 50% applied by
    hand is indistinguishable from the promotion's own 50%, so pressing Pay on an ordinary
    Pickup & Delivery order **wiped the cashier's discount off the Wash-Dry-Fold line** and left
    it on every other line - a half-applied discount, which is worse than either answer.
  - **The mark is in memory only, and that is right rather than a shortcut.** A rebuilt line
    arrives with no discount and no mark, which is exactly what it should be; a reloaded order is
    still a TURF order (`laundry_locker_code` is stored), so the sweep writes the same figure
    again. The mark never decides whether the promotion applies - the code and the date do - it
    only says who the discount already on the line belongs to.
  - A line whose discount is **0** is treated as unclaimed, so a cashier who zeroes a promotional
    line gets the 50% back on the next sweep. Taking the promotion off a TURF bag means taking
    the bag off TURF.
- **Judged on the clock NOW, not on the order's date.** The discount is decided as the sale is rung
  up and then lives on the line as a stored value, so a reprint or a refund months later reads back
  what was actually charged instead of re-deciding it.
- ⚠ `promoEndsAt()` builds the cut-off from the date's PARTS, not `new Date("2027-01-15")` - a bare
  date string is parsed as UTC and would end the promotion at 8 in the morning of the 15th here.
  Same trap as `fmtDateLabel` in the New Order modal.
- `setLineDiscount` guards `line.setDiscount` with a direct assignment, the way this module guards
  `removeOrderline`: the deployed build is not always the public 19.0 source, and a promotion must
  not take the register down. Verified against 19.0 core `pos_order_line.js` - re-check on upgrade.

## A Locker order's turnaround is the CUSTOMER'S OWN CHOICE - locker v1.1.45
Every other service type DERIVES Regular/Express from the schedule - `turnaroundType` in
`laundry_pos`'s New Order modal is `diffHours < turnaroundThreshold ? "express" : "regular"`
(24 hours, or 72 when the order carries a long service). On a **Locker** order that derivation is
**overruled by what the customer picked at the locker**, read off the feed's own `turnaround`
string: `laundry_locker/static/src/overrides/new_order_modal_patch.js`'s `lockerTurnaround`
getter plus `get turnaroundType() { return this.lockerTurnaround ?? super.turnaroundType; }`.
- **Because at a locker nobody picks the schedule in front of the customer.** On a drop-off or a
  pickup the cashier and the customer agree the times together, so the schedule IS the promise and
  reading the turnaround out of it is reading back what was agreed. At a locker the customer chose
  Regular or Express at the door, was quoted a price for it there, and then the SHOP schedules the
  collection and the return to suit its own van - so deriving the turnaround from those times
  charges the customer for the shop's routing.
- ⚠ **The two genuinely disagree, which is the whole point - and at TURF they disagree BY
  DESIGN.** A Wash-Dry-Fold or Press bag left at **TURF (`LX-003`)** is delivered within 24 hours
  of the drop **whether or not express was paid for**. That is an operational exemption the owner
  set deliberately: TURF has only **2** collection/delivery slots against **4** at THE RISE
  (`LX-0001`) and AIR (`LX-002`), and volume there is still low, so the van goes back fast
  regardless of what the customer bought. The 24-hour rule therefore read a REGULAR bag as
  express: **LX-HfgJa / order 94094, 2026-11-24** - deposited 6:38 AM, delivery 11:00 PM the same
  day = 16 hours - billed at the BGC express rate (6kg x 90 x the TURF 50% = 270) when the Regular
  rate was 6kg x 70 x 50% = 210. **60 pesos over** (the owner settled that with the customer
  directly).
  - **The fast schedule was CORRECT and the price was wrong**, which is the whole case for reading
    the turnaround off the feed. The bag was meant to come back in 16 hours.
  - ⚠ **The exemption is TURF-only and temporary by its own terms** - it rests on 2 slots and
    low volume. More slots, or more volume, and TURF's Wash-Dry-Fold/Press regulars stop coming
    back inside 24 hours. Nothing in this module depends on that, because the register no longer
    reads the schedule at all; it matters to whoever maintains the **dashboard's** scheduling
    logic, which is what decides the pickup and delivery times (PudoPro sends neither).
- **TWO overcharges were found, with TWO DIFFERENT causes** (dashboard audit of 81 express locker
  orders, 2026-11-24 - those are the only two):
  | Ref | Order | Date | Charged | Correct | Over | Cause |
  |---|---|---|---|---|---|---|
  | `LX-9Iaep` | 90486 | 2026-09-27 | 910 | 700 | 210 | the **pickup** anchor, fixed the same day by `e1d7dfd` |
  | `LX-HfgJa` | 94094 | 2026-11-24 | 270 | 210 | 60 | the TURF exemption, fixed by this rule |
  `e1d7dfd` ("Lockers: the turnaround counts from the deposit, not the pickup") moved `diffHours`
  onto the deposit. Before it, a locker order measured **pickup -> delivery**, which is SHORTER
  than the customer's actual wait and therefore read express far too readily - that is 90486, and
  it is a bug that was already gone before this one was found. The owner settled both with the
  customers directly.
- **The SCHEDULE is the dashboard's job, and nothing cross-checks it any more.** The register used
  to derive the turnaround from the dates, so a wrong schedule at least showed up as a wrong
  price. It now trusts the feed and ignores the dates, so an express bag scheduled a week out is
  billed express, delivered late, and complained about by nothing. The dashboard
  (dashboard.laundryx.app) is the only place that can hold the schedule to the promised
  turnaround.
- **It wins on EVERY locker service**, not only the two with the 24-hour clash - the owner's call,
  confirmed 2026-11-24 when it was put to them explicitly. A turnaround the customer chose and paid
  for is the agreed fact on any of them; a second rule for Shoe Clean and Dry/Wet Clean would be a
  second answer to one question.
- **The derivation is kept as the FALLBACK** (`?? super.turnaroundType`), for a drop-off whose
  `turnaround` the feed never sent or spelled in words neither "regular" nor "express" appears in.
  `lockerTurnaround` returns `null` there, and the old reading stands rather than nothing.
- **Matched on the word, loosely** - lowercased, `includes("express")` then `includes("regular")`.
  The feed's spelling is not ours to fix.
- `turnaroundType` was already the **single** source for both the display pills
  (`new_order_modal.xml`) and all three payload sites, so overriding that one getter moves the
  whole modal. Don't add a second place that decides this.
- **The cashier is told where the answer came from** - the claim box prints the locker's own
  Regular/Express as a badge next to the Ref, and a line under the locked slots says the
  collection and delivery times do not change it. The pills read as a reading off the schedule
  everywhere else, so on this one type they need explaining.
- ⚠ **The schedule still has to be CONSISTENT with it operationally** - the register no longer
  objects if the shop schedules a Regular bag back inside 24 hours, which is what it does for
  Wash-Dry-Fold and Press as a matter of course.

## What the CUSTOMER has to carry, BY SERVICE TYPE - v1.5.24 (phone rule v1.5.10)
What the contact on an order must hold depends on the service type. ONE table says so -
**`CONTACT_REQUIREMENTS`** in `static/src/utils/contact_requirements.js`, fed by
`PHONE_OPTIONAL_SERVICE_TYPES` and `TAGS_REQUIRED_SERVICE_TYPES`:

| | Drop-off | Drop-off & Delivery | Pickup & Delivery | Locker | Self-service |
|---|---|---|---|---|---|
| Phone number | - | yes | yes | yes | - |
| Tag | - | - | - | yes | - |
| Address line 1 **and** 2 | yes | yes | yes | yes | yes |

- **The CONTACT FORM is where it is enforced, at Save** (v1.5.22 - the owner's call; v1.5.21 asked
  at the New Order modal's Continue and refused nothing on the form). A gap in a contact is a gap
  in a *field*, and the field is on the form - so the refusal happens there, in Odoo's own
  required UI: the box turns pink, the save is refused, and core's "Invalid fields" notice names
  it. A message at Continue could only *describe* the gap, a screen away from the box that holds
  it.
- **Required BY CONTEXT, so the back office still requires nothing** -
  `views/res_partner_views.xml` (`view_partner_form_laundry_required`) hangs
  `required="context.get('laundry_require_phone')"` and its three siblings on `phone`,
  `category_id`, `street` and `street2` in `base.view_partner_form`.
  - **A view modifier may read `context`** - core evaluates it with `getBasicEvalContext()`
    (`web/.../relational_model/utils.js`), which puts `context` in scope, and core's own
    `account` views already do it. Verified against 19.0 - re-check on upgrade.
  - So the fields are required **only** when the form was opened FOR an order that needs them.
    Opened from Contacts, from a child contact, from an import - no keys, nothing required. That
    keeps the owner's "no required fields in Contacts" and still refuses the save where it counts.
  - ⚠ the **first** xpath match wins, which is the MAIN contact's field; the second copy of
    each (further down `base.view_partner_form`) belongs to the nested child-contact form, where a
    parent's address is legitimately inherited. Don't make those xpaths more specific.
  - ⚠ that view carries **`priority` 999, so it is the LAST inherit applied**. Unticking
    Required in Studio writes an inherited view that sets `required="False"` on the very same
    fields, and inherited views are applied in `priority` order (`ir.ui.view._order`) - at the
    default priority Studio's won and the form asked for nothing at all. The symptom was the
    field's debug tooltip reading `Required: False` instead of our expression, which is the
    cheapest way to check this: hover the `?` on the field with developer mode on. Don't lower
    the priority; if these fields ever stop being asked for, look for a view ranked above it.
- **ONE wrapper puts the keys in and takes them out** - `PosStore.withLaundryContactNeeds(serviceType,
  action)` (`overrides/pos_store.js`), which `editPartnerContext()` spreads into the action's
  context. ⚠ it clears in a `finally` - a key left behind would make **the next contact
  anybody edited, anywhere in Odoo** refuse to save. Three paths open that form while an order is
  being set up and all three go through it: the modal's `createCustomer()` (a blank contact
  form), its `editSelectedPartner()` (straight into the chosen customer's form), and
  `product_screen_patch`'s re-open after the modal hands back `editPartner`.
- **The required boxes are marked BLUE before anything is wrong** -
  `static/src/contact_form/laundry_required_fields.scss`, a blue border and tint on an empty
  required `name` / `phone` / `street` / `street2` / `category_id`. Core only ever paints a field
  pink *after* a refused save, and its own mark for a required field is an asterisk on the
  LABEL - which says nothing on this form, where the three address boxes share one "Address"
  label, the tags box sits under another and the name box has no label at all. The tint drops
  away as soon as the box has something in it (`:not(:placeholder-shown)`), and core's pink wins
  over it (`:not(.o_field_invalid)`).
  - **NAME is marked too** (v1.5.24, the owner's call) even though it is CORE that requires it,
    not us - a cashier reading the form cannot tell whose rule a box belongs to, and a box that
    will refuse the save is a box that should be marked.
  - **Switched on by a class on the form, not by field name** - `LaundryPartnerFormController`'s
    `className` getter adds **`laundry-contact-needs`** when the action context carries any
    truthy `laundry_require_*` key, and the whole stylesheet is scoped under it. So the blue
    appears only on a form opened FOR an order, and the back-office Contacts form stays unmarked.
    That gate is what makes marking `name` possible at all: scoping by field name alone would
    paint every required Name box in Odoo. One table (`contact_requirements.js`) drives the blue
    and core's pink alike, so they cannot disagree about which boxes are being asked for.
  - The name box is a **`textarea`** (core gives it `widget="text"`), so the selectors spell out
    `input`, `textarea` and `.o_input`.
  - ⚠ the folder must stay loaded by **both** bundles (the POS glob picks it up; the
    manifest adds it to `web.assets_backend` by hand) - the register's customer form IS the
    back-office form.
- **Continue hands over the FIELDS, not a complaint.** With a customer chosen who is short of
  something, `confirm()` opens their contact form (`editSelectedPartner`) instead of only marking
  the card red, and does not confirm for them - the cashier presses Continue again. The card still
  names the gaps (`missingContactLabels`), and a *new* customer with no contact yet is told what
  the form is about to ask for (`requiredContactLabels`) before the picker opens.
- **NOTHING is required on the contact form by the DATABASE.** `phone` was flagged Required on
  `res.partner` in Studio, pre-dating the module, which is why clearing one of the seven filler
  numbers was refused before the request ever reached the server. The owner unticked it. If a
  contact ever refuses to save with no message from our rules and no context keys in play, look
  there first - nothing in `laundry_pos` makes a partner field required unconditionally.
- **An address is required on ALL FIVE types, so every order needs a selected contact** - there is
  no anonymous walk-in order any more. The address is what a bag is delivered, collected and
  re-booked to, and the line that tells two customers of the same name apart everywhere this
  module prints a contact (`_laundry_contact_block`, the Orders list, the duplicate dialog).
  **Both lines**, because this shop writes the kind of place on the first (`RESIDENCE`, `OFFICE`)
  and the address itself on the second - one without the other is half an address.
- **A tag on Locker only.** A tag is how this shop classifies a customer and the one
  classification that reaches the receipt (`res.partner.pos_tag_names`). A locker bag is handed
  to a machine rather than to a cashier, so on that service type it is the only thing on the
  order that says what kind of customer left it.
- **The reasoning for the phone column:** a number is how the shop gets back in touch, so it is
  required wherever the laundry leaves the counter or the bag is not handed over in person. A
  Drop-off or Self-service customer is standing right there and collects in person. Asking for a
  number anyway is what filled the book with `00000000000` contacts - and a dummy number is
  **worse than a blank one, because a dummy number matches** (see the one-customer-per-number rule
  above). A faked number is refused on either kind of order by `is_placeholder_phone()`; the two
  halves have to be read together - this rule stops a number being *demanded* where the shop has
  no use for it, that one stops a demand being *satisfied* with digits that ring nowhere.
- **A customer created at the REGISTER defaults to Person** - `editPartnerContext` forces
  `default_is_company: false`. Core passes an empty context, so whatever `is_company` defaults to
  in this database was what the form opened on; a laundry customer is a person, and one filed as a
  company has no first or last name and reads wrongly everywhere the module prints a contact.
- **The modal still asks too**, in `canConfirm` via `contactOk` - the form's `required` covers a
  contact being *saved*, and this covers one that was already in the book half finished. Both read
  the one table, so they cannot disagree.
- **New Customer opens a BLANK contact form, never the customer list** - v1.5.30,
  `createCustomer()`, which calls `PosStore.editPartner()` with **no partner** (core reads the
  missing `resId` as a record to create). The button says **Create Customer**.
  - **Because the two answers to "who is this order for?" must not be able to reach each
    other's.** It opened the core PICKER until v1.5.30, on the reasoning that Create and Edit
    both live in there so one method could serve a new customer and a returning one whose
    record is short of something. A picker is a LIST, and the button beside Create on each row
    says **Edit**: on **2026-12-12** a cashier taking a walk-in pressed Edit instead, and the
    contact she was standing on - the owner's own, which core force-loads into every session -
    was renamed and re-addressed to the new customer, with a real PHP 520 sale rung up against
    it. Nothing refused it, because overwriting the selected contact is exactly what Edit does.
    See `laundry_pos_hidden` above for the other half of that fix.
  - **An existing customer is edited from the Returning Customer search only**, where one has
    been chosen deliberately - the row's `Edit Details`, and the green card's.
  - **The ONE route by which Create lands on an existing customer is the duplicate-number
    dialog**, which offers the contact that already holds the number
    (`overrides/pos_store.js editPartner`). That is the point of the rule rather than a hole in
    it: the number is in the book, so there is nobody new to create. The partner is therefore
    read back from the **return value** and put on the order with `setPartnerToCurrentOrder`.
  - ⚠ **`order._laundryPartnerPickAllowed` is GONE** (v1.5.30). It was the modal's escape
    hatch past `PosStore.selectPartner`'s idle-order guard, needed only because the modal opened
    the picker; a blank contact form does not come through `selectPartner` at all. Don't
    re-introduce a path from this step into the customer list.
- **Skip for now still skips** - it saves a partial setup by design and is not gated.

## A STAFF contact is NOT a customer - v1.5.30 (owner's own contact, v1.5.29)
Core FORCE-LOADS the logged-in user's own contact into every register session -
`res.partner._load_pos_data_domain` ends with `limited_partner_ids.add(self.env.user.partner_id.id)`
("Ensure current user is included") - so the owner's contact has always sat in the customer list,
indistinguishable from a customer. **On 2026-12-12 a cashier serving a walk-in pressed Edit on it
instead of Create**: the administrator's contact was renamed to the customer's name, re-addressed,
tagged WASH WHITE SEPARATE, and a real PHP 520 Pickup & Delivery sale was rung up against it. Nothing
refused it, because as far as the register was concerned that WAS the selected customer. (The data was
put back by hand, and the customer given a contact of her own.)
- **`res.partner.laundry_pos_hidden`** ("Hide in Register") - computed-stored, True for a contact
  that is **STAFF**, which in this database means either of two things:
  1. it holds an **INTERNAL** login (`res.users.share = False`) - the owner's own contact, the one
     core force-loads; or
  2. it is an **EMPLOYEE's work contact** (`hr.employee.work_contact_id`).
  - **The second half is what covers the shop floor, and it is most of them.** Of 18 employees on
    production exactly ONE holds a login; the other 17 - BETH, NITA, CARL, JANE and the rest - are
    ordinary contacts that sat in the customer search like anybody else. Hiding only logins (which
    is all v1.5.29 did) left the same accident waiting on a different name.
  - **Checked before widening it: not one of those 17 carries a single order** (zero `pos.order`
    rows across all of them, 2026-12-14), so nothing real is taken out of the book. The 69 orders
    on a staff contact are all on the owner's own.
  - **Archived counts on both sides** - an archived login and a former employee are both still
    staff, and a contact that stopped being offered as a customer must not start being offered
    again the day somebody leaves.
  - A **PORTAL** user is NOT hidden: a portal login is how a real customer reads their own orders,
    and several of this shop's customers have one.
  - ⚠ `hr.employee` is reachable because `pos_hr` (a dependency) pulls in `hr`; `employee_ids` on
    `res.partner` is `hr`'s own inverse of `work_contact_id`, which is what `@api.depends` watches.
  - ⚠ **A stored computed field is only recomputed when its column is NEW**, so widening the rule
    needs `migrations/19.0.1.5.30/post-migrate.py` for any database that already ran 1.5.29. It
    does the widening in SQL and no-ops where the field did not exist yet.
- **Writable (`readonly=False`)**, so the rule has an escape hatch both ways - a contact can be
  hidden by hand without being staff, and a staff member who really is a customer can be shown.
- **It changes NOTHING outside the register.** A hidden contact is still searched, opened and
  edited exactly as before in Contacts, in the back-office Point of Sale menus, and in every other
  app - the flag is read only by `utils/partner_search.js`, which is loaded by the register bundle.
- ⚠ **Hidden from the SEARCHES, never from the data load.** `_load_pos_data_domain` is left alone.
  The owner's contact carries years of orders and those orders load into the Order List; dropping
  the partner they point at would leave them referencing a record the browser does not hold.
- **ONE place decides it, which is why all five pickers are covered** -
  `utils/partner_search.js` is where both halves of every customer search are built, so
  `partnerIsHiddenInPos()` in `partnerMatchesQuery` plus a `laundry_pos_hidden = false` term on
  `buildPartnerSearchDomain` reaches the native Choose-customer list, the New Order modal, the
  Settle modal, the Orders customer bar and the locker claim at once.
- ⚠ **The two NO-QUERY lists need their own filter**, because `partnerMatchesQuery` never runs on
  them: `PartnerList.getPartners` with a blank query (core hands back everything loaded - which is
  exactly the list the owner's contact is force-loaded into) and the Settle modal's default
  "customers who carry a balance".
- ⚠ **The domain term is appended only when there ARE words.** An empty query must keep returning
  an EMPTY domain - core's `get_new_partner` reads that as "load the next page of the limited set",
  and any term at all sends it searching the whole contact book, which breaks the picker's paging.
- ⚠ **The three `get_new_partner` calls that fetch ONE partner by id** (the phone-twin pick in
  `pos_store.js` / `partner_form_controller.js`, and the locker claim) build their own domain and
  are deliberately NOT filtered - they are fetching a contact that has already been chosen.
- **Deliberately NOT a checkbox on the contact form.** The register runs as the admin user, so a
  form checkbox would be tickable by a cashier, and a customer who silently vanishes from the
  counter is a worse problem than the one this solves. It is an `optional="hide"` column on the
  back-office Contacts list instead (`views/res_partner_views.xml`) - the one place the flag can be
  seen and set. ⚠ "hide", unlike the POS Orders list rule above: this column is for diagnosis, not
  for reading every day.

## Important Files NOT to Break
- `models/pos_order.py` — do NOT add `_load_pos_data_fields`; keep order fields computed (not related).
- `static/src/overrides/pos_store.js` — `addNewOrder` must stay synchronous.
- `__manifest__.py` — asset glob `laundry_pos/static/src/**/*` picks up all SCSS/JS/XML.

## ⚠️ Re-check on every Odoo upgrade
- `static/src/overrides/partner_search_patch.js` — `getNewPartners` is a **FULL COPY** of core
  `PartnerList.getNewPartners` (not a `super` extension), because the multi-word search domain has to be
  injected mid-method. It will **not** inherit future core changes. On each Odoo upgrade, diff it against the
  new core method and re-sync if core changed.
- `static/src/overrides/ticket_screen_patch.js` — `_setToRefundDetail` is a **FULL replacement** of core's
  method (not a `super` call), to force full-quantity refunds. Diff against core on upgrade.

  (Everything else in the module extends via `super`, so it auto-inherits core changes — these two are the exceptions.)

## Odoo 19 POS Architecture Notes
- Popup pattern: `makeAwaitable` from `@point_of_sale/app/utils/make_awaitable_dialog`
- POS store: `@point_of_sale/app/services/pos_store` → `PosStore`
- Product screen: `@point_of_sale/app/screens/product_screen/product_screen`
- Configurator: `@point_of_sale/app/components/popups/product_configurator_popup/product_configurator_popup`
- Cash control: opening/closing popups under `@point_of_sale/app/components/popups/`
- Asset bundle: `point_of_sale._assets_pos` · Models loaded via `_load_pos_data_fields` + `_load_pos_data_read`
- OWL: `patch(Class.prototype, {...})`, `useEffect(effect, () => [deps])`, `super.method(...arguments)`

## POS UI Vocabulary (shared glossary)
Use these official Odoo component names so we don't get confused.

**Screens** (full "pages", registered in `pos_pages`):
| Name | Meaning |
|------|---------|
| `ProductScreen` | Main order-taking screen (product grid + cart). Cashiers live here. |
| `PaymentScreen` | Taking payment for the current order. |
| `ReceiptScreen` | Receipt shown after payment. |
| `TicketScreen` | The **Orders** screen — search/browse past & open orders. |
| `LoginScreen` | Lock / cashier-login screen (lock→unlock passes through here). |
| `SaverScreen` | Idle screensaver. |

**Navbar** = the whole top strip (`point_of_sale.Navbar`, file `navbar_patch.xml`). Holds: `Register`
button, `orders-button` (Orders), the ＋ new-order, `OrderTabs` (the `73001…` tabs), product-search
`Input`, barcode button, `CashierName` (avatar), the lock, and the ☰ hamburger (`Dropdown` — Cash
In/Out, Close Register…). *Our additions:* the **hub buttons** (New Order / Settle Order / Order List — desktop text,
mobile icons; the chosen one is highlighted solid-primary and the opposite one is disabled — mutual exclusivity).

**Product screen parts:** `products`/product grid (cards) · **category buttons** (the colored pills =
product categories) · `OrderSummary` = the **cart**, made of `Orderline`s · **control buttons**
(bottom-left: Customer, Note…) · `Numpad` + `Actionpad` (number pad + **Pay**) · *our* **setup banner** above the cart
(green = submitted summary with **Change**; amber = skipped New Order with **Complete**; *no* banner for a blank/idle
order) and the **grid-lock overlay** on the product grid until setup is done — both are NOT the navbar.

**Orders screen (TicketScreen) parts:** `SearchBar` = the "Search Orders" bar · *our* **customer search
bar** above it · the **order list** (rows) · the **detail/refund pane** on the right.

**Popups / Modals** (float over a screen): `PartnerList` = the "Choose customer" picker · **Product
Configurator** · **Opening/Closing control** (cash-count popups) · *our* **New Order modal** and **Settle modal**.
(The old **Action hub** was removed — its actions are now the navbar hub buttons.)

Rules of thumb: **"screen"** = a full page · **"navbar"** = top strip (vs the lower **"setup banner"**) ·
**"popup"/"modal"** = floats on top.
