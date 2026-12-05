'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

/**
 * Google cookie parsing + SAPISIDHASH generation.
 *
 * Supported inputs:
 *   - Playwright / Puppeteer JSON:  [{name,value,domain,...}, ...]
 *   - plain JSON object:            {"SAPISID": "...", ...}
 *   - Netscape cookies.txt:         .google.com\tTRUE\t/\tTRUE\t...\tSAPISID\t...
 *   - any Set-Cookie-ish text:      "SAPISID=...; __Secure-1PSID=..."
 *   - a raw Cookie header:          "SAPISID=...; SID=..."
 */

const IMPORTANT = [
  'SAPISID', 'APISID', '__Secure-3PAPISID', '__Secure-1PAPISID',
  '__Secure-3PSID', '__Secure-1PSID', 'SID', 'HSID', 'SSID', 'OSID',
  '__Secure-OSID', 'NID', 'AEC', 'SOCS', 'SEARCH_SAMESITE',
];

function normalizeCookieObject(obj) {
  const map = new Map();
  if (Array.isArray(obj)) {
    for (const c of obj) {
      if (!c) continue;
      const name = c.name ?? c.Name ?? c.key;
      const value = c.value ?? c.Value ?? c.val;
      if (name !== undefined && value !== undefined) map.set(String(name), String(value));
    }
  } else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && 'value' in v) map.set(k, String(v.value));
      else if (typeof v === 'string' || typeof v === 'number') map.set(k, String(v));
    }
  }
  return map;
}

function parseNetscape(text) {
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine;
    if (!line || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    if (line.startsWith('#HttpOnly_')) line = line.slice('#HttpOnly_'.length);
    const parts = line.split('\t');
    if (parts.length < 7) continue;
    const name = parts[5];
    const value = parts.slice(6).join('\t');
    if (name) map.set(name, value);
  }
  return map;
}

function parseHeaderCookies(text) {
  const map = new Map();
  // Both "Cookie: a=b; c=d" and Set-Cookie blocks work if we split on the
  // first '=' of each segment and ignore attributes.
  for (const segment of String(text).split(/;\s*|\r?\n/)) {
    const s = segment.trim();
    if (!s) continue;
    const i = s.indexOf('=');
    if (i <= 0) continue;
    const name = s.slice(0, i).trim();
    let value = s.slice(i + 1).trim();
    if (/^(path|domain|expires|max-age|samesite|secure|httponly|priority|partitioned)$/i.test(name)) continue;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    map.set(name, value);
  }
  return map;
}

function parseCookieInput(input) {
  const text = String(input ?? '');
  if (!text.trim()) return new Map();
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return normalizeCookieObject(JSON.parse(trimmed)); } catch {}
  }
  if (/Netscape HTTP Cookie File/i.test(text) || text.includes('\t')) {
    const map = parseNetscape(text);
    if (map.size) return map;
  }
  return parseHeaderCookies(text);
}

function loadCookieFile(file) {
  return parseCookieInput(fs.readFileSync(file, 'utf8'));
}

const ACCOUNT_HOST_ONLY_COOKIES = new Set([
  'LSID',
  '__Host-1PLSID',
  '__Host-3PLSID',
  '__Host-GAPS',
  'ACCOUNT_CHOOSER',
]);

function toCookieHeader(map, options = {}) {
  const includeAccountHost = !!options.includeAccountHost;
  const pairs = [];
  for (const [k, v] of map) {
    if (!includeAccountHost && ACCOUNT_HOST_ONLY_COOKIES.has(k)) continue;
    pairs.push(`${k}=${v}`);
  }
  return pairs.join('; ');
}

function sha1Hex(text) {
  return crypto.createHash('sha1').update(String(text), 'utf8').digest('hex');
}

function sapisidHash(sapisid, origin, timestamp = Math.floor(Date.now() / 1000)) {
  const ts = String(timestamp);
  return `${ts}_${sha1Hex(`${ts} ${sapisid} ${origin}`)}`;
}

/**
 * Build the `Authorization` header exactly the way Google's own `_.bo([])`
 * helper does: SAPISIDHASH for the current origin plus the optional 1P/3P
 * variants when the corresponding cookies are present.
 */
function buildAuthorization(map, origin = 'https://aistudio.google.com') {
  const sapisid = map.get('SAPISID') || map.get('__Secure-3PAPISID') || map.get('APISID');
  if (!sapisid) return '';
  const ts = Math.floor(Date.now() / 1000);
  const parts = [`SAPISIDHASH ${sapisidHash(sapisid, origin, ts)}`];
  const one = map.get('__Secure-1PAPISID');
  if (one) parts.push(`SAPISID1PHASH ${sapisidHash(one, origin, ts)}`);
  const three = map.get('__Secure-3PAPISID');
  if (three && three !== sapisid) parts.push(`SAPISID3PHASH ${sapisidHash(three, origin, ts)}`);
  return parts.join(' ');
}

