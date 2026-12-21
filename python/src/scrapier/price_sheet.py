"""Which price list an account pays, and the price to show it.

node/src/price-sheet.js mirrors this file; keep them in step.

From the December 2026 price change some endpoints cost more, except for
accounts with a lifetime deal bought before that change: they keep the earlier
price (price sheet "ltd_2026_12") while the deal is active. The gateway decides
the price of every call; the CLI only makes sure it never quotes a price the user
will not be charged:

  - the catalog carries `legacy_cost_credit` next to `cost_credit` for the
    endpoints whose price changed (catalog.py: legacy_cost);
  - GET /me says which sheet the key's account pays: `price_sheet:
    "ltd_2026_12"` (earlier prices), `null` (standard), or no field at all
    (unknown: an older gateway, or it could not tell);
  - known sheet -> that sheet's price; unknown -> both prices, stated plainly;
  - after a call, the X-Scrapier-Credits-Charged header is what was charged.

/me is looked up only for an endpoint that has an earlier price, so with a
gateway that publishes no legacy prices nothing here makes a call and the CLI
behaves exactly as before.
"""

import hashlib
import json
import math
import re
import time

from .api import base_url, request
from .config import cache_dir

LEGACY_SHEET = "ltd_2026_12"
LEGACY_APPLIES_TO = "lifetime deals bought before the December 2026 price change"
# The sheet is not known: /me did not say, failed, or there is no key.
UNKNOWN = "unknown"

SHEET_TTL_MS = 5 * 60 * 1000
# A failed lookup is retried sooner, but not on every command.
FAILURE_TTL_MS = 60 * 1000
# /me is quick; a price lookup must never hold a command for long.
SHEET_TIMEOUT_SECONDS = 3.0


def sheet_from_account(me):
    """The sheet a /me body states: LEGACY_SHEET, None (standard) or UNKNOWN."""
    if not isinstance(me, dict) or "price_sheet" not in me:
        return UNKNOWN
    if me["price_sheet"] is None:
        return None
    if me["price_sheet"] == LEGACY_SHEET:
        return LEGACY_SHEET
    return UNKNOWN


def has_legacy_price(e):
    """Does this endpoint have an earlier, lower price on the legacy sheet?"""
    legacy = e.get("legacy_cost")
    return (isinstance(legacy, (int, float)) and not isinstance(legacy, bool)
            and math.isfinite(legacy) and legacy < e["cost"])


def effective_cost(e, sheet):
    """The price a call will be charged, or None when the sheet is unknown."""
    if not has_legacy_price(e) or sheet is None:
        return e["cost"]
    if sheet == LEGACY_SHEET:
        return e["legacy_cost"]
    return None


def price_fields(e, sheet):
    """The price fields for --json output (see priceFields in price-sheet.js)."""
    if not has_legacy_price(e) or sheet is None:
        return {"cost_credit": e["cost"]}
    if sheet == LEGACY_SHEET:
        return {
            "cost_credit": e["legacy_cost"],
            "price_note": "This account pays %s credits per call: %s keep the earlier price (standard price %s)."
                          % (e["legacy_cost"], LEGACY_APPLIES_TO, e["cost"]),
        }
    return {
        "cost_credit": e["cost"],
        "legacy_cost_credit": e["legacy_cost"],
        "price_note": "%s credits (%s on %s). scrapier me shows which applies to this account."
                      % (e["cost"], e["legacy_cost"], LEGACY_APPLIES_TO),
    }


def sheet_label(me):
    """How `scrapier me` names a sheet; None when /me did not say."""
    if not isinstance(me, dict) or "price_sheet" not in me:
        return None
    if me["price_sheet"] is None:
        return "standard"
    if me["price_sheet"] == LEGACY_SHEET:
        return "earlier prices (lifetime deal bought before the December 2026 price change)"
    return _js(me["price_sheet"])


def _js(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def credits_charged(value):
    """Credits from an X-Scrapier-Credits-Charged header; None when absent or not a plain integer."""
    if value is None:
        return None
    s = str(value).strip()
    if not re.match(r"^[0-9]{1,9}$", s):
        return None
    return int(s)


# ── per-key sheet cache on disk (one entry: the last key looked up) ─────────

def _cache_path(env):
    return cache_dir(env) / "price-sheet.json"


def _hash_key(key):
    return hashlib.sha256(str(key).encode("utf-8")).hexdigest()


def _now_ms():
    return int(time.time() * 1000)


def _store(env, key, sheet, ttl_ms):
    try:
        cache_dir(env).mkdir(parents=True, exist_ok=True)
        _cache_path(env).write_text(json.dumps({
            "base": base_url(env), "key": _hash_key(key), "sheet": sheet, "expires_at": _now_ms() + ttl_ms,
        }), encoding="utf-8")
    except OSError:
        pass  # a read-only home must not break the CLI


def remember_sheet(env, key, me):
    """Record what a /me body says (from `me` or `login`), saving a lookup."""
    if key:
        _store(env, key, sheet_from_account(me), SHEET_TTL_MS)


def lookup_sheet(env, key):
    """The sheet this key's account pays: LEGACY_SHEET, None or UNKNOWN. Never raises: no key
    or any failure is UNKNOWN. Cached for 5 minutes per key (only its SHA-256 hash is stored),
    a failure for 1 minute."""
    if not key:
        return UNKNOWN
    try:
        hit = json.loads(_cache_path(env).read_text(encoding="utf-8"))
        if (hit.get("base") == base_url(env) and hit.get("key") == _hash_key(key)
                and _now_ms() < hit.get("expires_at", 0) and "sheet" in hit
                and hit["sheet"] in (None, LEGACY_SHEET, UNKNOWN)):
            return hit["sheet"]
    except (OSError, ValueError, AttributeError, TypeError):
        pass  # no cache yet
    try:
        sheet = sheet_from_account(request("/me", api_key=key, env=env, retries=0, timeout=SHEET_TIMEOUT_SECONDS))
    except Exception:  # noqa: BLE001 - a price lookup never breaks a command
        _store(env, key, UNKNOWN, FAILURE_TTL_MS)
        return UNKNOWN
    # An absent field is the gateway's answer, not a failure: cached like a known sheet.
    _store(env, key, sheet, SHEET_TTL_MS)
    return sheet
