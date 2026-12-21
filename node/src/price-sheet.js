// Which price list an account pays, and the price to show it.
// python/src/scrapier/price_sheet.py mirrors this file; keep them in step.
//
// From the December 2026 price change some endpoints cost more, except for
// accounts with a lifetime deal bought before that change: they keep the
// earlier price (price sheet "ltd_2026_12") while the deal is active. The
// gateway decides the price of every call; the CLI only makes sure it never
// quotes a price the user will not be charged:
//
//   - the catalog carries `legacy_cost_credit` next to `cost_credit` for the
//     endpoints whose price changed (catalog.js: legacyCost);
//   - GET /me says which sheet the key's account pays: `price_sheet:
//     "ltd_2026_12"` (earlier prices), `null` (standard), or no field at all
//     (unknown: an older gateway, or it could not tell);
//   - known sheet -> that sheet's price; unknown -> both prices, stated plainly;
//   - after a call, the X-Scrapier-Credits-Charged header is what was charged.
//
// /me is looked up only for an endpoint that has an earlier price, so with a
// gateway that publishes no legacy prices nothing here makes a call and the
// CLI behaves exactly as before.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request, baseUrl } from './api.js';
import { cacheDir } from './config.js';

export const LEGACY_SHEET = 'ltd_2026_12';
export const LEGACY_APPLIES_TO = 'lifetime deals bought before the December 2026 price change';
/** The sheet is not known: /me did not say, failed, or there is no key. */
export const UNKNOWN = 'unknown';

const SHEET_TTL_MS = 5 * 60 * 1000;
// A failed lookup is retried sooner, but not on every command.
const FAILURE_TTL_MS = 60 * 1000;
// /me is quick; a price lookup must never hold a command for long.
const SHEET_TIMEOUT_MS = 3_000;

/** The sheet a /me body states: LEGACY_SHEET, null (standard) or UNKNOWN. */
export function sheetFromAccount(me) {
    if (!me || typeof me !== 'object' || !Object.hasOwn(me, 'price_sheet')) return UNKNOWN;
    if (me.price_sheet === null) return null;
    if (me.price_sheet === LEGACY_SHEET) return LEGACY_SHEET;
    return UNKNOWN;
}

/** Does this endpoint have an earlier, lower price on the legacy sheet? */
export function hasLegacyPrice(e) {
    return typeof e.legacyCost === 'number' && Number.isFinite(e.legacyCost) && e.legacyCost < e.cost;
}

/** The price a call will be charged, or null when the sheet is unknown. */
export function effectiveCost(e, sheet) {
    if (!hasLegacyPrice(e) || sheet === null) return e.cost;
    if (sheet === LEGACY_SHEET) return e.legacyCost;
    return null;
}

/**
 * The price fields for --json output: cost_credit is the price this account
 * pays when the sheet is known. When it is not, cost_credit is the standard
 * (higher) price, legacy_cost_credit the earlier one, and price_note says which
 * accounts pay which. An endpoint without an earlier price gets cost_credit only.
 */
export function priceFields(e, sheet) {
    if (!hasLegacyPrice(e) || sheet === null) return { cost_credit: e.cost };
    if (sheet === LEGACY_SHEET) {
        return {
            cost_credit: e.legacyCost,
            price_note: `This account pays ${e.legacyCost} credits per call: ${LEGACY_APPLIES_TO} `
                + `keep the earlier price (standard price ${e.cost}).`,
        };
    }
    return {
        cost_credit: e.cost,
        legacy_cost_credit: e.legacyCost,
        price_note: `${e.cost} credits (${e.legacyCost} on ${LEGACY_APPLIES_TO}). `
            + 'scrapier me shows which applies to this account.',
    };
}

/** How `scrapier me` names a sheet; null when /me did not say. */
export function sheetLabel(me) {
    if (!me || typeof me !== 'object' || !Object.hasOwn(me, 'price_sheet')) return null;
    if (me.price_sheet === null) return 'standard';
    if (me.price_sheet === LEGACY_SHEET) return 'earlier prices (lifetime deal bought before the December 2026 price change)';
    return String(me.price_sheet);
}

/** Credits from an X-Scrapier-Credits-Charged header; null when absent or not a plain integer. */
export function creditsCharged(value) {
    if (value === undefined || value === null) return null;
    const s = String(value).trim();
    if (!/^\d{1,9}$/.test(s)) return null;
    return Number.parseInt(s, 10);
}

// ── per-key sheet cache on disk (one entry: the last key looked up) ─────────

const cachePath = (env) => join(cacheDir(env), 'price-sheet.json');
const hashKey = (key) => createHash('sha256').update(String(key)).digest('hex');

function store(env, key, sheet, ttlMs) {
    try {
        mkdirSync(cacheDir(env), { recursive: true });
        writeFileSync(cachePath(env), JSON.stringify({
            base: baseUrl(env), key: hashKey(key), sheet, expires_at: Date.now() + ttlMs,
        }));
    } catch { /* a read-only home must not break the CLI */ }
}

/** Record what a /me body says (from `me` or `login`), saving a lookup. */
export function rememberSheet(env, key, me) {
    if (key) store(env, key, sheetFromAccount(me), SHEET_TTL_MS);
}

/**
 * The sheet this key's account pays: LEGACY_SHEET, null or UNKNOWN. Never
 * throws: no key or any failure is UNKNOWN. Cached for 5 minutes per key
 * (only its SHA-256 hash is stored), a failure for 1 minute.
 */
export async function lookupSheet(env, key) {
    if (!key) return UNKNOWN;
    try {
        const hit = JSON.parse(readFileSync(cachePath(env), 'utf8'));
        if (hit.base === baseUrl(env) && hit.key === hashKey(key) && Date.now() < hit.expires_at
            && (hit.sheet === null || hit.sheet === LEGACY_SHEET || hit.sheet === UNKNOWN)) return hit.sheet;
    } catch { /* no cache yet */ }
    try {
        const sheet = sheetFromAccount(await request('/me', { apiKey: key, env, retries: 0, timeoutMs: SHEET_TIMEOUT_MS }));
        // An absent field is the gateway's answer, not a failure: cached like a known sheet.
        store(env, key, sheet, SHEET_TTL_MS);
        return sheet;
    } catch {
        store(env, key, UNKNOWN, FAILURE_TTL_MS);
        return UNKNOWN;
    }
}
