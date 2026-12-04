'use strict';

/**
 * Google session cookie rotation — runs in the relay because the relay owns
 * the cookies. Rotating `__Secure-1PSIDTS` / `SIDCC` is a plain HTTP call to
 * `accounts.google.com/RotateCookiesPage` -> `accounts.google.com/RotateCookies`;
 * it needs no WAA proof, so the signer stays a pure signer.
 */

const crypto = require('node:crypto');
const { fetchWithSystemProxyFallback } = require('./system-proxy');

const DEFAULT_AISTUDIO_ORIGIN = 'https://aistudio.google.com';
const DEFAULT_GOOGLE_API_KEY = 'AIzaSyDdP816MREB3SkjZO04QXbjsigfcI0GWOs';
const BENEFIT_TIER_URL =
  'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GetAiStudioBenefitTier';

const PSIDTS_COOKIE_NAMES = new Set([
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
]);

const ACCOUNT_HOST_ONLY_COOKIES = new Set([
  'LSID',
  '__Host-1PLSID',
  '__Host-3PLSID',
  '__Host-GAPS',
  'ACCOUNT_CHOOSER',
]);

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

function toCookieHeader(cookieMap, { includeAccountHost = true } = {}) {
  const pairs = [];
  for (const [k, v] of cookieMap) {
    if (!includeAccountHost && ACCOUNT_HOST_ONLY_COOKIES.has(k)) continue;
    pairs.push(`${k}=${v}`);
  }
  return pairs.join('; ');
}

/** Apply `Set-Cookie` headers to a cookie map; returns the updated cookie names. */
function applySetCookies(cookieMap, setCookieHeaders, options = {}) {
  const updated = [];
  if (!cookieMap || !Array.isArray(setCookieHeaders)) return updated;
  const sourceHost = options.sourceHost ? String(options.sourceHost).toLowerCase() : '';
  const disallowNames = options.disallowNames instanceof Set ? options.disallowNames : null;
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
    if (disallowNames && disallowNames.has(name)) continue;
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

    if (cookieMap.get(name) !== val) {
      cookieMap.set(name, val);
      updated.push(name);
    }
  }
  return updated;
}

// AI Studio (`aistudio.google.com`) does not mount OneGoogle's `RotateCookiesPage`
// iframe itself; `.google.com` SSO rolling cookies (`__Secure-1PSIDTS` / `SIDCC`)
// are refreshed by standard OneGoogle hosts such as Google Search (`og_pid=1`,
// `origin=https://www.google.com`). Keep `(og_pid, origin, referer)` strictly
// matched to a real OneGoogle host rather than stitching `aistudio.google.com`.
const ROTATE_OG_PID = 1;
const ROTATE_ORIGIN = 'https://www.google.com';
const ROTATE_PAGE_URL =
  `https://accounts.google.com/RotateCookiesPage?og_pid=${ROTATE_OG_PID}&rot=3&origin=${encodeURIComponent(ROTATE_ORIGIN)}&exp_id=0`;
const SERVER_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_TOKEN_CACHE_SIZE = 512;
const sessionTokenCache = new Map();

