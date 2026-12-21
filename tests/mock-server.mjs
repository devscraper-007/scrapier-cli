// A stand-in for api.scrapier.io/api/v2, with scenarios picked by the input
// value (queries=429 answers 429 once, and so on). Every call is logged so tests
// can check what the CLI sent and how often it retried.

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const CATALOG = readFileSync(new URL('./fixtures/catalog.json', import.meta.url), 'utf8');
const UNPRICED = CATALOG.replace(/\s*"cost_credit": \d+,/g, '');
export const GOOD_KEY = 'sk_live_good';
// Keys whose /me states a price sheet: a lifetime deal bought before the December 2026
// price change, a standard account, and a sheet the CLI does not know.
export const LTD_KEY = 'sk_live_ltd';
export const STD_KEY = 'sk_live_std';
export const ODD_KEY = 'sk_live_odd';
const SHEETS = { [LTD_KEY]: 'ltd_2026_12', [STD_KEY]: null, [ODD_KEY]: 'ltd_2099_01' };
const VALID = new Set([GOOD_KEY, ...Object.keys(SHEETS)]);

// The catalog after the December 2026 price change, served under /ltd: new prices with
// the earlier lifetime-deal price next to them. truth-social-posts carries a "legacy"
// price above its price, which must be ignored.
const LTD_CATALOG = (() => {
    const body = JSON.parse(CATALOG);
    const set = { 'google-maps': [15, 10], 'instagram-profile': [10], 'instagram-hashtag-posts': [10], 'airbnb-listings': [30, 20], 'truth-social-posts': [10, 50] };
    for (const group of body.endpoints) {
        for (const api of group.apis) {
            const [cost, legacy] = set[api.endpoint.replace(/\//g, '')] ?? [];
            if (cost !== undefined) api.cost_credit = cost;
            if (legacy !== undefined) api.legacy_cost_credit = legacy;
        }
    }
    body.legacy_pricing = { sheet: 'ltd_2026_12', applies_to: 'lifetime deals bought before the December 2026 price change' };
    return JSON.stringify(body);
})();
// What the /ltd gateway charges per google-maps call, by key (X-Scrapier-Credits-Charged).
const LTD_RATE = { [LTD_KEY]: 10, [STD_KEY]: 15, [ODD_KEY]: 15, [GOOD_KEY]: 15 };

const PLACES = {
    first: { queries: 'coffee', places: [{ name: 'Blue Bottle', rating: 4.4, tags: ['wifi'] }, { name: 'Café "Ö", Berlin', rating: null, open: true }], next_cursor: 'c2' },
    c2: { queries: 'coffee', places: [{ name: 'Third', rating: 5, address: { city: 'Austin' } }], next_cursor: 'c3' },
    c3: { queries: 'coffee', places: [], next_cursor: null },
};

export function startMock() {
    const log = [];
    const seen = new Map(); // scenario -> times hit, for "fail once" cases
    const once = (name) => { const n = seen.get(name) ?? 0; seen.set(name, n + 1); return n === 0; };

    const server = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : null;
        const key = req.headers['x-api-key'];
        log.push({ method: req.method, url: req.url, key, body, ua: req.headers['user-agent'] });
        // /ltd/api/v2/... is the gateway after the price change: same routes, legacy prices
        // in the catalog, price_sheet on /me and X-Scrapier-Credits-Charged on billed calls.
        const ltd = req.url.startsWith('/ltd/');
        const url = ltd ? req.url.slice(4) : req.url;
        const charged = (n) => (ltd ? { 'X-Scrapier-Credits-Charged': String(n) } : {});
        const send = (status, payload, headers = {}) => {
            res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
            res.end(JSON.stringify(payload));
        };

        if (url === '/api/v2/endpoints') return res.end(ltd ? LTD_CATALOG : CATALOG);
        // The same catalog with no prices, for the default-price fallback.
        if (req.url === '/unpriced/api/v2/endpoints') return res.end(UNPRICED);
        if (url === '/api/v2/me') {
            const me = { user_id: 'u1', email: 'dev@example.com', name: 'Dev', credits: { balance: 42 }, plan: 'Pro' };
            if (key === GOOD_KEY) return send(200, me);
            if (key in SHEETS) return send(200, { ...me, plan: 'Lifetime', price_sheet: SHEETS[key] });
            return send(403, { detail: 'Authentication service unavailable or invalid API key.' });
        }
        if (key === 'sk_live_broke') return send(402, { error: 'Insufficient credits. Buy more to scrape more.', balance: 0, required: 1 });
        if (!VALID.has(key)) return send(403, { detail: 'API key has been revoked.' });

        if (url === '/api/v2/google-maps/') {
            const q = body?.queries;
            const cursor = body?.cursor;
            if (q === '429' && once('429')) return send(429, { detail: 'Request was throttled.' }, { 'Retry-After': '1' });
            // A key's monthly limit / a connector's daily cap, with the huge Retry-After an older
            // gateway sent (seconds to the reset): must never be waited for or retried.
            if (q === 'monthly-limit') {
                return send(429, { success: false, error: 'This API key reached its monthly credit limit (used 50 of 50 credits).',
                    code: 'key_monthly_limit_reached', used: 50, limit: 50, required: 1, resets_at: '2027-01-01T00:00:00Z' },
                { 'Retry-After': '2592000' });
            }
            if (q === 'daily-cap') {
                return send(429, { success: false, error: 'This connector reached its daily credit cap.',
                    code: 'daily_cap_reached', used: 100, cap: 100, resets_at: '2026-12-15T00:00:00Z' }, { 'Retry-After': '86400' });
            }
            if (q === '500' && once('500')) return send(500, { success: false, error: 'Internal server error: boom' });
            if (q === '402' && once('402')) return send(402, { success: false, error: 'Payment Required (from target site)' });
            if (q === '400') return send(400, { success: false, error: 'Unusable query.' });
            if (cursor === 'boom') return send(400, { success: false, error: 'Cursor expired.' });
            if (q === 'broke-later') return send(200, { success: true, data: { ...PLACES.first, next_cursor: 'boom' } });
            // An older gateway (no header) and a header the CLI must not trust.
            if (q === 'no-header') return send(200, { success: true, data: { ...PLACES.first, next_cursor: null } });
            if (q === 'bad-header') return send(200, { success: true, data: { ...PLACES.first, next_cursor: null } }, ltd ? { 'X-Scrapier-Credits-Charged': '1.5' } : {});
            if (cursor) return send(200, { success: true, data: PLACES[cursor] ?? PLACES.c3 }, charged(LTD_RATE[key]));
            return send(200, { success: true, data: PLACES.first }, charged(LTD_RATE[key]));
        }
        if (url === '/api/v2/instagram-profile/') {
            return send(200, { success: true, data: { usernames: body.usernames, profile: { username: body.usernames, followers: 10, about: body.include_about === 'true' ? { country: 'US' } : null }, next_cursor: null } });
        }
        if (url === '/api/v2/instagram-hashtag-posts/') {
            if (!body.session_id) return send(400, { success: false, error: 'session_id is required.' });
            if (body.cursor) return send(200, { success: true, data: { posts: [{ id: 'p2' }], next_cursor: null } });
            return send(200, { success: true, data: { hashtag: body.hashtag, posts: [{ id: 'p1' }], next_cursor: 'h2' } });
        }
        if (url === '/api/v2/airbnb-listings/') {
            return send(200, { success: true, data: { query: body.query ?? null, listings: [{ id: 1 }], next_cursor: body.cursor ? null : 'a2' } });
        }
        send(404, { success: false, error: `Unknown v2 endpoint: ${req.url}` });
    });

    return new Promise((resolve) => {
        server.unref();
        server.listen(0, '127.0.0.1', () => {
            const base = `http://127.0.0.1:${server.address().port}/api/v2`;
            resolve({
                base, log,
                reset() { log.length = 0; seen.clear(); },
                calls(path) { return log.filter((l) => l.url === `/api/v2${path}` || l.url === `/ltd/api/v2${path}`); },
                // Node 18 keeps idle keep-alive sockets open, which stops the test runner exiting.
                close() { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
            });
        });
    });
}
