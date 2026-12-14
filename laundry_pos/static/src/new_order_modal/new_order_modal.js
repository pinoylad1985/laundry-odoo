/** @odoo-module **/

import { Component, useState } from "@odoo/owl";
import { Dialog } from "@web/core/dialog/dialog";
import { useService } from "@web/core/utils/hooks";
import { usePos } from "@point_of_sale/app/hooks/pos_hook";
import { makeAwaitable } from "@point_of_sale/app/utils/make_awaitable_dialog";
import { LAUNDRY_MENU, LONG_SERVICE_CODES } from "@laundry_pos/utils/laundry_instructions";
import { findLaundryProduct, laundryCodeForProduct } from "@laundry_pos/utils/laundry_products";
import { partnerMatchesQuery, buildPartnerSearchDomain } from "@laundry_pos/utils/partner_search";
import { DateWheel, fmtDateLabel } from "@laundry_pos/new_order_modal/date_wheel";
import {
    missingContactFields,
    partnerPhone as contactPhone,
    partnerTagNames as contactTagNames,
    requiredContactFields,
} from "@laundry_pos/utils/contact_requirements";

// Buttons are styled like the POS numpad (core's `.numpad-button`): every unselected
// key is plain grey and the SELECTED one goes solid primary, so colour carries one
// meaning only. The +/− steppers are the exception — red/green there is the control,
// not decoration.
// "3 PM", or "9:20 AM" when there are minutes. For a time that did not come
// from the hour keys - see fmtSchedule.
function fmtTimeLabel(value) {
    // An HH:MM is the only thing this reads. Anything else - a blank hour above
    // all - gets nothing back, so fmtSchedule falls through to the bare date
    // rather than calling a missing time midnight.
    const parts = String(value || "").split(":");
    if (parts.length < 2) {
        return "";
    }
    const [hours, minutes] = parts.map(Number);
    if (!Number.isInteger(hours) || hours < 0 || hours > 23) {
        return "";
    }
    const meridiem = hours < 12 ? "AM" : "PM";
    const hour12 = hours % 12 || 12;
    return minutes
        ? `${hour12}:${String(minutes).padStart(2, "0")} ${meridiem}`
        : `${hour12} ${meridiem}`;
}

const CUSTOMER_TYPES = [
    { code: "new",       label: "New Customer" },
    { code: "returning", label: "Returning Customer" },
];

// Order matters: the template lays these out in 2 columns filled DOWN, so this is
// column 1 (drop-off, drop-off & delivery, self-service) then column 2 (pickup &
// delivery, locker) — the store-drop-off flows first, the come-to-you flows second.
const SERVICE_TYPES = [
    { code: "dropoff",           label: "Drop-off" },
    { code: "dropoff_delivery",  label: "Drop-off & Delivery" },
    { code: "self_service",      label: "Self-service" },
    { code: "pickup_delivery",   label: "Pickup & Delivery" },
    { code: "locker",            label: "Locker" },
];

// The two price books. Makati is the shop plus its lockers; BGC is a locker and
// pickup & delivery, with no shop of its own - so a BGC job arrives two ways and
// only one of them carries a locker. That is why the cashier is asked here at all:
// ONE register serves both areas, so nothing about the session can answer it.
//
// It is asked on PICKUP & DELIVERY ONLY (areaAsked). The other four types answer
// themselves - a Locker order takes its area from the locker SITE (laundry_locker
// sets it on claim, which is why this modal leaves that one alone), and drop-off,
// drop-off & delivery and self-service only exist at the Makati shop.
const AREAS = [
    { code: "makati", label: "Makati" },
    { code: "bgc",    label: "BGC" },
];


export class NewOrderModal extends Component {
    static template = "laundry_pos.NewOrderModal";
    static components = { Dialog, DateWheel };
    static props = {
        getPayload: Function,
        close: Function,
        initialData: { type: Object, optional: true },
    };