function computeRotationSessionKey(cookieMap) {
  return (
    cookieMap.get('SAPISID') ||
    cookieMap.get('__Secure-1PSID') ||
    cookieMap.get('__Secure-3PSID') ||
    cookieMap.get('SID') ||
    Array.from(cookieMap.values()).join('|')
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

async function resolveSessionRotationToken(cookieMap, options = {}) {
  const sessionKey = computeRotationSessionKey(cookieMap);
  const now = Date.now();
  const cached = sessionKey ? sessionTokenCache.get(sessionKey) : null;
  if (cached && !options.forceTokenRefresh && now - cached.fetchedAt < SERVER_TOKEN_TTL_MS) {
    return { ok: true, ...cached, pageStatus: 200, pageUpdated: [] };
  }

  const fetchFn = options.fetchFn || fetchWithSystemProxyFallback;
  const userAgent =
    options.userAgent ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
  const pageUpdated = [];

  const pageRes = await fetchFn(ROTATE_PAGE_URL, {
    method: 'GET',
    headers: {
      cookie: toCookieHeader(cookieMap, { includeAccountHost: true }),
      'user-agent': userAgent,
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
      ...applySetCookies(cookieMap, pageCookies, { sourceHost: 'accounts.google.com' }),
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
 * Refresh short-lived `__Secure-1PSIDTS` / `__Secure-3PSIDTS` / `SIDCC` cookies
 * from the long-lived `SID` / `__Secure-1PSID` + `LSID` session cookies.
 *
 * Strictly requires `accounts.google.com` host cookies (`LSID` / `__Host-*PLSID`)
 * and a genuine server-issued `init(...)` token from `RotateCookiesPage` — never
 * fabricates client-side fallback numbers or static constants.
 */
async function rotateGoogleCookies(cookieMap, options = {}) {
  if (!cookieMap || cookieMap.size === 0) {
    return { ok: false, status: 0, updated: [] };
  }
  // 18-item non-bound sessions (e.g. Android Lemur / non-DBSC logins) are issued
  // without `*PSIDTS`; calling desktop RotateCookies on them is unnecessary and
  // risks upgrading the session into short-lived PSIDTS enforcement.
  const hasPsidts =
    cookieMap.has('__Secure-1PSIDTS') || cookieMap.has('__Secure-3PSIDTS');
  if (!hasPsidts) {
    return { ok: false, status: 0, updated: [], skipped: 'no_psidts' };
  }
  const hasLsid =
    cookieMap.has('LSID') ||
    cookieMap.has('__Host-1PLSID') ||
    cookieMap.has('__Host-3PLSID');
  if (!hasLsid) {
    return { ok: false, status: 0, updated: [], skipped: 'missing_lsid' };
  }

  const fetchFn = options.fetchFn || fetchWithSystemProxyFallback;
  const userAgent =
    options.userAgent ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
  try {
    const sessionKey = computeRotationSessionKey(cookieMap);
    const tokenInfo = await resolveSessionRotationToken(cookieMap, options);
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
        cookie: toCookieHeader(cookieMap, { includeAccountHost: true }),
        'user-agent': userAgent,
        'content-type': 'application/json',
        origin: 'https://accounts.google.com',
        referer: tokenInfo.referer,
      },
      body: JSON.stringify([tokenInfo.ogPid, tokenInfo.token]),
      signal: AbortSignal.timeout(options.timeoutMs || 15000),
    });
    const setCookies =
      typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const name of applySetCookies(cookieMap, setCookies, {
      sourceHost: 'accounts.google.com',
    })) {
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
  } catch (err) {
    return { ok: false, status: 0, updated: [], error: err && err.message };
  }
}

function buildSapisidAuthorization(cookieMap, origin = DEFAULT_AISTUDIO_ORIGIN) {
  const sapisid =
    cookieMap.get('SAPISID') || cookieMap.get('__Secure-3PAPISID') || cookieMap.get('APISID');
  if (!sapisid) return '';
  const ts = String(Math.floor(Date.now() / 1000));
  const hashOf = (val) =>
    `${ts}_${crypto.createHash('sha1').update(`${ts} ${val} ${origin}`, 'utf8').digest('hex')}`;
  const parts = [`SAPISIDHASH ${hashOf(sapisid)}`];
  const one = cookieMap.get('__Secure-1PAPISID');
  if (one) parts.push(`SAPISID1PHASH ${hashOf(one)}`);
  const three = cookieMap.get('__Secure-3PAPISID');
  if (three && three !== sapisid) parts.push(`SAPISID3PHASH ${hashOf(three)}`);
  return parts.join(' ');
}

/**
 * Lightweight keep-alive for 18-item non-DBSC sessions (without `*PSIDTS`).
 *
 * Calls `MakerSuiteService/GetAiStudioBenefitTier` on `clients6.google.com`
 * (never touching `accounts.google.com` and never sending `LSID`), keeping
 * `SIDCC` / `__Secure-1PSIDCC` / `__Secure-3PSIDCC` fresh during long idle
 * periods without ever upgrading an 18-item session into a 20-item PSIDTS one.
 */
async function refreshAiStudioSidcc(cookieMap, options = {}) {
  if (!cookieMap || cookieMap.size === 0) {
    return { ok: false, status: 0, updated: [], mode: 'sidcc_keepalive' };
  }
  const origin = String(options.origin || DEFAULT_AISTUDIO_ORIGIN).replace(/\/+$/, '');
  const authorization = buildSapisidAuthorization(cookieMap, origin);
  if (!authorization) {
    return { ok: false, status: 0, updated: [], skipped: 'missing_sapisid', mode: 'sidcc_keepalive' };
  }
  const fetchFn = options.fetchFn || fetchWithSystemProxyFallback;
  const userAgent =
    options.userAgent ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
  const hadPsidts =
    cookieMap.has('__Secure-1PSIDTS') || cookieMap.has('__Secure-3PSIDTS');

  try {
    const res = await fetchFn(BENEFIT_TIER_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json+protobuf',
        'x-user-agent': 'grpc-web-javascript/0.1',
        'x-goog-api-key': options.googleApiKey || DEFAULT_GOOGLE_API_KEY,
        'x-goog-authuser': String(options.authUser ?? 0),
        authorization,
        cookie: toCookieHeader(cookieMap, { includeAccountHost: false }),
        origin,
        referer: `${origin}/`,
        'user-agent': userAgent,
      },
      body: '[]',
      signal: AbortSignal.timeout(options.timeoutMs || 15000),
    });
    const setCookies =
      res.headers && typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
    const updated = applySetCookies(cookieMap, setCookies, {
      sourceHost: 'alkalimakersuite-pa.clients6.google.com',
      disallowNames: hadPsidts ? null : PSIDTS_COOKIE_NAMES,
    });
    let g1Tier = null;
    if (res.status === 200) {
      try {
        const arr = await res.json();
        const code = Array.isArray(arr) ? arr[0] : 0;
        if (code === 1) g1Tier = 'TIER1';
        else if (code === 2) g1Tier = 'TIER2';
        else if (code === 3) g1Tier = 'TIER0';
      } catch {}
    }
    return {
      ok: res.status === 200,
      status: res.status,
      updated,
      g1Tier,
      mode: 'sidcc_keepalive',
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      updated: [],
      error: err && err.message,
      mode: 'sidcc_keepalive',
    };
  }
}

module.exports = {
  rotateGoogleCookies,
  refreshAiStudioSidcc,
  applySetCookies,
  toCookieHeader,
  parseRotateCookiesPageToken,
  PSIDTS_COOKIE_NAMES,
};