function summarizeCookies(map) {
  const names = Array.from(map.keys());
  return {
    count: names.length,
    hasSapisid: !!(map.get('SAPISID') || map.get('__Secure-3PAPISID')),
    important: IMPORTANT.filter((n) => map.has(n)),
    names: names.slice(0, 80),
  };
}

const ALLOWED_COOKIE_NAMES = new Set([
  'SID',
  'HSID',
  'SSID',
  'APISID',
  'SAPISID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
  'SIDCC',
  '__Secure-1PSIDCC',
  '__Secure-3PSIDCC',
  'NID',
  ...ACCOUNT_HOST_ONLY_COOKIES,
]);

const PSIDTS_ONLY_COOKIES = [
  '__Secure-1PSID',
  '__Secure-3PSID',
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
];

function applySetCookies(map, setCookieHeaders, options = {}) {
  const updated = [];
  if (!map || !Array.isArray(setCookieHeaders)) return updated;
  const sourceHost = options.sourceHost ? String(options.sourceHost).toLowerCase() : '';
  const now = Date.now();

  for (const raw of setCookieHeaders) {
    if (!raw || typeof raw !== 'string') continue;
    const parts = raw.split(';').map((s) => s.trim()).filter(Boolean);
    const [nv, ...attrs] = parts;
    if (!nv) continue;
    const eq = nv.indexOf('=');
    if (eq <= 0) continue;
    const name = nv.slice(0, eq).trim();
    const val = nv.slice(eq + 1).trim();
    if (!ALLOWED_COOKIE_NAMES.has(name)) continue;
    if (!val || val === 'deleted' || val === '""') continue;

    let domainAttr = '';
    let pathAttr = '';
    let expired = false;
    for (const attr of attrs) {
      const aEq = attr.indexOf('=');
      const aKey = (aEq > 0 ? attr.slice(0, aEq) : attr).trim().toLowerCase();
      const aVal = aEq > 0 ? attr.slice(aEq + 1).trim() : '';
      if (aKey === 'domain') {
        domainAttr = aVal.replace(/^\.+/, '').toLowerCase();
      } else if (aKey === 'path') {
        pathAttr = aVal;
      } else if (aKey === 'max-age') {
        const maxAge = Number(aVal);
        if (!Number.isNaN(maxAge) && maxAge <= 0) {
          expired = true;
          break;
        }
      } else if (aKey === 'expires') {
        if (/19[789]\d/i.test(aVal)) {
          expired = true;
          break;
        }
        const expMs = Date.parse(aVal);
        if (!Number.isNaN(expMs) && expMs <= now) {
          expired = true;
          break;
        }
      }
    }
    if (expired) continue;
    if (pathAttr && pathAttr !== '/') continue;

    if (ACCOUNT_HOST_ONLY_COOKIES.has(name)) {
      if (domainAttr && domainAttr !== 'accounts.google.com') continue;
      if (!domainAttr && sourceHost && sourceHost !== 'accounts.google.com') continue;
    } else {
      if (domainAttr && domainAttr !== 'google.com') continue;
      if (!domainAttr && sourceHost) continue;
    }

    if (map.get(name) !== val) {
      map.set(name, val);
      updated.push(name);
    }
  }
  return updated;
}

const ROTATE_OG_PID = 1;
const ROTATE_ORIGIN = 'https://www.google.com';
const ROTATE_PAGE_URL =
  `https://accounts.google.com/RotateCookiesPage?og_pid=${ROTATE_OG_PID}&rot=3&origin=${encodeURIComponent(ROTATE_ORIGIN)}&exp_id=0`;
const SERVER_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_TOKEN_CACHE_SIZE = 512;
const sessionTokenCache = new Map();

function computeRotationSessionKey(map) {
  return (
    map.get('SAPISID') ||
    map.get('__Secure-1PSID') ||
    map.get('__Secure-3PSID') ||
    map.get('SID') ||
    Array.from(map.values()).join('|')
  );
}