    setup() {
        this.pos = usePos();
        this.dialog = useService("dialog");
        this.state = useState({
            // Flipped by a failed Continue, never on its own: the modal shouldn't
            // scold a cashier about a section they haven't reached yet.
            showErrors: false,
            // Step 1 — Customer
            customerType: null,
            partnerQuery: "",
            selectedPartner: null,
            // Step 2 — Services: pressing a pill adds the product to the REAL
            // POS order. `rev` is bumped on each press to recompute pill state.
            rev: 0,
            // Step 3 — Service Type
            serviceType: null,
            // Which price book. Nothing is pre-selected, like every other choice
            // in this modal: the areas price item by item, so a default here is a
            // price the cashier never looked at. See AREAS.
            area: null,
            // Step 4 — Schedule (flat keys to keep OWL reactivity simple).
            // No date is pre-selected: the strip OPENS on today, but picking is the
            // cashier's act, so a schedule can't be confirmed without being looked at.
            claimDate: "",    claimHour: "",
            deliveryDate: "", deliveryHour: "",
            pickupDate: "",   pickupHour: "",
            pdDelDate: "",    pdDelHour: "",
        });
        this.customerTypes = CUSTOMER_TYPES;
        this.serviceTypes = SERVICE_TYPES;
        this.areas = AREAS;
        this.services = LAUNDRY_MENU; // { code, label } pills

        // Hour pills: all 24 in order. The template lays them out as 4 columns of 6
        // (grid-auto-flow: column), so they read 12 AM–5 AM / 6–11 AM / 12–5 PM / 6–11 PM.
        const label = (h) => {
            const ampm = h < 12 ? "AM" : "PM";
            const disp = h % 12 === 0 ? 12 : h % 12;
            return `${disp} ${ampm}`;
        };
        this.hours = Array.from({ length: 24 }, (_, h) => ({
            h,
            value: String(h).padStart(2, "0") + ":00",
            label: label(h),
        }));

        // Pre-populate from previously submitted details (Change / after reload)
        this._applyInitialData(this.props.initialData);

        // The order's customer is the single source of truth: if one is already set
        // (via the Control Button or a previous setup), auto-select it here.
        const orderPartner = this.pos.getOrder()?.getPartner?.();
        if (orderPartner) {
            this.state.customerType = "returning";
            this.state.selectedPartner = orderPartner;
        }
    }

    // Restore saved details into form state so the cashier can edit them
    _applyInitialData(data) {
        if (!data) return;
        const s = this.state;
        s.customerType = data.customerType || null;
        s.serviceType  = data.serviceType  || null;
        s.area         = data.area         || null;

        // Schedule — note storage uses deliveryDate/deliveryHour even for
        // pickup_delivery, which map to pdDelDate/pdDelHour in state.
        const sched = data.schedule || {};
        const st = data.serviceType;
        if (st === "dropoff") {
            s.claimDate = sched.claimDate || "";
            s.claimHour = sched.claimHour || "";
        } else if (st === "dropoff_delivery") {
            s.deliveryDate = sched.deliveryDate || "";
            s.deliveryHour = sched.deliveryHour || "";
        } else if (st === "pickup_delivery" || st === "locker") {
            s.pickupDate = sched.pickupDate || "";
            s.pickupHour = sched.pickupHour || "";
            s.pdDelDate  = sched.deliveryDate || "";
            s.pdDelHour  = sched.deliveryHour || "";
        }
    }

    // ── Step 1: Customer ──────────────────────────────────────────────────

    selectCustomerType(type) {
        this.state.customerType = type;
        this.state.partnerQuery = "";
        this.state.selectedPartner = null;
    }

    onSearchInput(ev) {
        this.state.partnerQuery = ev.target.value;
        this.state.selectedPartner = null;
    }

    // Press Enter → also search the SERVER. The POS only pre-loads a subset of
    // customers, so a name like "Val" may not be loaded; this fetches matches.
    onSearchKeydown(ev) {
        if (ev.key === "Enter") {
            this._serverSearchPartners();
        }
    }

    async _serverSearchPartners() {
        const q = this.state.partnerQuery.trim();
        if (!q || this._searching) {
            return;
        }
        this._searching = true;
        try {
            await this.pos.data.callRelated("res.partner", "get_new_partner", [
                this.pos.config.id,
                buildPartnerSearchDomain(q),
                0,
            ]);
        } finally {
            this._searching = false;
            this.state.rev++; // re-run filteredPartners with the newly loaded customers
        }
    }

