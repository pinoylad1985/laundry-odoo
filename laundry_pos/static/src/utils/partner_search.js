/** @odoo-module **/

/**
 * Multi-word, any-field, order-independent partner search.
 *
 * The query is split into words; a partner matches when EVERY word appears in at
 * least one of its fields (name / address / phone / etc.). Word order is
 * irrelevant, and more words = a narrower result. Used by every partner search in
 * the module (New Order modal, Orders customer search, and the native picker).
 */

// Fields concatenated for the CLIENT-side check (must be loaded in POS).
const HAYSTACK_FIELDS = [
    "name", "parent_name", "phone", "mobile",
    "street", "street2", "city", "zip", "vat", "email", "barcode",
    "pos_contact_address",
];

// Phone-ish fields, matched separately as digits-only so a numeric search ignores
// spaces / dashes / parentheses (e.g. "01174" matches a stored "0 1174").
const PHONE_FIELDS = ["phone", "mobile"];

export function partnerHaystack(partner) {
    return HAYSTACK_FIELDS.map((f) => partner?.[f] || "").join(" ").toLowerCase();
}

export function partnerPhoneDigits(partner) {
    return PHONE_FIELDS.map((f) => partner?.[f] || "").join(" ").replace(/\D/g, "");
}

/**
 * A contact the register must never offer as a customer - `laundry_pos_hidden`
 * on res.partner, which is set for anyone who holds an INTERNAL login.
 *
 * Core force-loads the logged-in user's own contact into every POS session, so
 * the owner's contact has always sat in the customer list looking exactly like
 * a customer. In December 2026 a cashier pressed Edit on it instead of Create
 * and renamed the administrator to the walk-in standing at the counter.
 *
 * Asked HERE because this file is the single place both halves of a customer
 * search are built - the client-side match below and the server-side domain
 * further down - so all five pickers (the native Choose-customer list, the New
 * Order modal, the Settle modal, the Orders customer bar and the locker claim)
 * are covered by the one answer.
 */
export function partnerIsHiddenInPos(partner) {
    return !!partner?.laundry_pos_hidden;
}

export function partnerMatchesQuery(partner, query) {
    if (partnerIsHiddenInPos(partner)) {
        return false;
    }
    const words = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) {
        return false;
    }
    const hay = partnerHaystack(partner);
    const phoneDigits = partnerPhoneDigits(partner);
    return words.every((w) => {
        if (hay.includes(w)) {
            return true;
        }
        // Numeric search → match the phone numbers ignoring separators.
        const wDigits = w.replace(/\D/g, "");
        return wDigits.length > 0 && phoneDigits.includes(wDigits);
    });
}

// Fields used for the SERVER-side domain (each word must match one of them).
const DOMAIN_FIELDS = [
    "complete_name", "phone_mobile_search", "barcode", "vat",
    "street", "street2", "zip", "city", "email",
];

/**
 * Build an Odoo domain that requires EACH word to match some field:
 *   AND( OR(field ilike word1 …), OR(field ilike word2 …), … )
 */
export function buildPartnerSearchDomain(query) {
    const words = String(query || "").trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
        return [];
    }
    const perWord = words.map((w) => [
        ...Array(DOMAIN_FIELDS.length - 1).fill("|"),
        ...DOMAIN_FIELDS.map((f) => [f, "ilike", w]),
    ]);
    // ⚠ Appended only when there ARE words. An empty query must keep returning
    // an EMPTY domain: core's `get_new_partner` reads that as "load the next
    // page of the limited set", and any term at all sends it searching the
    // whole contact book instead, which breaks the picker's paging.
    return [
        ...Array(perWord.length).fill("&"),
        ...perWord.flat(),
        ["laundry_pos_hidden", "=", false],
    ];
}