function parseRotateCookiesPageToken(html) {
  if (!html || typeof html !== 'string') return null;
  const m = html.match(/\binit\s*\(\s*['"](-?\d{5,20})['"]/);
  if (!m || !m[1]) return null;
  try {
    const bi = BigInt(m[1]);
    if (bi < -9223372036854775808n || bi > 9223372036854775807n) return null;
    return m[1];
  } catch {
    return null;
  }
}

function cacheRotationToken(sessionKey, info) {
  if (!sessionKey) return;
  if (!sessionTokenCache.has(sessionKey) && sessionTokenCache.size >= MAX_TOKEN_CACHE_SIZE) {
    const oldestKey = sessionTokenCache.keys().next().value;
    if (oldestKey !== undefined) sessionTokenCache.delete(oldestKey);
  }
  sessionTokenCache.set(sessionKey, info);
}

async function resolveSessionRotationToken(map, options = {}) {
  const sessionKey = computeRotationSessionKey(map);
  const now = Date.now();
  const cached = sessionKey ? sessionTokenCache.get(sessionKey) : null;
  if (cached && !options.forceTokenRefresh && now - cached.fetchedAt < SERVER_TOKEN_TTL_MS) {
    return { ok: true, ...cached, pageStatus: 200, pageUpdated: [] };
  }

  const fetchFn = options.fetchFn || globalThis.fetch;
  const ua =
    options.userAgent ||
    process.env.WAA_UA ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
  const pageUpdated = [];

  const pageRes = await fetchFn(ROTATE_PAGE_URL, {
    method: 'GET',
    headers: {
      cookie: toCookieHeader(map, { includeAccountHost: true }),
      'user-agent': ua,
      referer: `${ROTATE_ORIGIN}/`,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(options.pageTimeoutMs || 10000),
  });
  const pageCookies =
    pageRes.headers && typeof pageRes.headers.getSetCookie === 'function'
      ? pageRes.headers.getSetCookie()
      : [];
  if (pageCookies.length > 0) {
    pageUpdated.push(
      ...applySetCookies(map, pageCookies, { sourceHost: 'accounts.google.com' }),
    );
  }
  if (pageRes.status !== 200) {
    if (sessionKey) sessionTokenCache.delete(sessionKey);
    return {
      ok: false,
      pageStatus: pageRes.status,
      pageUpdated,
      skipped: pageRes.status >= 300 && pageRes.status < 400 ? 'signed_out' : `page_http_${pageRes.status}`,
    };
  }

  const html = await pageRes.text();
  const serverToken = parseRotateCookiesPageToken(html);
  if (!serverToken) {
    if (sessionKey) sessionTokenCache.delete(sessionKey);
    return {
      ok: false,
      pageStatus: pageRes.status,
      pageUpdated,
      skipped: 'missing_init_token',
    };
  }

  const entry = {
    ogPid: ROTATE_OG_PID,
    token: serverToken,
    referer: ROTATE_PAGE_URL,
    fetchedAt: Date.now(),
  };
  cacheRotationToken(sessionKey, entry);
  return { ok: true, ...entry, pageStatus: 200, pageUpdated };
}

/**
 * Call Google's background session rotation endpoint (`accounts.google.com/RotateCookies`)
 * to refresh short-lived `__Secure-1PSIDTS`, `__Secure-3PSIDTS`, `SIDCC`,
 * `__Secure-1PSIDCC`, `__Secure-3PSIDCC` cookies using the long-lived (400-day)
 * `SID` / `__Secure-1PSID` / `LSID` master cookies.
 */
async function rotateGoogleCookies(map, options = {}) {
  if (!map || map.size === 0) return { ok: false, status: 0, updated: [] };
  const hasPsidts =
    map.has('__Secure-1PSIDTS') || map.has('__Secure-3PSIDTS');
  if (!hasPsidts) {
    return { ok: false, status: 0, updated: [], skipped: 'no_psidts' };
  }
  const hasLsid =
    map.has('LSID') ||
    map.has('__Host-1PLSID') ||
    map.has('__Host-3PLSID');
  if (!hasLsid) {
    return { ok: false, status: 0, updated: [], skipped: 'missing_lsid' };
  }

  const fetchFn = options.fetchFn || globalThis.fetch;
  const ua =
    options.userAgent ||
    process.env.WAA_UA ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
  try {
    const sessionKey = computeRotationSessionKey(map);
    const tokenInfo = await resolveSessionRotationToken(map, options);
    const updatedSet = new Set(tokenInfo.pageUpdated || []);
    if (!tokenInfo.ok) {
      const status = tokenInfo.skipped === 'signed_out' ? 401 : (tokenInfo.pageStatus || 0);
      return {
        ok: false,
        status,
        updated: Array.from(updatedSet),
        skipped: tokenInfo.skipped,
      };
    }

    const res = await fetchFn('https://accounts.google.com/RotateCookies', {
      method: 'POST',
      headers: {
        cookie: toCookieHeader(map, { includeAccountHost: true }),
        'user-agent': ua,
        'content-type': 'application/json',
        origin: 'https://accounts.google.com',
        referer: tokenInfo.referer,
      },
      body: JSON.stringify([tokenInfo.ogPid, tokenInfo.token]),
      signal: AbortSignal.timeout(options.timeoutMs || 15000),
    });
    const sc = (res.headers && typeof res.headers.getSetCookie === 'function')
      ? res.headers.getSetCookie()
      : [];
    for (const name of applySetCookies(map, sc, { sourceHost: 'accounts.google.com' })) {
      updatedSet.add(name);
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      sessionTokenCache.delete(sessionKey);
    }
    return {
      ok: res.status === 200,
      status: res.status,
      updated: Array.from(updatedSet),
      tokenSource: 'page',
    };
  } catch (e) {
    return { ok: false, status: 0, updated: [], error: e && e.message };
  }
}

module.exports = {
  parseCookieInput,
  loadCookieFile,
  toCookieHeader,
  buildAuthorization,
  sapisidHash,
  sha1Hex,
  summarizeCookies,
  applySetCookies,
  rotateGoogleCookies,
  IMPORTANT,
};