    pickPartner(partner) {
        this.state.selectedPartner = partner;
        this.state.partnerQuery = "";
        this.pos.setPartnerToCurrentOrder(partner); // share with the Control Button / order
    }

    unselectPartner() {
        this.state.selectedPartner = null;
        this.state.partnerQuery = "";
        this.pos.setPartnerToCurrentOrder(false); // clear it on the order too
    }

    editPartner(partner) {
        this.props.getPayload({
            customerType: this.state.customerType,
            serviceType: this.state.serviceType,
            area: this.payloadArea,
            partner: null,
            editPartner: partner,
            schedule: this._getSchedule(),
            turnaround: this.turnaroundType,
        });
        this.props.close();
    }

    // ── The phone number rule ─────────────────────────────────────────────

    get serviceTypeLabel() {
        const found = SERVICE_TYPES.find((t) => t.code === this.state.serviceType);
        return found ? found.label : "this service type";
    }

    // The rules themselves live in utils/contact_requirements.js, read from
    // here and from the contact form alike. These only put this modal's
    // service type to them.

    get requiredContactLabels() {
        // Named BEFORE any details are taken, for a new customer with no
        // contact yet: the cashier is told what the form is going to ask for
        // instead of finding out one pink box at a time.
        return requiredContactFields(this.state.serviceType).map((r) => r.label);
    }

    get missingContactLabels() {
        // And named again AFTER, as the gaps left on the contact chosen.
        return missingContactFields(
            this.state.selectedPartner,
            this.state.serviceType
        ).map((r) => r.label);
    }

    partnerPhone(partner) {
        return contactPhone(partner);
    }

    get selectedPartnerPhone() {
        return contactPhone(this.state.selectedPartner);
    }

    partnerTags(partner) {
        return contactTagNames(partner);
    }

    // All of it can only come off a REAL contact - a number or an address
    // typed into this modal and left here would be held by no res.partner, so
    // the receipt, the order and the backend would each have a different idea
    // of it. So the gate asks for a selected partner that CARRIES the values,
    // not for strings.
    get contactOk() {
        // Nothing is asked before a service type is chosen: every rule is per
        // type, so until one is picked there is no question to answer.
        if (!this.state.serviceType) {
            return true;
        }
        return !!this.state.selectedPartner && !this.missingContactLabels.length;
    }

    get missingContactDetails() {
        return this.state.showErrors && !this.contactOk;
    }

    /**
     * New Customer opens a BLANK contact form - never the customer list.
     *
     * It used to open the core picker, on the reasoning that Create and Edit
     * both live in there so one button could serve either kind of customer.
     * The picker is a LIST, and the row's button next to Create says Edit: on
     * 2026-12-12 a cashier taking a walk-in pressed Edit instead, and the
     * contact she happened to be standing on was overwritten with the new
     * customer's name and address, with a real sale rung up against it.
     * Nothing refused it, because an edit of the selected customer is exactly
     * what that button does.
     *
     * So the two answers to "who is this order for?" now open two different
     * things, and neither can reach the other's: New Customer opens an empty
     * form (`editPartner` with NO partner - core reads the missing resId as a
     * record to create), and an existing customer is edited only from the
     * Returning Customer search, where one has been chosen deliberately.
     *
     * The form still opens with this order's required fields marked
     * (PosStore.withLaundryContactNeeds), so the gaps are shown in the boxes
     * they belong to and the save is refused there - rather than being
     * reported back here, a screen away from the fields.
     */
    async createCustomer() {
        // Read back, because the form may hand back a DIFFERENT customer: the
        // duplicate-number dialog offers the contact that already holds the
        // number (see overrides/pos_store.js editPartner). That is the one
        // route by which this button lands on an existing customer, and it is
        // the point of the rule rather than a hole in it - the number is
        // already in the book, so there is nobody new to create.
        const created = await this.pos.withLaundryContactNeeds(
            this.state.serviceType,
            () => this.pos.editPartner()
        );
        if (created) {
            this.state.selectedPartner = created;
            this.state.partnerQuery = "";
            this.pos.setPartnerToCurrentOrder(created);
        }
    }

    /**
     * Straight into the CHOSEN customer's form, with this order's required
     * fields marked. Used by Edit Details and by Continue when the contact is
     * short of something - the picker would be a list to walk past first, and
     * the customer has already been chosen.
     */
    async editSelectedPartner() {
        const partner = this.state.selectedPartner;
        if (!partner) {
            return;
        }
        const edited = await this.pos.withLaundryContactNeeds(
            this.state.serviceType,
            () => this.pos.editPartner(partner)
        );
        // Read back, because the form may hand back a DIFFERENT customer: the
        // duplicate-number dialog offers the contact that already holds the
        // number (see overrides/pos_store.js editPartner).
        if (edited) {
            this.state.selectedPartner = edited;
            this.pos.setPartnerToCurrentOrder(edited);
        }
    }

    get filteredPartners() {
        void this.state.rev; // re-run after a server search loads more customers
        const query = this.state.partnerQuery.trim();
        if (!query) return [];
        const all = this.pos.models["res.partner"]?.getAll() ?? [];
        return all.filter((p) => partnerMatchesQuery(p, query));
    }

    get showNoResults() {
        return (
            !this.state.selectedPartner &&
            this.state.partnerQuery.trim().length > 0 &&
            this.filteredPartners.length === 0
        );
    }

    partnerAddress(partner) {
        return [partner.street, partner.street2, partner.city]
            .map((v) => String(v || "").trim())
            .filter(Boolean)
            .join(", ");
    }

    // ── Step 2: Services (pills add unconfigured products to the order) ────

    // Pressing a pill adds the matching product to the REAL POS order as a new
    // unconfigured line (variants/attributes are chosen later in the cart).
    addService(code) {
        if (this.servicesDisabled) return;
        const product = findLaundryProduct(this.pos, code);
        if (!product) return;
        this.pos.addLineToCurrentOrder({ product_tmpl_id: product }, {}, false);
        this.state.rev++; // recompute pill highlight + turnaround
    }

    // Remove the most recently added line of this service (the "−" button).
    // Lines never merge, so one line == one press == one count.
    removeService(code) {
        const lines = this._orderLaundryLines().filter(
            (l) => laundryCodeForProduct(l.product_id?.product_tmpl_id) === code
        );
        if (!lines.length) return;
        const line = lines[lines.length - 1];
        const order = this.pos.getOrder();
        if (typeof order?.removeOrderline === "function") order.removeOrderline(line);
        else if (typeof line?.delete === "function") line.delete();
        this.state.rev++;
    }

    // How many lines of this service are on the order (drives the stepper count).
    serviceCount(code) {
        return this._orderLaundryLines().filter(
            (l) => laundryCodeForProduct(l.product_id?.product_tmpl_id) === code
        ).length;
    }

    // Laundry lines currently on the order (rev makes this reactive to presses).
    _orderLaundryLines() {
        void this.state.rev; // reactive dependency
        const order = this.pos.getOrder();
        return (order?.lines || []).filter((l) =>
            laundryCodeForProduct(l.product_id?.product_tmpl_id)
        );
    }

    // Pill is highlighted while the order holds >=1 line of that product.
    isServiceSelected(code) {
        return this._orderLaundryLines().some(
            (l) => laundryCodeForProduct(l.product_id?.product_tmpl_id) === code
        );
    }

    get hasAnyService() {
        return this._orderLaundryLines().length > 0;
    }

    // true when Dry/Wet Clean or Shoe Clean is on the order (longer turnaround)
    get hasLongService() {
        return this._orderLaundryLines().some((l) =>
            LONG_SERVICE_CODES.includes(laundryCodeForProduct(l.product_id?.product_tmpl_id))
        );
    }

    // ── Step 3: Service Type ──────────────────────────────────────────────

    selectServiceType(code) {
        // Self-service needs no products — drop any service lines already added.
        if (code === "self_service") {
            this._clearLaundryServiceLines();
        }
        this.state.serviceType = code;
        // The area goes with the type, like the schedule does: four of the five
        // types answer it themselves, so a pick made under one type must not ride
        // onto another.
        this.state.area = null;
        this._resetSchedule();
    }

    // Remove every laundry service line from the order (used when switching to self-service).
    _clearLaundryServiceLines() {
        const order = this.pos.getOrder();
        for (const line of this._orderLaundryLines()) {
            if (typeof order?.removeOrderline === "function") order.removeOrderline(line);
            else if (typeof line?.delete === "function") line.delete();
        }
        this.state.rev++;
    }

    _resetSchedule() {
        this.state.claimDate = "";    this.state.claimHour = "";
        this.state.deliveryDate = ""; this.state.deliveryHour = "";
        this.state.pickupDate = "";   this.state.pickupHour = "";
        this.state.pdDelDate = "";    this.state.pdDelHour = "";
    }

    // ── Step 4: Schedule helpers ──────────────────────────────────────────

    // The hour picker is two blocks with a gutter between them, so a morning slot is
    // never one mis-tap away from the same hour in the afternoon.
    get amHours() {
        return this.hours.slice(0, 12);
    }

    get pmHours() {
        return this.hours.slice(12);
    }

    // Whether a leg of the schedule belongs to a booking made outside the
    // register, so its pickers give way to a plain reading of it. Locked PER LEG,
    // not for the pair: a booking that carried only one of them still fixes
    // that one, and leaves the cashier able to fill the other rather than
    // dead-ending an order nobody can confirm. Nothing here locks anything;
    // laundry_locker does, for a slot the locker customer already chose.
    get pickupLocked() {
        return false;
    }

    get pdDelLocked() {
        return false;
    }

    // Whether the read-only summary of slots chosen elsewhere is on screen at
    // all. Its own answer is just the two legs above, but it is a getter so a
    // module that adds a THIRD line to that box can extend it and have the box
    // appear for that line alone - laundry_locker does, for the deposit time,
    // which is there even on a booking that carried no pickup slot.
    get lockedSlots() {
        return this.pickupLocked || this.pdDelLocked;
    }

    // A picked date and hour as one line, for a schedule being shown rather
    // than chosen: "Sep 27, 3 PM".
    fmtSchedule(dateVal, hourVal) {
        const date = fmtDateLabel(dateVal);
        if (!date) {
            return "\u2014";
        }
        const hour = this.hours.find((h) => h.value === hourVal);
        if (hour) {
            return `${date}, ${hour.label}`;
        }
        // A time that is NOT one of the pickable hours, so it has no label to
        // borrow: a moment recorded elsewhere and carrying minutes, like the
        // locker deposit. Written out from the HH:MM rather than dropped, which
        // is what an unmatched hour used to be.
        const time = fmtTimeLabel(hourVal);
        return time ? `${date}, ${time}` : date;
    }

    setDate(field, value) {
        this.state[field] = value;
    }

    setHour(field, value) {
        this.state[field] = value;
    }

    /**
     * Whether an hour pill is unavailable for a given selector.
     * @param {string} kind - 'claim' | 'pickup' | 'delivery'
     * @param {number} h - hour 0..23
     */
    isHourDisabled(kind, h, dateVal) {
        // Past dates/times are allowed (no grey-out); only closed hours below are blocked.
        // Claim — the Drop-off flow's only time — is open around the clock: the customer
        // collects at the counter, so there is no route to schedule around.
        if (kind === "claim") return false;
        // 4 AM–5 AM closed for every other selector.
        if (h === 4 || h === 5) return true;
        // Pickup / Delivery also close 2 AM–3 AM.
        if (kind === "pickup" || kind === "delivery") return h === 2 || h === 3;
        return false;
    }

    // Self-service needs no laundry products, so the service pills are disabled for it.
    get servicesDisabled() {
        return this.state.serviceType === "self_service";
    }

    // ── Turnaround calculation ────────────────────────────────
    // Ported from the old pos.html POS, and no longer a mirror of it: the
    // returning-customer threshold was dropped here and not there. Nothing
    // keeps the two in step, so this is the rule - a turnaround quoted
    // anywhere else is checked against THIS, not against pos.html.

    // ONE threshold for everybody. A returning customer used to get a shorter
    // one - 18 hrs instead of 24, or 48 instead of 72 - so the same schedule
    // read Regular for them and Express for a walk-in. Two prices for one
    // promise, off a distinction nobody at the counter could state out loud.
    //
    // The first-time customer's numbers are the ones kept, so the band that
    // used to be a returning customer's Regular (18 up to 24 hrs, or 48 up to
    // 72) is now Express for them too. That is the point of dropping it.
    //
    // customerType still says who the order is FOR - a Returning one has to
    // have a contact picked - it just no longer decides what it costs.
    get turnaroundThreshold() {
        return this.hasLongService ? 72 : 24;
    }

    get turnaroundMinHrs() {
        return this.hasLongService ? 24 : 6;
    }

    _ms(dateVal, hourVal) {
        if (!dateVal || !hourVal) return null;
        return new Date(`${dateVal}T${hourVal}:00`).getTime();
    }

    get diffHours() {
        const s  = this.state;
        const st = s.serviceType;
        if (st === "pickup_delivery" || st === "locker") {
            const pu  = this._ms(s.pickupDate, s.pickupHour);
            const del = this._ms(s.pdDelDate, s.pdDelHour);
            if (pu && del) return Math.round((del - pu) / 3_600_000);
        } else if (st === "dropoff") {
            const claim = this._ms(s.claimDate, s.claimHour);
            if (claim) return Math.round((claim - Date.now()) / 3_600_000);
        } else if (st === "dropoff_delivery") {
            const del = this._ms(s.deliveryDate, s.deliveryHour);
            if (del) return Math.round((del - Date.now()) / 3_600_000);
        }
        return null;
    }

    get turnaroundType() {
        const diff = this.diffHours;
        if (diff === null) return null;
        return diff < this.turnaroundThreshold ? "express" : "regular";
    }

    get turnaroundError() {
        const diff = this.diffHours;
        if (diff === null || diff >= this.turnaroundMinHrs) return null;
        const who = this.hasLongService
            ? "Shoe Clean / Dry-Wet Cleaning"
            : "WDF / Press";
        return `${who} requires at least ${this._fmt(this.turnaroundMinHrs)}`;
    }

    _fmt(hrs) {
        if (hrs < 24) return `${hrs} hrs`;
        const d = hrs / 24;
        return `${d} day${d > 1 ? "s" : ""}`;
    }

    // Express: "6 hrs – under 24 hrs"
    get expressLabel() {
        return `${this._fmt(this.turnaroundMinHrs)} – under ${this._fmt(this.turnaroundThreshold)}`;
    }

    // Regular: "at least 24 hrs"
    get regularLabel() {
        return `at least ${this._fmt(this.turnaroundThreshold)}`;
    }

    // ── Validation ────────────────────────────────────────────────────────

    get scheduleComplete() {
        const s  = this.state;
        const st = s.serviceType;
        if (!st || st === "self_service") return true;
        if (st === "dropoff")          return !!(s.claimDate && s.claimHour);
        if (st === "dropoff_delivery") return !!(s.deliveryDate && s.deliveryHour);
        // pickup_delivery or locker
        return !!(s.pickupDate && s.pickupHour && s.pdDelDate && s.pdDelHour);
    }

    // ── What's missing (only ever true after a failed Continue) ───────────

    get missingCustomerType() {
        return this.state.showErrors && !this.state.customerType;
    }

    // A Returning customer must have a partner actually selected; a New one doesn't.
    get missingPartner() {
        return (
            this.state.showErrors &&
            this.state.customerType === "returning" &&
            !this.state.selectedPartner
        );
    }

    get missingCustomer() {
        return this.missingCustomerType || this.missingPartner || this.missingContactDetails;
    }

    get missingServiceType() {
        return this.state.showErrors && !this.state.serviceType;
    }

    // ── The area ──────────────────────────────────────────────────────────

    // Pickup & Delivery is the one service type that does not say where it is.
    get areaAsked() {
        return this.state.serviceType === "pickup_delivery";
    }

    selectArea(code) {
        this.state.area = code;
    }

    get missingArea() {
        return this.state.showErrors && this.areaAsked && !this.state.area;
    }

    // What the payload carries. `null` means "leave the order's area alone" - that
    // is the Locker case, where the locker SITE decides and laundry_locker has
    // already set it. The other three types are Makati shop services, and saying
    // so explicitly is what puts the area back when a cashier picks Pickup &
    // Delivery / BGC and then changes the type.
    get payloadArea() {
        if (this.areaAsked) return this.state.area || null;
        if (this.state.serviceType === "locker") return null;
        return "makati";
    }

    get missingServices() {
        return (
            this.state.showErrors &&
            !!this.state.serviceType &&
            this.state.serviceType !== "self_service" &&
            !this.hasAnyService
        );
    }

    // Takes the state key, so the date/hour sub-templates can ask about whichever
    // field they were handed rather than each caller spelling it out.
    isMissing(key) {
        return this.state.showErrors && !this.state[key];
    }

    get canConfirm() {
        // Variant/attribute selection happens later in the main POS cart and is
        // enforced at payment, so it is not required to confirm the modal.
        // Self-service does not require a service to be selected.
        const isSelfService = this.state.serviceType === "self_service";
        // A Returning customer MUST have a partner actually selected (even after a
        // Change that cleared it); a New customer doesn't (created later / walk-in).
        const customerOk =
            this.state.customerType === "new" ||
            (this.state.customerType === "returning" && !!this.state.selectedPartner);
        return !!(
            customerOk &&
            // The customer has to carry what this service type needs - a number
            // to call, an address to deliver to, a tag on a locker order. See
            // contactRequirements.
            this.contactOk &&
            (isSelfService || this.hasAnyService) &&
            this.state.serviceType &&
            // Pickup & Delivery has to say which price book it is billed at.
            (!this.areaAsked || !!this.state.area) &&
            this.scheduleComplete &&
            !this.turnaroundError
        );
    }

    // ── Payload helpers ───────────────────────────────────────────────────

    _getSchedule() {
        const s  = this.state;
        const st = s.serviceType;
        if (!st || st === "self_service") return {};
        if (st === "dropoff")
            return { claimDate: s.claimDate, claimHour: s.claimHour };
        if (st === "dropoff_delivery")
            return { deliveryDate: s.deliveryDate, deliveryHour: s.deliveryHour };
        return {
            pickupDate: s.pickupDate,   pickupHour: s.pickupHour,
            deliveryDate: s.pdDelDate,  deliveryHour: s.pdDelHour,
        };
    }

    async confirm() {
        // A chosen customer who is short of what this service type needs opens
        // their contact form, rather than being marked red here. The gap is in
        // their record and the form is where it is filled, so Continue hands
        // the cashier the fields - with the required ones marked - instead of
        // a complaint about a screen they then have to find their way back to.
        if (this.state.selectedPartner && this.missingContactLabels.length) {
            await this.editSelectedPartner();
            // Not confirmed for them: the cashier presses Continue again, and
            // reads the modal once more before the order is taken.
            return;
        }
        // Continue stays enabled when the form is incomplete: a dead button says
        // nothing about WHY. Pressing it marks every unfilled section in red instead.
        if (!this.canConfirm) {
            this.state.showErrors = true;
            return;
        }
        this.props.getPayload({
            customerType: this.state.customerType,
            serviceType:  this.state.serviceType,
            area:         this.payloadArea,
            partner:      this.state.selectedPartner || null,
            editPartner:  null,
            schedule:     this._getSchedule(),
            turnaround:   this.turnaroundType,
        });
        this.props.close();
    }

    skip() {
        // Save whatever was selected so far so it can be resumed/edited later
        this.props.getPayload({
            skipped:      true,
            customerType: this.state.customerType,
            serviceType:  this.state.serviceType,
            area:         this.payloadArea,
            partner:      this.state.selectedPartner || null,
            schedule:     this._getSchedule(),
            turnaround:   this.turnaroundType,
        });
        this.props.close();
    }
}
