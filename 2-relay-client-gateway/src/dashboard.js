'use strict';

/**
 * Account Store & Local Web Dashboard for Relay Client Gateway
 *
 * Persistence:
 *   - When a storage directory is configured, every imported account is written
 *     as one JSON credential file (`cookies/acc_<hash>.json`, mode 0600) and
 *     automatically reloaded on startup.
 *   - Without a storage directory the store stays strictly in RAM.
 *
 * Security:
 *   - Dashboard API outputs only whitelisted, anonymized fields (`accountId`,
 *     `authUser`, `g1Tier`, `cookieCount`, `cookieNames`, `status`, `addedAt`,
 *     `requestsCount`), never exposing raw Cookie or Authorization strings.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { CookieStore } = require('./cookie-store');
const { fetchWithSystemProxyFallback } = require('./system-proxy');

const EXPIRED_ERROR_TEXT = 'AI Studio 会话已失效（需重新导出 Cookie）';

// Keep identity-probe UA consistent with relay-server and 3-waa-proof-server.
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

const MINIMAL_COOKIE_WHITELIST = new Set([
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
  'LSID',
  '__Host-1PLSID',
  '__Host-3PLSID',
  '__Host-GAPS',
  'ACCOUNT_CHOOSER',
]);

function parseCookieString(rawInput) {
  const map = new Map();
  if (!rawInput) return map;
  if (typeof rawInput === 'object' && !(rawInput instanceof Map)) {
    for (const [k, v] of Object.entries(rawInput)) {
      if (k && v) map.set(String(k).trim(), String(v).trim());
    }
    return map;
  }
  const str = String(rawInput)
    .replace(/^\s*cookie\s*:\s*/i, '')
    .trim();
  for (const part of str.split(/;\s*/)) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && v) map.set(k, v);
  }
  return map;
}

function extractMinimalCookies(rawInput) {
  const fullMap = parseCookieString(rawInput);
  const minMap = new Map();
  for (const [k, v] of fullMap.entries()) {
    if (MINIMAL_COOKIE_WHITELIST.has(k) && v) {
      minMap.set(k, v);
    }
  }
  const header = Array.from(minMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  return { map: minMap, header };
}

function currentQuotaBucket(now = Date.now()) {
  // Daily rollover at 15:00 UTC+8 (= 07:00 UTC)
  return new Date(now - 7 * 3600 * 1000).toISOString().slice(0, 10);
}

function computeSessionAnchor(cookieMap) {
  if (!cookieMap || typeof cookieMap.get !== 'function') return '';
  return (
    cookieMap.get('SAPISID') ||
    cookieMap.get('__Secure-3PAPISID') ||
    cookieMap.get('__Secure-1PAPISID') ||
    cookieMap.get('SID') ||
    cookieMap.get('__Secure-3PSID') ||
    ''
  );
}

function computeAccountId(cookieMap, authUser = 0) {
  const anchor =
    computeSessionAnchor(cookieMap) ||
    Array.from(cookieMap.values()).join(';');
  const digest = crypto
    .createHash('sha256')
    .update(`${anchor}|u=${Number(authUser || 0)}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `acc_${digest}`;
}

/**
 * Resolve one sub-account's Google identity (email + Gaia ID) from the AI Studio
 * shell HTML.  Google multi-login keeps a single `SID`/`SAPISID` session and
 * routes sub-accounts purely by the `/u/<n>/` path (and `X-Goog-AuthUser`), so
 * the same cookie string yields a different identity per index.
 * Returns `{ ok: true, email, gaiaId }`, or `{ ok: false }` when the index does
 * not exist (the page 302-redirects back to `/u/0/`).
 */
async function probeAccountIdentity(cookies, authUser, opts = {}) {
  const u = Number(authUser) || 0;
  const url = `https://aistudio.google.com/u/${u}/prompts/new_chat`;
  try {
    const res = await fetchWithSystemProxyFallback(url, {
      headers: {
        'user-agent': opts.userAgent || process.env.WAA_UA || DEFAULT_USER_AGENT,
        cookie: cookies,
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs || 12000),
    });
    if (res.status !== 200) {
      const location = res.headers.get('location') || '';
      // 302 back to `/u/0/` = this index does not exist in the session;
      // 302 to ServiceLogin / /welcome = the cookie itself is dead.
      const missing = /\/u\/0\//.test(location) && u !== 0;
      const dead = !missing && /ServiceLogin|\/welcome|accounts\.google\.com/.test(location);
      return { ok: false, status: res.status, authUser: u, location, missing, dead };
    }
    const html = await res.text();
    const email = (html.match(/"oPEP7c":"([^"]+)"/) || [])[1]
      || (html.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) || [])[0]
      || '';
    const gaiaId = (html.match(/"qDCSke":"(\d+)"/) || [])[1] || '';
    return { ok: true, status: 200, authUser: u, email, gaiaId };
  } catch (err) {
    return { ok: false, status: 0, authUser: u, error: err && err.message };
  }
}

/** Probe `u/0 … u/N` until the first index that does not exist. */
async function probeSessionAccounts(cookies, opts = {}) {
  const max = Math.max(1, Math.min(Number(opts.maxAccounts) || 8, 20));
  const out = [];
  for (let u = 0; u < max; u += 1) {
    const who = await probeAccountIdentity(cookies, u, opts);
    if (!who.ok) break;
    out.push(who);
  }
  return out;
}

function resolveModelAlias(modelInput, fallback = 'models/gemini-3.8-flash') {
  const raw = String(modelInput || '')
    .trim()
    .replace(/-(xhigh|high|medium|low|minimal)$/i, '');
  if (!raw) return fallback;
  const lower = raw.toLowerCase();
  if (
    lower === 'gemini-3.8-flash' ||
    lower === 'models/gemini-3.8-flash'
  ) {
    return 'models/gemini-3.8-flash';
  }
  if (
    lower === 'argon' ||
    lower === '4-argon' ||
    lower === 'gemini-4-argon' ||
    lower === 'models/gemini-4-argon'
  ) {
    return 'models/gemini-4-argon';
  }

  if (
    lower === 'carbon' ||
    lower === '4-carbon' ||
    lower === 'gemini-4-carbon' ||
    lower === 'models/gemini-4-carbon'
  ) {
    return 'models/gemini-4-carbon';
  }

  if (
    lower === 'neon' ||
    lower === '4-neon' ||
    lower === 'gemini-4-neon' ||
    lower === 'models/gemini-4-neon'
  ) {
    return 'models/gemini-4-neon';
  }

  if (
    lower === 'hydrogen' ||
    lower === '4-hydrogen' ||
    lower === 'gemini-4-hydrogen' ||
    lower === 'models/gemini-4-hydrogen'
  ) {
    return 'models/gemini-4-hydrogen';
  }
  return raw.startsWith('models/') ? raw : `models/${raw}`;
}

class RelayAccountStore {
  /**
   * @param {object} [options]
   * @param {string} [options.storageDir] Directory for per-account JSON credentials.
   *        When set, the directory is auto-created and all `*.json` files are
   *        loaded on startup; every add/remove is persisted back to disk.
   */
  constructor(options = {}) {
    this.accounts = new Map();
    this.rrIndex = 0;
    this.recentErrors = [];
    this.storageDir = null;
    this.cookieStore = null;
    this.loadedFiles = 0;
    if (options.storageDir) {
      this.cookieStore = new CookieStore(options.storageDir);
      this.storageDir = this.cookieStore.dir;
      this.loadedFiles = this.loadFromDisk();
    }
  }

  /** Restore every persisted credential file into the in-memory store. */
  loadFromDisk() {
    if (!this.cookieStore) return 0;
    const files = this.cookieStore.list();
    let loaded = 0;
    const migrateIds = new Set();
    this._loading = true;
    try {
      for (const { file, data, mtimeMs } of files) {
        try {
          const pub = this.addAccount(
            {
              cookies: data.cookies,
              authUser: data.authUser ?? 0,
              g1Tier: data.g1Tier || null,
            },
            data.authUser ?? 0,
            data.g1Tier || null,
            data.source || 'disk',
          );
          const restored = this.accounts.get(pub.accountId);
          if (restored) {
            const canonicalFile = this.cookieStore.fileFor(pub.accountId);
            if (path.resolve(file) !== path.resolve(canonicalFile)) {
              migrateIds.add(pub.accountId);
            } else {
              migrateIds.delete(pub.accountId);
            }
            restored.updatedAt =
              Number(data.updatedAt) || Number(mtimeMs) || restored.updatedAt;
            // Never synthesize `lastRotatedAt = now` when absent on disk, otherwise
            // startup skips RotateCookies for 7 minutes on unrotated credentials.
            restored.lastRotatedAt = data.lastRotatedAt ? Number(data.lastRotatedAt) : 0;
            if (data.email) restored.email = String(data.email);
            if (data.gaiaId) restored.gaiaId = String(data.gaiaId);
            if (data.disabled || data.status === 'disabled') {
              restored.disabled = true;
              restored.status = 'disabled';
            }
            if (data.expiredAt) {
              restored.expiredAt = Number(data.expiredAt) || Date.now();
              if (!restored.disabled) restored.status = 'error';
              restored.lastError = data.lastError || EXPIRED_ERROR_TEXT;
            } else {
              restored.expiredAt = null;
              if (!restored.disabled) restored.status = 'ready';
              restored.lastError = null;
            }
            const curBucket = currentQuotaBucket();
            if (data.dailyBucket === curBucket) {
              restored.dailyBucket = curBucket;
              restored.requestsCount = Math.max(
                Number(restored.requestsCount || 0),
                Number(data.requestsCount || 0),
              );
              if (data.dailyModelCounts && typeof data.dailyModelCounts === 'object') {
                restored.dailyModelCounts = {
                  ...(restored.dailyModelCounts || {}),
                  ...data.dailyModelCounts,
                };
              }
            } else if (!restored.dailyBucket || restored.dailyBucket !== curBucket) {
              restored.dailyBucket = curBucket;
              restored.requestsCount = 0;
              restored.dailyModelCounts = {};
            }
          }
          loaded += 1;
        } catch (err) {
          console.warn(`[relay] 跳过无效 Cookie 文件 ${file}: ${err.message}`);
        }
      }
    } finally {
      this._loading = false;
    }
    this.syncSiblingSessions();
    for (const id of migrateIds) {
      const entry = this.accounts.get(id);
      if (entry) this.persist(entry);
    }
    return loaded;
  }

  /**
   * Synchronize multi-login sibling accounts (`u/0, u/1, u/2, u/3`) that share
   * the same browser session (`SAPISID` / `SID`) so all siblings inherit the
   * most complete and most recently updated rolling cookies (`__Secure-*PSIDTS` / `SIDCC`).
   */
  syncSiblingSessions() {
    const groups = new Map();
    for (const entry of this.accounts.values()) {
      const min = extractMinimalCookies(entry.cookies);
      const anchor = computeSessionAnchor(min.map);
      if (!anchor) continue;
      if (!groups.has(anchor)) groups.set(anchor, []);
      groups.get(anchor).push({ entry, min });
    }
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      group.sort((a, b) => {
        const aHasTs = a.min.map.has('__Secure-1PSIDTS') || a.min.map.has('__Secure-3PSIDTS') ? 1 : 0;
        const bHasTs = b.min.map.has('__Secure-1PSIDTS') || b.min.map.has('__Secure-3PSIDTS') ? 1 : 0;
        if (bHasTs !== aHasTs) return bHasTs - aHasTs;
        return (Number(b.entry.updatedAt) || 0) - (Number(a.entry.updatedAt) || 0);
      });
      const bestMap = new Map();
      for (let i = group.length - 1; i >= 0; i -= 1) {
        for (const [k, v] of group[i].min.map.entries()) {
          if (v) bestMap.set(k, v);
        }
      }
      const bestHeader = Array.from(bestMap.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
      const bestNames = Array.from(bestMap.keys());
      for (const { entry } of group) {
        if (entry.cookies !== bestHeader) {
          entry.cookies = bestHeader;
          entry.cookieCount = bestMap.size;
          entry.cookieNames = bestNames;
          this.persist(entry);
        }
      }
    }
  }

  /** Persist a single account entry (no-op when persistence is disabled). */
  persist(entry) {
    if (!this.cookieStore || this._loading) return;
    try {
      this.cookieStore.save(entry);
    } catch (err) {
      console.warn(`[relay] Cookie 持久化失败 (${entry.accountId}): ${err.message}`);
    }
  }

  /**
   * Add or update an account in the Relay Client's in-memory store.
   * Accepts:
   *   - Tampermonkey JSON export (`{ cookies, authUser, g1Tier }`)
   *   - Raw Cookie string (`SID=...; SAPISID=...`)
   *   - Full cURL command snippet
   */
  addAccount(rawInput, authUser = 0, g1Tier = null, source = 'manual', identity = null) {
    let text = '';
    let jsonAuthUser = null;
    let jsonTier = null;

    if (rawInput && typeof rawInput === 'object' && typeof rawInput.cookies === 'string') {
      text = rawInput.cookies.trim();
      if (rawInput.authUser !== undefined && rawInput.authUser !== null) {
        jsonAuthUser = Number(rawInput.authUser);
      }
      if (rawInput.g1Tier) jsonTier = String(rawInput.g1Tier).trim().toUpperCase();
    } else {
      text = String(rawInput || '').trim();
    }

    // Unwrap nested JSON string (e.g., when Dashboard submits `{ cookies: "<Tampermonkey JSON>", authUser: 0 }`)
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.cookies === 'string') {
          text = parsed.cookies.trim();
          if (parsed.authUser !== undefined && parsed.authUser !== null) {
            jsonAuthUser = Number(parsed.authUser);
          }
          if (parsed.g1Tier) {
            jsonTier = String(parsed.g1Tier).trim().toUpperCase();
          }
        }
      } catch {}
    }

    const rawTextForHeaders =
      typeof rawInput === 'string'
        ? rawInput
        : rawInput && typeof rawInput.cookies === 'string'
          ? rawInput.cookies
          : text;

    const curlCookieMatch =
      text.match(/(?:-H|--header)\s+['"]cookie:\s*([^'"]+)['"]/i) ||
      text.match(/(?:-b|--cookie)\s+['"]([^'"]+)['"]/i);
    if (curlCookieMatch) {
      text = curlCookieMatch[1];
    }

    const authUserMatch = String(rawTextForHeaders || '').match(
      /(?:-H|--header)\s+['"]x-goog-authuser:\s*(\d+)['"]/i,
    );
    const tierHeaderMatch = String(rawTextForHeaders || '').match(
      /(?:-H|--header)\s+['"]x-aistudio-g1-tier:\s*(TIER\d+)['"]/i,
    );

    const resolvedAuthUser =
      jsonAuthUser !== null && !Number.isNaN(jsonAuthUser)
        ? jsonAuthUser
        : authUserMatch
          ? Number(authUserMatch[1])
          : Number(authUser ?? 0);

    const min = extractMinimalCookies(text);
    if (
      min.map.size === 0 ||
      (!min.map.has('SAPISID') && !min.map.has('__Secure-3PAPISID') && !min.map.has('SID'))
    ) {
      throw new Error('未检测到有效的 Google 核心鉴权 Cookie (需包含 SID / SAPISID / __Secure-1PSID)');
    }
    if (
      !min.map.has('__Secure-1PSID') &&
      !min.map.has('__Secure-3PSID') &&
      !min.map.has('HSID')
    ) {
      throw new Error(
        `仅检测到 ${min.map.size} 项非 HttpOnly Cookie，缺少 __Secure-1PSID / HSID / SSID（请在油猴设置开启 Cookie All 权限后重新抓取，切勿使用 document.cookie）`,
      );
    }

    let accountId = computeAccountId(min.map, resolvedAuthUser);
    const now = Date.now();
    // Identity-based overwrite: two browser windows logging into the SAME Google
    // account produce different `SAPISID` sessions (hence different accountId),
    // but the same Gaia ID / email.  Match on identity first so a re-import
    // overwrites the old cookies while inheriting the old counters.
    let matchedBy = null;
    if (identity && (identity.gaiaId || identity.email)) {
      for (const cand of this.accounts.values()) {
        if (identity.gaiaId && cand.gaiaId && cand.gaiaId === String(identity.gaiaId)) {
          matchedBy = cand;
          break;
        }
        if (
          !identity.gaiaId &&
          identity.email &&
          cand.email &&
          String(cand.email).toLowerCase() === String(identity.email).toLowerCase() &&
          Number(cand.authUser ?? 0) === Number(resolvedAuthUser ?? 0)
        ) {
          matchedBy = cand;
          break;
        }
      }
    }
    if (matchedBy) accountId = matchedBy.accountId;
    const existing = this.accounts.get(accountId);
    const resolvedTier =
      jsonTier ||
      (tierHeaderMatch ? tierHeaderMatch[1].toUpperCase() : null) ||
      (g1Tier ? String(g1Tier).trim().toUpperCase() : null) ||
      (existing && existing.g1Tier) ||
      'TIER0';
    const curBucket = currentQuotaBucket(now);
    const sameBucket = existing && existing.dailyBucket === curBucket;
    const anchor = computeSessionAnchor(min.map);
    if (!this._loading && anchor) {
      let newestSib = null;
      for (const sib of this.accounts.values()) {
        if (sib.accountId === accountId) continue;
        const sibMin = extractMinimalCookies(sib.cookies);
        if (computeSessionAnchor(sibMin.map) !== anchor) continue;
        for (const [k, v] of sibMin.map.entries()) {
          if (!min.map.has(k) && v) min.map.set(k, v);
        }
        if (
          (sibMin.map.has('__Secure-1PSIDTS') || sibMin.map.has('__Secure-3PSIDTS')) &&
          (!newestSib || (Number(sib.updatedAt) || 0) > (Number(newestSib.entry.updatedAt) || 0))
        ) {
          newestSib = { entry: sib, map: sibMin.map };
        }
      }
      if (newestSib && newestSib.entry.lastUsedAt > 0) {
        for (const k of ['__Secure-1PSIDTS', '__Secure-3PSIDTS', 'SIDCC', '__Secure-1PSIDCC', '__Secure-3PSIDCC']) {
          if (newestSib.map.has(k)) min.map.set(k, newestSib.map.get(k));
        }
      }
      min.header = Array.from(min.map.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }

    const entry = {
      accountId,
      authUser: resolvedAuthUser,
      email: (existing && existing.email) || (identity && identity.email) || null,
      gaiaId: (existing && existing.gaiaId) || (identity && identity.gaiaId) || null,
      sessionDead: false,
      overwrittenAt: matchedBy ? now : (existing && existing.overwrittenAt) || null,
      g1Tier: resolvedTier,
      cookies: min.header,
      cookieCount: min.map.size,
      cookieNames: Array.from(min.map.keys()),
      source: existing ? existing.source : source,
      disabled: existing ? Boolean(existing.disabled) : false,
      status: existing && existing.disabled ? 'disabled' : 'ready',
      addedAt: existing ? existing.addedAt : now,
      updatedAt: now,
      lastRotatedAt: 0,
      lastUsedAt: existing ? existing.lastUsedAt : 0,
      dailyBucket: curBucket,
      requestsCount: sameBucket ? existing.requestsCount || 0 : 0,
      dailyModelCounts: sameBucket && existing.dailyModelCounts ? { ...existing.dailyModelCounts } : {},
      lastError: null,
    };
    // Fold any stale duplicate of the same Google account into this entry.
    if (entry.gaiaId) {
      for (const [otherId, other] of Array.from(this.accounts.entries())) {
        if (otherId === accountId) continue;
        if (!other.gaiaId || other.gaiaId !== entry.gaiaId) continue;
        entry.requestsCount = (entry.requestsCount || 0) + (other.requestsCount || 0);
        if (other.dailyBucket === entry.dailyBucket && other.dailyModelCounts) {
          for (const [m, c] of Object.entries(other.dailyModelCounts)) {
            entry.dailyModelCounts[m] = (entry.dailyModelCounts[m] || 0) + Number(c || 0);
          }
        }
        entry.addedAt = Math.min(entry.addedAt || now, other.addedAt || now);
        this.accounts.delete(otherId);
        if (this.cookieStore) {
          try { this.cookieStore.remove(otherId); } catch {}
        }
      }
    }
    this.accounts.set(accountId, entry);
    this.persist(entry);
    return this.toPublicView(entry);
  }

  removeAccount(accountId) {
    const removed = this.accounts.delete(accountId);
    if (removed && this.cookieStore) {
      try {
        this.cookieStore.remove(accountId);
      } catch (err) {
        console.warn(`[relay] 删除 Cookie 文件失败 (${accountId}): ${err.message}`);
      }
    }
    return removed;
  }

  /**
   * Resolve (and persist) the Google identity of one stored account.
   * `email` / `gaiaId` come from the AI Studio shell page for `u/<authUser>`.
   */
  async identifyAccount(accountId, opts = {}) {
    const entry = this.accounts.get(accountId);
    if (!entry) return null;
    const who = await probeAccountIdentity(entry.cookies, entry.authUser, opts);
    if (who.ok) {
      entry.email = who.email || entry.email || null;
      entry.gaiaId = who.gaiaId || entry.gaiaId || null;
      entry.sessionDead = false;
      this.persist(entry);
    } else if (who.dead) {
      // 302 -> accounts.google.com/ServiceLogin: the stored cookie is dead.
      entry.sessionDead = true;
      this.persist(entry);
    }
    return { accountId, authUser: entry.authUser, ...who };
  }

  /**
   * Lazily fill `email` / `gaiaId` for accounts that already exist on disk.
   * Runs in the background (sequential, so Google is not hammered) and stops
   * after `limit` lookups or `deadlineMs`, whichever comes first.
   */
  async backfillIdentities(opts = {}) {
    const limit = Math.max(0, Number(opts.limit) || 40);
    const deadline = Date.now() + (Number(opts.deadlineMs) || 120000);
    let done = 0;
    let failed = 0;
    for (const entry of this.accounts.values()) {
      if (done + failed >= limit || Date.now() > deadline) break;
      if (entry.email) continue;
      const who = await probeAccountIdentity(entry.cookies, entry.authUser, opts);
      if (who.ok) {
        entry.email = who.email || null;
        entry.gaiaId = who.gaiaId || null;
        if (entry.email) {
          this.persist(entry);
          done += 1;
        } else {
          failed += 1;
        }
      } else {
        failed += 1;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return { filled: done, failed };
  }

  /**
   * Import one browser session that has several Google accounts signed in.
   *
   * Google multi-login shares `SID` / `SAPISID` / `*PSIDTS` across every account
   * in the session and separates them only by the `u/<n>` path (a.k.a. the
   * `X-Goog-AuthUser` header).  So a single cookie export can be expanded into
   * `u/0 … u/N` accounts, each enriched with its own email + Gaia ID.
   */
  /**
   * Probe a browser session WITHOUT writing anything, so the UI can show a
   * checkbox list (email + accountId) before the user commits the import.
   */
  async previewAccountsFromSession(rawInput, opts = {}) {
    const text = typeof rawInput === 'string' ? rawInput : String((rawInput && rawInput.cookies) || '');
    const min = extractMinimalCookies(text);
    if (min.map.size === 0) throw new Error('未检测到有效的 Google Cookie');
    const identities = opts.identities || (await probeSessionAccounts(min.header, opts));
    const byGaia = new Map();
    for (const e of this.accounts.values()) {
      if (e.gaiaId) byGaia.set(String(e.gaiaId), e);
    }
    return identities.map((who) => {
      const u = Number(who.authUser) || 0;
      const accountId = computeAccountId(min.map, u);
      const prev = (who.gaiaId && byGaia.get(String(who.gaiaId))) || this.accounts.get(accountId) || null;
      return {
        authUser: u,
        email: who.email || null,
        gaiaId: who.gaiaId || null,
        accountId: prev ? prev.accountId : accountId,
        alive: true,
        overwrite: Boolean(prev),
        prevRequests: prev ? Number(prev.requestsCount || 0) : 0,
        prevAddedAt: prev ? prev.addedAt : null,
      };
    });
  }

  async addAccountsFromSession(rawInput, opts = {}) {
    const text = typeof rawInput === 'string' ? rawInput : String((rawInput && rawInput.cookies) || '');
    const min = extractMinimalCookies(text);
    // The dashboard sends back the list it previewed (no `ok` flag); treat a
    // missing flag as alive, and only skip entries explicitly marked dead.
    const rawIdentities = (Array.isArray(opts.identities) && opts.identities.length)
      ? opts.identities
      : await probeSessionAccounts(min.header, opts);
    const identities = rawIdentities.map((w) => (w && w.ok === undefined ? { ...w, ok: true } : w));
    const only = Array.isArray(opts.onlyAuthUsers) && opts.onlyAuthUsers.length
      ? new Set(opts.onlyAuthUsers.map((n) => Number(n)))
      : null;
    const added = [];
    for (const who of identities) {
      if (!who || !who.ok) continue;
      const u = Number(who.authUser) || 0;
      if (only && !only.has(u)) continue;
      const pub = this.addAccount(
        { cookies: text, authUser: u, g1Tier: opts.g1Tier || null },
        u,
        opts.g1Tier || null,
        opts.source || 'manual',
        { email: who.email || null, gaiaId: who.gaiaId || null },
      );
      const entry = this.accounts.get(pub.accountId);
      if (entry) {
        if (who.email) entry.email = who.email;
        if (who.gaiaId) entry.gaiaId = who.gaiaId;
        entry.sessionDead = false;
        this.persist(entry);
      }
      added.push({ ...pub, email: (entry && entry.email) || who.email || null, gaiaId: (entry && entry.gaiaId) || who.gaiaId || null });
    }
    return { accounts: added, probed: identities.length, selected: added.length };
  }

  /**
   * Replace an account's cookies in place (and synchronize all multi-login
   * sibling accounts `u/0..u/N` that share the same `SAPISID` / `SID` session).
   * Used after a local `RotateCookies` refresh or a `Set-Cookie` update, so the
   * next request starts from the refreshed set instead of the stale one.
   */
  updateCookies(rawInput, authUser = 0, newCookies = '', options = {}) {
    const oldMin = extractMinimalCookies(rawInput);
    if (oldMin.map.size === 0) return null;
    const accountId = computeAccountId(oldMin.map, Number(authUser || 0));
    const min = extractMinimalCookies(newCookies);
    if (min.map.size === 0) return null;
    const anchor = computeSessionAnchor(min.map) || computeSessionAnchor(oldMin.map);
    const now = Date.now();
    const markRotated = Boolean(options && options.markRotated);
    let targetEntry = this.accounts.get(accountId) || null;
    for (const sib of this.accounts.values()) {
      const sibMin = extractMinimalCookies(sib.cookies);
      const isTarget = sib.accountId === accountId;
      const isSibling = Boolean(anchor && computeSessionAnchor(sibMin.map) === anchor);
      if (!isTarget && !isSibling) continue;
      const mergedMap = new Map([...sibMin.map, ...min.map]);
      const mergedHeader = Array.from(mergedMap.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
      sib.cookies = mergedHeader;
      sib.cookieCount = mergedMap.size;
      sib.cookieNames = Array.from(mergedMap.keys());
      sib.updatedAt = now;
      // Passive Set-Cookie updates from GenerateContent only touch SIDCC; they
      // must NOT advance `lastRotatedAt`, otherwise active usage starves RotateCookies!
      if (markRotated) {
        sib.lastRotatedAt = now;
      }
      if (sib.status === 'error' && String(sib.lastError || '').includes('401')) {
        sib.status = 'ready';
        sib.lastError = null;
      }
      this.persist(sib);
      if (isTarget) targetEntry = sib;
    }
    return targetEntry ? this.toPublicView(targetEntry) : null;
  }

  setDisabled(accountId, disabled) {
    const entry = this.accounts.get(accountId);
    if (!entry) return null;
    entry.disabled = Boolean(disabled);
    if (entry.disabled) {
      entry.status = 'disabled';
    } else {
      entry.status = entry.expiredAt ? 'error' : 'ready';
    }
    entry.updatedAt = Date.now();
    this.persist(entry);
    return this.toPublicView(entry);
  }

  recordError(info = {}) {
    const entry = info.accountId ? this.accounts.get(info.accountId) : null;
    const item = {
      ts: Date.now(),
      accountId: info.accountId || null,
      email: info.email || (entry && entry.email) || null,
      authUser: info.authUser != null ? info.authUser : (entry ? entry.authUser : null),
      model: info.model || null,
      status: info.status != null ? Number(info.status) : null,
      source: info.source || 'request',
      message: String(info.message || '未知错误').slice(0, 800),
    };
    this.recentErrors.unshift(item);
    if (this.recentErrors.length > 50) this.recentErrors.length = 50;
    if (entry) {
      entry.lastError = item.message;
    }
    return item;
  }

  getRecentErrors(limit = 30) {
    return this.recentErrors.slice(0, Math.max(1, Math.min(50, Number(limit) || 30)));
  }

  countReady() {
    let count = 0;
    for (const account of this.accounts.values()) {
      if (account.status === 'ready' && !account.disabled) count += 1;
    }
    return count;
  }

  pickAccount() {
    return this.pickAccountExcluding();
  }

  /**
   * Round-robin pick among ready accounts, skipping any id already tried by
   * the current request (used for automatic failover).
   */
  pickAccountExcluding(excludedIds = null) {
    const list = Array.from(this.accounts.values()).filter((a) => a.status === 'ready' && !a.disabled);
    if (list.length === 0) return null;
    const excluded = excludedIds instanceof Set ? excludedIds : new Set(excludedIds || []);
    for (let i = 0; i < list.length; i += 1) {
      const idx = (this.rrIndex + i) % list.length;
      const candidate = list[idx];
      if (excluded.has(candidate.accountId)) continue;
      this.rrIndex = (idx + 1) % list.length;
      candidate.lastUsedAt = Date.now();
      return candidate;
    }
    return null;
  }

  _ensureDailyBucket(entry) {
    const curBucket = currentQuotaBucket();
    if (entry.dailyBucket !== curBucket) {
      entry.dailyBucket = curBucket;
      entry.requestsCount = 0;
      entry.dailyModelCounts = {};
      this.persist(entry);
    } else if (!entry.dailyModelCounts || typeof entry.dailyModelCounts !== 'object') {
      entry.dailyModelCounts = {};
    }
  }

  recordModelUsage(accountId, model) {
    const entry = this.accounts.get(accountId);
    if (!entry) return;
    this._ensureDailyBucket(entry);
    const cleanModel = String(model || '')
      .trim()
      .replace(/^models\//i, '')
      .replace(/-(xhigh|high|medium|low|minimal)$/i, '');
    entry.lastUsedAt = Date.now();
    entry.requestsCount = (entry.requestsCount || 0) + 1;
    if (cleanModel) {
      entry.dailyModelCounts[cleanModel] = (entry.dailyModelCounts[cleanModel] || 0) + 1;
    }
    this.persist(entry);
  }

  toPublicView(entry) {
    this._ensureDailyBucket(entry);
    const topModels = Object.entries(entry.dailyModelCounts || {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([model, count]) => ({ model, count }));
    return {
      accountId: entry.accountId,
      authUser: entry.authUser,
      email: entry.email || null,
      gaiaId: entry.gaiaId || null,
      sessionDead: Boolean(entry.sessionDead),
      overwrittenAt: entry.overwrittenAt || null,
      g1Tier: entry.g1Tier || 'TIER0',
      cookieCount: entry.cookieCount,
      cookieNames: entry.cookieNames,
      source: entry.source,
      status: entry.status,
      disabled: Boolean(entry.disabled),
      addedAt: entry.addedAt,
      updatedAt: entry.updatedAt,
      lastUsedAt: entry.lastUsedAt,
      dailyBucket: entry.dailyBucket,
      requestsCount: entry.requestsCount || 0,
      topModels,
      lastError: entry.lastError,
    };
  }

  listPublic() {
    return Array.from(this.accounts.values()).map((e) => this.toPublicView(e));
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderLoginHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>登录 // WAA RELAY GATEWAY</title>
<style>
  :root {
    --bg: #fafafa;
    --surface: #ffffff;
    --surface-sub: #f4f4f5;
    --fg: #09090b;
    --muted: #71717a;
    --border: #e4e4e7;
    --border-strong: #18181b;
    --grid-line: rgba(9, 9, 11, 0.04);
    --danger: #dc2626;
    --danger-bg: rgba(220, 38, 38, 0.06);
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #09090b;
      --surface: #111113;
      --surface-sub: #18181b;
      --fg: #f4f4f5;
      --muted: #a1a1aa;
      --border: #27272a;
      --border-strong: #e4e4e7;
      --grid-line: rgba(244, 244, 245, 0.035);
      --danger: #f87171;
      --danger-bg: rgba(248, 113, 113, 0.08);
    }
  }
  :root[data-theme="dark"] {
    --bg: #09090b;
    --surface: #111113;
    --surface-sub: #18181b;
    --fg: #f4f4f5;
    --muted: #a1a1aa;
    --border: #27272a;
    --border-strong: #e4e4e7;
    --grid-line: rgba(244, 244, 245, 0.035);
    --danger: #f87171;
    --danger-bg: rgba(248, 113, 113, 0.08);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background-color: var(--bg);
    background-image:
      linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
      linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
    background-size: 28px 28px;
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .login-card {
    position: relative;
    background: var(--surface);
    border: 1px solid var(--border);
    padding: 36px 32px;
    max-width: 440px;
    width: 100%;
  }
  .login-card::before, .login-card::after {
    content: "";
    position: absolute;
    width: 10px;
    height: 10px;
    pointer-events: none;
  }
  .login-card::before { top: -1px; left: -1px; border-top: 2px solid var(--border-strong); border-left: 2px solid var(--border-strong); }
  .login-card::after { bottom: -1px; right: -1px; border-bottom: 2px solid var(--border-strong); border-right: 2px solid var(--border-strong); }
  .top-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; }
  .poly-line { width: 88px; height: 24px; stroke: var(--fg); fill: none; stroke-width: 1.5; }
  .theme-toggle {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--fg);
    padding: 4px 10px;
    font-family: ui-monospace, monospace;
    font-size: 11px;
    cursor: pointer;
  }
  h1 { margin: 0 0 8px 0; font-size: 20px; font-weight: 700; letter-spacing: -0.03em; font-family: ui-monospace, monospace; }
  p { color: var(--muted); font-size: 13px; line-height: 1.6; margin: 0 0 22px 0; }
  input[type="password"] {
    width: 100%;
    background: var(--surface-sub);
    border: 1px solid var(--border);
    color: var(--fg);
    padding: 11px 12px;
    font-size: 13px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    outline: none;
    margin-bottom: 12px;
  }
  input[type="password"]:focus { border-color: var(--border-strong); }
  .login-btn {
    width: 100%;
    padding: 11px 18px;
    background: var(--fg);
    color: var(--bg);
    border: 1px solid var(--border-strong);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-weight: 600;
    font-size: 13px;
    cursor: pointer;
    transition: opacity 0.12s;
  }
  .login-btn:hover { opacity: 0.86; }
  .err-msg {
    display: none;
    margin-bottom: 12px;
    padding: 8px 10px;
    font-size: 12px;
    font-family: ui-monospace, monospace;
    color: var(--danger);
    border: 1px solid var(--danger);
    background: var(--danger-bg);
  }
</style>
</head>
<body>
  <div class="login-card">
    <div class="top-row">
      <svg class="poly-line" viewBox="0 0 88 24">
        <polyline points="2,18 18,18 26,5 38,20 50,9 62,15 72,4 86,4"/>
      </svg>
      <button class="theme-toggle" onclick="toggleTheme()">◐ 主题</button>
    </div>
    <h1>WAA // RELAY GATEWAY</h1>
    <p>请输入网关 API Key（登录密码）以访问 Cookie 凭证管理面板。<br>下游 OpenAI / Gemini 接口调用不受影响。</p>
    <div id="login-err" class="err-msg"></div>
    <form onsubmit="submitLogin(event)">
      <input type="password" id="login-key" placeholder="输入 RELAY_API_KEY..." autocomplete="current-password" autofocus>
      <button type="submit" class="login-btn" id="login-btn">验证并进入面板 →</button>
    </form>
  </div>
<script>
(function initTheme() {
  const saved = localStorage.getItem('aispg_theme');
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.setAttribute('data-theme', saved);
  }
})();
function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme');
  const isDark = cur ? cur === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  const next = isDark ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('aispg_theme', next);
}
async function submitLogin(e) {
  e.preventDefault();
  const key = document.getElementById('login-key').value.trim();
  const errEl = document.getElementById('login-err');
  const btn = document.getElementById('login-btn');
  if (!key) {
    errEl.style.display = 'block';
    errEl.textContent = '请输入 API Key';
    return;
  }
  errEl.style.display = 'none';
  btn.disabled = true;
  btn.textContent = '验证中...';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: key })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      errEl.style.display = 'block';
      errEl.textContent = data.error || 'API Key 错误';
      btn.disabled = false;
      btn.textContent = '验证并进入面板 →';
      return;
    }
    window.location.reload();
  } catch (err) {
    errEl.style.display = 'block';
    errEl.textContent = '网络请求失败: ' + err.message;
    btn.disabled = false;
    btn.textContent = '验证并进入面板 →';
  }
}
</script>
</body>
</html>`;
}

function renderDashboardHtml({
  apiKey,
  defaultModel = 'gemini-3.8-flash',
  user = null,
  publicBaseUrl = '',
  stats24h = null,
}) {
  const cleanPublicBase = String(publicBaseUrl || '').replace(/\/+$/, '');
  const userName = user ? escapeHtml(user.globalName || user.username || user.discordId) : '';
  const initMints24h =
    stats24h && stats24h.mints24h != null ? Number(stats24h.mints24h).toLocaleString() : '—';
  const initHotCookies24h =
    stats24h && stats24h.hotCookies24h != null
      ? Number(stats24h.hotCookies24h).toLocaleString()
      : '—';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>${user ? 'AISPG // 专属中转网关' : 'WAA RELAY // 本地中转网关'}</title>
<style>
  :root {
    --bg: #fafafa;
    --surface: #ffffff;
    --surface-sub: #f4f4f5;
    --fg: #09090b;
    --muted: #71717a;
    --border: #e4e4e7;
    --border-strong: #18181b;
    --grid-line: rgba(9, 9, 11, 0.04);
    --danger: #dc2626;
    --danger-bg: rgba(220, 38, 38, 0.06);
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: #09090b;
      --surface: #111113;
      --surface-sub: #18181b;
      --fg: #f4f4f5;
      --muted: #a1a1aa;
      --border: #27272a;
      --border-strong: #e4e4e7;
      --grid-line: rgba(244, 244, 245, 0.035);
      --danger: #f87171;
      --danger-bg: rgba(248, 113, 113, 0.08);
    }
  }
  :root[data-theme="dark"] {
    --bg: #09090b;
    --surface: #111113;
    --surface-sub: #18181b;
    --fg: #f4f4f5;
    --muted: #a1a1aa;
    --border: #27272a;
    --border-strong: #e4e4e7;
    --grid-line: rgba(244, 244, 245, 0.035);
    --danger: #f87171;
    --danger-bg: rgba(248, 113, 113, 0.08);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 28px 16px 48px;
    background-color: var(--bg);
    background-image:
      linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
      linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
    background-size: 28px 28px;
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .container { max-width: 1020px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }
  .card {
    position: relative;
    background: var(--surface);
    border: 1px solid var(--border);
    padding: 22px;
  }
  .card::before, .card::after {
    content: "";
    position: absolute;
    width: 8px;
    height: 8px;
    border-color: var(--border-strong);
    pointer-events: none;
  }
  .card::before { top: -1px; left: -1px; border-top: 2px solid var(--border-strong); border-left: 2px solid var(--border-strong); }
  .card::after { bottom: -1px; right: -1px; border-bottom: 2px solid var(--border-strong); border-right: 2px solid var(--border-strong); }
  h1, h2 { margin: 0; font-weight: 600; letter-spacing: -0.02em; }
  .top-bar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; padding-bottom: 16px; border-bottom: 1px solid var(--border); margin-bottom: 18px; }
  .brand { display: flex; align-items: center; gap: 12px; }
  .brand-title { font-size: 18px; font-weight: 700; letter-spacing: -0.03em; line-height: 1.2; }
  .brand-sub { font-size: 11px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; line-height: 1.4; margin-top: 3px; }
  .poly-icon { width: 72px; height: 20px; stroke: var(--fg); fill: none; stroke-width: 1.5; stroke-linecap: square; stroke-linejoin: miter; }
  h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--fg); border-bottom: 1px solid var(--border); padding-bottom: 12px; margin-bottom: 16px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    font-weight: 500;
    border: 1px solid var(--border);
    background: var(--surface-sub);
    color: var(--fg);
  }
  .pill.green { border-color: var(--border-strong); font-weight: 600; }
  .pill.amber { border-style: dashed; color: var(--muted); }
  .pill.gray { color: var(--muted); }
  .pill.err { border-color: var(--danger); color: var(--danger); background: var(--danger-bg); }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
  .stat-box {
    position: relative;
    background: var(--surface-sub);
    border: 1px solid var(--border);
    padding: 14px 16px;
    overflow: hidden;
  }
  .stat-poly { position: absolute; right: 10px; bottom: 8px; width: 64px; height: 22px; stroke: var(--muted); opacity: 0.35; fill: none; stroke-width: 1.25; }
  .stat-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-family: ui-monospace, monospace; }
  .stat-val { font-size: 22px; font-weight: 700; margin-top: 6px; font-family: ui-monospace, monospace; letter-spacing: -0.03em; }
  .stat-sub { font-size: 12px; color: var(--muted); margin-top: 4px; word-break: break-all; }
  .kv-row { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }
  .kv-label { width: 140px; font-size: 12px; font-family: ui-monospace, monospace; text-transform: uppercase; color: var(--muted); flex-shrink: 0; }
  .kv-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  code.box {
    background: var(--surface-sub);
    border: 1px solid var(--border);
    padding: 8px 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12.5px;
    color: var(--fg);
    word-break: break-all;
    flex: 1;
    min-width: 180px;
  }
  button, a.btn {
    padding: 7px 14px;
    border: 1px solid var(--border-strong);
    background: var(--fg);
    color: var(--bg);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-weight: 600;
    font-size: 12px;
    cursor: pointer;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    transition: all 0.12s ease;
  }
  button:hover, a.btn:hover { opacity: 0.85; }
  button.secondary, a.btn.secondary {
    background: transparent;
    color: var(--fg);
    border: 1px solid var(--border);
  }
  button.secondary:hover, a.btn.secondary:hover {
    border-color: var(--border-strong);
    background: var(--surface-sub);
  }
  button.danger {
    background: transparent;
    color: var(--danger);
    border: 1px solid var(--border);
    padding: 4px 10px;
    font-size: 11.5px;
  }
  button.danger:hover {
    border-color: var(--danger);
    background: var(--danger-bg);
  }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 11px 12px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-family: ui-monospace, monospace; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600; background: var(--surface-sub); }
  td { font-family: ui-monospace, monospace; font-size: 12.5px; }
  textarea, input[type="number"], input[type="text"], select {
    width: 100%;
    background: var(--surface-sub);
    border: 1px solid var(--border);
    color: var(--fg);
    padding: 8px 11px;
    font-size: 12.5px;
    font-family: ui-monospace, monospace;
    outline: none;
  }
  textarea:focus, input[type="number"]:focus, input[type="text"]:focus, select:focus { border-color: var(--border-strong); }
  .import-bar { display: flex; gap: 10px; margin-top: 10px; align-items: center; flex-wrap: wrap; }
  /* model catalog & template panel */
  .model-tpl-panel {
    background: var(--surface-sub);
    border: 1px solid var(--border);
    padding: 14px 16px;
    margin-bottom: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .tpl-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; font-size: 12.5px; }
  .tpl-label { font-size: 11px; font-family: ui-monospace, monospace; text-transform: uppercase; color: var(--muted); min-width: 78px; flex-shrink: 0; }
  .chk-inline { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-size: 12px; font-family: ui-monospace, monospace; user-select: none; }
  .chk-inline input { width: auto; margin: 0; cursor: pointer; }
  .lvl-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    font-size: 11px;
    font-family: ui-monospace, monospace;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
    cursor: pointer;
    user-select: none;
    transition: all 0.1s ease;
  }
  .lvl-chip input { width: auto; margin: 0; cursor: pointer; }
  .lvl-chip.supported { border-color: var(--border-strong); color: var(--fg); }
  .lvl-chip.unsupported { border-style: dashed; opacity: 0.65; }
  .lvl-chip.checked { background: var(--fg); color: var(--bg); border-color: var(--fg); opacity: 1; }
  .lvl-chip.checked input { accent-color: var(--bg); }
  .lvl-dot { width: 5px; height: 5px; background: currentColor; border-radius: 50%; display: inline-block; opacity: 0.85; }
  .model-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
  .model-toolbar input[type="text"] { width: 220px; padding: 6px 10px; font-size: 12px; }
  .cat-btn {
    padding: 4px 10px;
    font-size: 11.5px;
    background: transparent;
    color: var(--muted);
    border: 1px solid var(--border);
    font-weight: 500;
  }
  .cat-btn.active { background: var(--fg); color: var(--bg); border-color: var(--fg); font-weight: 600; }
  .model-table-wrap { max-height: 520px; overflow-y: auto; border: 1px solid var(--border); }
  .model-table-wrap table th { position: sticky; top: 0; z-index: 2; }
  .model-table-wrap tr.model-disabled { opacity: 0.6; }
  .model-table-wrap tr.model-disabled:hover { opacity: 0.92; }
  .model-name-cell { display: flex; flex-direction: column; gap: 3px; }
  .model-meta-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; color: var(--muted); }
  .lvl-group { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
  .preview-box {
    margin-top: 12px;
    background: var(--surface-sub);
    border: 1px solid var(--border);
    padding: 10px 12px;
    font-family: ui-monospace, monospace;
    font-size: 12px;
  }
  .preview-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; font-size: 11px; color: var(--muted); text-transform: uppercase; }
  .preview-text { word-break: break-all; line-height: 1.6; max-height: 140px; overflow-y: auto; color: var(--fg); }
  pre {
    background: var(--surface-sub);
    border: 1px solid var(--border);
    padding: 14px;
    overflow-x: auto;
    font-family: ui-monospace, monospace;
    font-size: 12px;
    color: var(--fg);
    margin: 12px 0 0 0;
  }
  @media (max-width: 720px) {
    body { padding: 14px 10px 36px; }
    .card { padding: 16px 14px; }
    .grid { grid-template-columns: 1fr; gap: 10px; }
    .kv-row { flex-direction: column; align-items: stretch; gap: 6px; }
    .kv-label { width: auto; }
    .kv-actions { width: 100%; }
    .kv-actions button { flex: 1; }
    code.box { width: 100%; min-width: 0; }
    .import-bar { flex-direction: column; align-items: stretch; }
    .import-bar input[type="number"] { width: 100% !important; }
    .import-bar button { width: 100%; padding: 10px; }
    .model-toolbar input[type="text"] { width: 100%; }
    table, thead, tbody, th, td, tr { display: block; }
    thead tr { display: none; }
    tbody tr {
      border: 1px solid var(--border);
      background: var(--surface-sub);
      margin-bottom: 10px;
      padding: 10px 12px;
    }
    td {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 6px 0;
      border-bottom: 1px dashed var(--border);
      text-align: right;
      gap: 8px;
      flex-wrap: wrap;
    }
    td:last-child { border-bottom: none; padding-top: 10px; justify-content: flex-end; }
    td::before {
      content: attr(data-label);
      font-size: 11px;
      color: var(--muted);
      text-transform: uppercase;
      text-align: left;
    }
  }
  /* import picker */
  #import-modal {
    display: none;
    position: fixed;
    inset: 0;
    background: rgba(0,0,0,.45);
    z-index: 999;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  #import-modal .modal-card {
    background: var(--surface);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 12px;
    width: min(640px, 100%);
    max-height: 80vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  #import-modal .modal-head { padding: 14px 16px 8px; font-size: 13px; border-bottom: 1px solid var(--border); background: var(--surface); }
  #import-modal .modal-body { background: var(--surface); }
  #import-modal .modal-foot { background: var(--surface-sub); }
  #import-modal .import-row:hover { background: var(--surface-sub); }
  #import-modal code { color: var(--fg); }
  #import-modal .modal-body { padding: 8px 16px; overflow-y: auto; flex: 1; }
  #import-modal .modal-foot { padding: 10px 16px 14px; display: flex; gap: 8px; justify-content: flex-end; border-top: 1px solid var(--border); flex-wrap: wrap; }
  .import-row { display: flex; align-items: center; gap: 10px; padding: 8px 4px; border-bottom: 1px dashed var(--border); cursor: pointer; font-size: 12.5px; }
  .import-row:last-child { border-bottom: none; }
  .import-row input { width: auto; margin: 0; }
  .import-mail { font-weight: 600; }
  .import-meta { color: var(--muted); font-size: 11.5px; margin-left: auto; text-align: right; }
  .import-meta em { color: #b26a00; font-style: normal; }
  /* model picker modal (matches #import-modal) */
  #model-picker-modal {
    display: none;
    position: fixed;
    inset: 0;
    background: rgba(0,0,0,.45);
    z-index: 1000;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  #model-picker-modal .modal-card {
    background: var(--surface);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 12px;
    width: min(760px, 100%);
    max-height: 84vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  #model-picker-modal .modal-head { padding: 14px 16px 10px; font-size: 13px; border-bottom: 1px solid var(--border); background: var(--surface); }
  #model-picker-modal .modal-tools { padding: 10px 16px; border-bottom: 1px solid var(--border); background: var(--surface-sub); display: flex; flex-direction: column; gap: 8px; }
  #model-picker-modal .modal-body { padding: 6px 16px; overflow-y: auto; flex: 1; background: var(--surface); }
  #model-picker-modal .modal-foot { padding: 10px 16px 14px; display: flex; gap: 8px; align-items: center; justify-content: flex-end; border-top: 1px solid var(--border); flex-wrap: wrap; background: var(--surface-sub); }
  #model-picker-modal .import-row:hover { background: var(--surface-sub); }
  .picker-row-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
  .picker-row-sub { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; color: var(--muted); }
</style>
</head>
<body>
<div class="container">
  <div class="card">
    <div class="top-bar">
      <div class="brand">
        <svg class="poly-icon" viewBox="0 0 72 20"><polyline points="2,16 14,16 22,4 32,17 42,8 52,13 60,3 70,3"/></svg>
        <div>
          <div class="brand-title">${user ? 'AISPG // GATEWAY' : 'WAA // RELAY GATEWAY'}</div>
          ${stats24h ? `<div class="brand-sub">
            <div>近24h签名总次数：<span id="stat-mints-24h">${initMints24h}</span></div>
            <div>近1h热池cookie数：<span id="stat-hot-cookies-24h">${initHotCookies24h}</span></div>
          </div>` : ''}
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        ${userName ? `<span class="pill gray">@${userName}</span>` : ''}
        <span id="overall-badge" class="pill amber">检测中...</span>
        <button class="secondary" onclick="toggleTheme()" style="padding:4px 10px;">◐ 主题</button>
        <a class="btn secondary" href="${user ? '/auth/logout' : '/logout'}" style="padding:4px 10px;">退出</a>
      </div>
    </div>
    <div class="grid">
      <div class="stat-box">
        <div class="stat-label">ACCOUNTS // 已加载账号</div>
        <div class="stat-val" id="stat-accounts">0</div>
        <svg class="stat-poly" viewBox="0 0 64 22"><polyline points="2,18 18,14 30,17 44,6 62,4"/></svg>
      </div>
      <div class="stat-box">
        <div class="stat-label" id="stat-pool-label">POOL // 当前账号池状态</div>
        <div class="stat-val" id="stat-pool">—</div>
        <div class="stat-sub" id="stat-pool-sub">未连接签名服务</div>
        <svg class="stat-poly" viewBox="0 0 64 22"><polyline points="2,16 16,8 28,14 46,4 62,10"/></svg>
      </div>
      <div class="stat-box">
        <div class="stat-label">STORAGE // Cookie 持久化</div>
        <div class="stat-val" id="stat-persist" style="font-size:15px;">—</div>
        <div class="stat-sub" id="stat-persist-sub"></div>
        <svg class="stat-poly" viewBox="0 0 64 22"><polyline points="2,12 20,12 28,5 38,18 48,12 62,12"/></svg>
      </div>
    </div>
  </div>

  <div class="card">
    <h2>
      <span>01 // 导入 Cookie 凭证</span>
      <button class="secondary" onclick="refreshStatus()">↻ 刷新状态</button>
    </h2>
    <div style="margin-bottom:16px;">
      <div style="font-size:12px;color:var(--muted);margin-bottom:8px;">粘贴油猴脚本导出的 JSON、原始 Cookie 字符串或 cURL 命令：</div>
      <textarea id="manual-cookie" rows="3" placeholder='{"ok":true,"authUser":0,"g1Tier":"TIER1","cookies":"..."} 或 SID=...; SAPISID=...'></textarea>
      <div class="import-bar">
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);cursor:pointer;">
          <input type="checkbox" id="auto-authuser" checked style="width:auto;margin:0;">
          自动探测同会话多账号 (u/0…u/N)
        </label>
        <button id="import-btn" onclick="submitManualCookie()">+ 导入并保存</button>
      </div>
    </div>

    <div style="display:flex;justify-content:flex-end;margin-bottom:10px;">
      <button class="secondary" onclick="identifyAll()" id="identify-btn" style="padding:5px 12px;font-size:12px;">🔎 补全谷歌账号</button>
    </div>

    <div>
      <table>
        <thead>
          <tr>
            <th>账号 ID</th>
            <th>谷歌账号</th>
            <th>等级 (Tier)</th>
            <th>AuthUser</th>
            <th>Cookie 数</th>
            <th>池状态</th>
            <th>当日调用 (UTC+8 15:00 刷新)</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody id="accounts-tbody">
          <tr><td colspan="8" style="text-align:center;color:var(--muted);justify-content:center;">暂无账号，请先导入 Cookie</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <div id="import-modal">
    <div class="modal-card">
      <div class="modal-head">
        <div style="font-weight:600;margin-bottom:4px;">选择要导入的账号</div>
        <div id="import-summary" style="color:var(--muted);font-size:12px;"></div>
      </div>
      <div class="modal-body" id="import-list"></div>
      <div class="modal-foot">
        <button class="secondary" onclick="toggleAllImports(true)">全选</button>
        <button class="secondary" onclick="toggleAllImports(false)">全不选</button>
        <button class="secondary" onclick="closeImportPicker()">取消</button>
        <button onclick="confirmImport()">确认导入</button>
      </div>
    </div>
  </div>

  <div class="card">
    <h2>02 // 专属 OpenAI & Gemini 兼容接口</h2>
    <div class="kv-row">
      <span class="kv-label">OpenAI Base:</span>
      <code class="box" id="oai-base-url">${cleanPublicBase}/v1</code>
    </div>
    <div class="kv-row">
      <span class="kv-label">Gemini Base:</span>
      <code class="box" id="gemini-base-url">${cleanPublicBase}/v1beta</code>
    </div>
    <div class="kv-row">
      <span class="kv-label">${user ? '专属 API Key:' : 'API Key:'}</span>
      <code class="box" id="oai-api-key">${escapeHtml(apiKey)}</code>
      <div class="kv-actions">
        <button class="secondary" onclick="copyApiKey()">复制 Key</button>
        ${user ? '<button class="secondary" onclick="regenerateApiKey()">刷新 Key</button>' : ''}
      </div>
    </div>
    <div class="kv-row">
      <span class="kv-label">Models:</span>
      <code class="box" id="models-summary-box">尚未获取上游模型列表，请先导入 Cookie 后在下方点击「从上游获取模型」</code>
      <div class="kv-actions">
        <button class="secondary" onclick="copyModelSummary()">复制清单</button>
      </div>
    </div>
    <pre id="curl-example"></pre>
  </div>

  <div class="card">
    <h2>
      <span>03 // 模型列表与模板配置</span>
      <span style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span class="pill gray" id="models-stat-pill">未拉取</span>
        <span class="pill gray" id="models-save-pill" style="display:none;"></span>
        <select id="models-fetch-account" style="width:auto;min-width:140px;padding:4px 8px;font-size:11.5px;">
          <option value="">自动选择账号</option>
        </select>
        <button id="models-refresh-btn" onclick="openModelPicker()" style="padding:5px 12px;font-size:12px;">🔄 获取并选择模型</button>
      </span>
    </h2>

    <div class="model-tpl-panel">
      <div class="tpl-row">
        <span class="tpl-label">包装模板</span>
        <label class="chk-inline">
          <input type="checkbox" id="tpl-anticensor-enabled" onchange="onTemplateFieldChange()">
          默认启用防外审截断前缀
        </label>
        <input type="text" id="tpl-anticensor-prefix" value="防外审截断-" style="width:140px;padding:4px 8px;font-size:12px;" placeholder="前缀如 防外审截断-" onchange="onTemplateFieldChange()">
        <label class="chk-inline">
          <input type="checkbox" id="tpl-include-base" onchange="onTemplateFieldChange()">
          默认包含基础模型名
        </label>
      </div>
      <div class="tpl-row">
        <span class="tpl-label">思考模板</span>
        <div class="lvl-group" id="tpl-levels-group"></div>
        <span style="font-size:11px;color:var(--muted);">（实线边框表示上游返回的原生支持等级，虚线仍可手动强制勾选）</span>
      </div>
      <div class="tpl-row" style="gap:6px;">
        <span class="tpl-label">快捷操作</span>
        <button class="secondary" onclick="applyModelPreset('enabled')" style="padding:4px 10px;font-size:11.5px;">应用模板到已启用</button>
        <button class="secondary" onclick="applyModelPreset('recommended')" style="padding:4px 10px;font-size:11.5px;">推荐（文本+生图）</button>
        <button class="secondary" onclick="applyModelPreset('text')" style="padding:4px 10px;font-size:11.5px;">全选文本</button>
        <button class="secondary" onclick="applyModelPreset('image')" style="padding:4px 10px;font-size:11.5px;">全选生图</button>
        <button class="secondary" onclick="applyModelPreset('all_with_supported')" style="padding:4px 10px;font-size:11.5px;">全选可生成</button>
        <button class="secondary" onclick="applyModelPreset('clear')" style="padding:4px 10px;font-size:11.5px;">清空启用</button>
      </div>
    </div>

    <div class="model-toolbar">
      <input type="text" id="model-search-input" placeholder="搜索模型 ID 或名称…" oninput="renderModelTable()">
      <div id="model-cat-tabs" style="display:flex;gap:6px;flex-wrap:wrap;"></div>
    </div>

    <div class="model-table-wrap">
      <table>
        <thead>
          <tr>
            <th style="width:46px;">启用</th>
            <th>模型 ID / 上游信息</th>
            <th style="width:68px;">基础名</th>
            <th style="width:90px;">防外审截断</th>
            <th>思考强度模板</th>
            <th style="width:60px;">展开数</th>
            <th style="width:64px;">操作</th>
          </tr>
        </thead>
        <tbody id="models-tbody">
          <tr><td colspan="7" style="text-align:center;color:var(--muted);justify-content:center;">尚未添加模型，请先导入 Cookie 后点击「🔄 获取并选择模型」勾选要添加的模型</td></tr>
        </tbody>
      </table>
    </div>

    <div class="preview-box">
      <div class="preview-head">
        <span id="models-preview-title">模板预览（/v1/models 与 /v1beta/models 将按此清单返回）</span>
        <span style="display:flex;gap:6px;">
          <button class="secondary" onclick="toggleExpandedPreview()" id="toggle-expanded-btn" style="padding:2px 8px;font-size:11px;">查看全部展开 ID</button>
          <button class="secondary" onclick="copyModelSummary()" style="padding:2px 8px;font-size:11px;">复制摘要</button>
          <button class="secondary" onclick="copyExpandedModels()" style="padding:2px 8px;font-size:11px;">复制全部 ID</button>
        </span>
      </div>
      <div class="preview-text" id="models-preview-text">—</div>
      <div class="preview-text" id="models-expanded-text" style="display:none;margin-top:8px;padding-top:8px;border-top:1px dashed var(--border);font-size:11.5px;color:var(--muted);"></div>
    </div>
  </div>

  <div id="model-picker-modal">
    <div class="modal-card">
      <div class="modal-head">
        <div style="font-weight:600;margin-bottom:4px;">选择要添加的上游模型</div>
        <div id="model-picker-summary" style="color:var(--muted);font-size:12px;">正在从上游获取...</div>
      </div>
      <div class="modal-tools">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <input type="text" id="model-picker-search" placeholder="搜索模型 ID 或名称…" style="flex:1;min-width:180px;padding:6px 10px;font-size:12px;" oninput="renderModelPickerList()">
          <button type="button" class="secondary" onclick="pickerSelectPreset('recommended')" style="padding:4px 9px;font-size:11.5px;">推荐(文本+生图)</button>
          <button type="button" class="secondary" onclick="pickerSelectPreset('visible')" style="padding:4px 9px;font-size:11.5px;">全选当前筛选</button>
          <button type="button" class="secondary" onclick="pickerSelectPreset('none')" style="padding:4px 9px;font-size:11.5px;">全不选</button>
        </div>
        <div id="model-picker-cats" style="display:flex;gap:6px;flex-wrap:wrap;"></div>
      </div>
      <div class="modal-body" id="model-picker-list"></div>
      <div class="modal-foot">
        <span id="model-picker-count" style="margin-right:auto;font-size:12px;color:var(--muted);font-family:ui-monospace,monospace;">已选 0 个</span>
        <span style="font-size:11.5px;color:var(--muted);">新模型将按当前模板自动初始化</span>
        <button type="button" class="secondary" onclick="closeModelPicker()">取消</button>
        <button type="button" id="model-picker-confirm-btn" onclick="confirmAddSelectedModels()">确认添加</button>
      </div>
    </div>
  </div>

  <div class="card">
    <h2>
      <span>04 // 最近报错日志</span>
      <span style="display:flex;align-items:center;gap:8px;">
        <span class="pill gray" id="errlog-count">0 条</span>
        <button class="secondary" onclick="clearErrorLogs()" style="padding:4px 10px;font-size:11.5px;">清空日志</button>
      </span>
    </h2>
    <div id="error-logs-box" style="display:flex;flex-direction:column;gap:8px;max-height:360px;overflow-y:auto;">
      <div style="color:var(--muted);font-size:12.5px;padding:10px 0;">暂无报错记录</div>
    </div>
  </div>
</div>

<script>
(function initTheme() {
  const saved = localStorage.getItem('aispg_theme');
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.setAttribute('data-theme', saved);
  }
})();
function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme');
  const isDark = cur ? cur === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  const next = isDark ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('aispg_theme', next);
}

let API_KEY = ${JSON.stringify(apiKey)};
const DEFAULT_MODEL = ${JSON.stringify(defaultModel)};
const PUBLIC_BASE = ${JSON.stringify(cleanPublicBase)} || window.location.origin;
document.getElementById('oai-base-url').textContent = PUBLIC_BASE + '/v1';
const geminiBaseEl = document.getElementById('gemini-base-url');
if (geminiBaseEl) geminiBaseEl.textContent = PUBLIC_BASE + '/v1beta';
function updateKeyDisplay() {
  document.getElementById('oai-api-key').textContent = API_KEY;
  document.getElementById('curl-example').textContent =
\`curl -N \${PUBLIC_BASE}/v1/chat/completions \\\\
  -H "Content-Type: application/json" \\\\
  -H "Authorization: Bearer ***" \\\\
  -d '{
    "model": "\${DEFAULT_MODEL}",
    "stream": true,
    "messages": [{"role": "user", "content": "你好，请介绍一下自己"}]
  }'\`;
}
updateKeyDisplay();

function copyApiKey() {
  navigator.clipboard.writeText(API_KEY);
}

async function regenerateApiKey() {
  if (!confirm('确定要刷新专属 API Key 吗？刷新后旧 Key 将立即失效，您的 Cookie 会自动迁移到新 Key 下。')) return;
  const res = await fetch('/api/key/regenerate', { method: 'POST' });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    return alert('刷新 Key 失败: ' + (data.error || '未知错误'));
  }
  API_KEY = data.apiKey;
  updateKeyDisplay();
  refreshStatus();
}

function fmtRemain(ts) {
  if (!ts) return '';
  const ms = ts - Date.now();
  if (ms <= 0) return '已过期';
  const m = Math.floor(ms / 60000);
  if (m < 60) return m + ' 分钟后到期';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' 小时后到期';
  return Math.floor(h / 24) + ' 天后到期';
}

function poolBadgeHtml(pool) {
  if (!pool) return '<span class="pill gray">COLD</span>';
  const cls = pool.state === 'hot' ? 'green' : 'amber';
  return '<span class="pill ' + cls + '" title="' + fmtRemain(pool.expiresAt) + '">' + String(pool.state).toUpperCase() + '</span>';
}

const testResults = {};

function renderTestBadge(accountId) {
  const r = testResults[accountId];
  if (!r) return '';
  if (r.loading) return '<span class="pill amber" style="margin-right:6px;">TESTING...</span>';
  if (r.quota429) {
    return '<span class="pill green" style="margin-right:6px;" title="凭证有效（当前模型今日配额已满）">429 OK · ' + r.elapsedMs + 'ms</span>';
  }
  if (r.alive) return '<span class="pill green" style="margin-right:6px;">OK · ' + r.elapsedMs + 'ms</span>';
  const fullErr = String(r.error || '未知错误');
  const esc = function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
  const shortErr = esc(fullErr.slice(0, 42)) + (fullErr.length > 42 ? '…' : '');
  const isOpen = !!(window.__ERR_OPEN__ && window.__ERR_OPEN__[accountId]);
  return '<details class="errbox" data-err-acc="' + accountId + '"' + (isOpen ? ' open' : '') + ' style="display:inline-block;vertical-align:top;max-width:100%;margin:0 6px 2px 0;">'
    + '<summary class="pill err" style="cursor:pointer;list-style:none;display:inline-block;">ERR · ' + shortErr + '<span style="opacity:.7;font-size:11px;margin-left:6px;text-decoration:underline;">' + (isOpen ? '收起 ▲' : '点击查看全文 ▾') + '</span></summary>'
    + '<pre style="margin:6px 0 0;padding:8px 10px;max-width:440px;max-height:260px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:11.5px;line-height:1.5;border:1px solid var(--border,#e5e7eb);border-radius:8px;background:var(--surface-sub,#f9fafb);color:var(--fg,#111);text-align:left;">' + esc(fullErr) + '</pre>'
    + '</details>';
}

function renderUsageHtml(a) {
  const total = a.requestsCount || 0;
  const tops = Array.isArray(a.topModels) ? a.topModels : [];
  if (tops.length === 0) return '<span>' + total + '</span>';
  const tags = tops
    .map(t => '<span class="pill gray" style="padding:1px 6px;font-size:11px;">' + t.model + ' ×' + t.count + '</span>')
    .join(' ');
  return '<div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start;"><strong>' + total + ' 次</strong><div style="display:flex;gap:4px;flex-wrap:wrap;">' + tags + '</div></div>';
}

async function refreshStatus() {
  try {
    const res = await fetch('/api/status');
    if (res.status === 401) {
      if (!window.__AUTH_REDIRECTED__) {
        window.__AUTH_REDIRECTED__ = true;
        window.location.href = '/';
      }
      return;
    }
    const data = await res.json();
    if (data.stats24h) {
      const m24 = document.getElementById('stat-mints-24h');
      const c24 = document.getElementById('stat-hot-cookies-24h');
      if (m24 && data.stats24h.mints24h != null) {
        m24.textContent = Number(data.stats24h.mints24h).toLocaleString();
      }
      if (c24 && data.stats24h.hotCookies24h != null) {
        c24.textContent = Number(data.stats24h.hotCookies24h).toLocaleString();
      }
    }
    const accs = data.accounts || [];
    window.__ACCS__ = accs;
    window.__ERR_OPEN__ = window.__ERR_OPEN__ || {};
    if (!window.__ERR_TOGGLE_BOUND__) {
      window.__ERR_TOGGLE_BOUND__ = true;
      document.addEventListener('toggle', function (ev) {
        const el = ev.target;
        if (!el || !el.classList || !el.classList.contains('errbox')) return;
        const id = el.getAttribute('data-err-acc');
        if (!id) return;
        if (el.open) window.__ERR_OPEN__[id] = 1; else delete window.__ERR_OPEN__[id];
      }, true);
    }
    document.getElementById('stat-accounts').textContent = accs.length;

    const primary = accs[0];
    const pool = primary && primary.pool;
    document.getElementById('stat-pool-label').textContent =
      primary ? 'POOL // ' + primary.accountId : 'POOL // 当前账号池状态';
    document.getElementById('stat-pool').textContent = primary ? (pool ? String(pool.state).toUpperCase() : 'IDLE') : '—';
    document.getElementById('stat-pool-sub').textContent = pool
      ? '累计签名 ' + pool.mints + ' 次 · ' + fmtRemain(pool.expiresAt)
      : (primary ? '尚未在该签名服务中初始化' : '先导入一个 Cookie 账号');

    document.getElementById('stat-persist').textContent = data.cookiesDir
      ? 'DISK · ' + (data.cookieFiles || 0) + ' FILES'
      : 'MEMORY ONLY';
    document.getElementById('stat-persist-sub').textContent = data.cookiesDir || '';

    const readyCount = accs.filter(a => !a.disabled && a.status === 'ready').length;
    const badge = document.getElementById('overall-badge');
    if (readyCount > 0) {
      badge.className = 'pill green';
      badge.textContent = 'READY · ' + readyCount + '/' + accs.length;
    } else if (accs.length > 0) {
      badge.className = 'pill amber';
      badge.textContent = 'ALL DISABLED · ' + accs.length;
    } else {
      badge.className = 'pill amber';
      badge.textContent = 'NO COOKIE';
    }
    renderRecentErrors(data.recentErrors || []);
    updateModelsAccountDropdown(accs);
    if (data.modelsMeta && data.modelsMeta.updatedAt !== window.__LAST_MODELS_TS__) {
      window.__LAST_MODELS_TS__ = data.modelsMeta.updatedAt;
      loadModelsCatalog();
    }

    const tbody = document.getElementById('accounts-tbody');
    if (accs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--muted);justify-content:center;">暂无账号，请先导入 Cookie</td></tr>';
    } else {
      tbody.innerHTML = accs.map(a => {
        const isDisabled = !!a.disabled || a.status === 'disabled';
        const rowStyle = isDisabled ? 'opacity:0.55;' : '';
        const poolCell = isDisabled
          ? '<span class="pill err" title="已手动禁用，不参与请求轮询">DISABLED</span>'
          : poolBadgeHtml(a.pool);
        const toggleBtn = isDisabled
          ? '<button class="secondary" onclick="toggleAcc(\\'' + a.accountId + '\\', false)" style="padding:4px 10px;font-size:11.5px;margin-right:4px;border-color:var(--border-strong);">▶ 启用</button>'
          : '<button class="secondary" onclick="toggleAcc(\\'' + a.accountId + '\\', true)" style="padding:4px 10px;font-size:11.5px;margin-right:4px;">⏸ 禁用</button>';
        return \`
        <tr style="\${rowStyle}">
          <td data-label="账号 ID"><code>\${a.accountId}</code></td>
          <td data-label="谷歌账号" title="Gaia ID: \${a.gaiaId || '未知'}">\${a.email ? \`<code>\${a.email}</code>\` : (a.sessionDead ? '<span style="color:var(--muted)">⚠ Cookie 已失效</span>' : '<span style="color:var(--muted)">未探测</span>')}</td>
          <td data-label="等级 (Tier)"><code>\${a.g1Tier || 'TIER0'}</code></td>
          <td data-label="AuthUser">\${a.authUser}</td>
          <td data-label="Cookie 数" title="\${(a.cookieNames || []).join(', ')}">\${a.cookieCount}</td>
          <td data-label="池状态">\${poolCell}</td>
          <td data-label="当日调用 (15:00刷新)">\${renderUsageHtml(a)}</td>
          <td data-label="操作">
            \${renderTestBadge(a.accountId)}
            \${toggleBtn}
            <button class="secondary" onclick="testAcc('\${a.accountId}')" style="padding:4px 10px;font-size:11.5px;margin-right:4px;">⚡ 测活</button>
            <button class="danger" onclick="removeAcc('\${a.accountId}')">移除</button>
          </td>
        </tr>\`;
      }).join('');
    }
  } catch (e) {}
}

let PENDING_IMPORT = null;

function parseImportPayload(raw) {
  const payload = { cookies: raw, authUser: 0, g1Tier: null };
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.cookies === 'string') {
        payload.cookies = parsed.cookies;
        payload.authUser = parsed.authUser !== undefined ? Number(parsed.authUser) : 0;
        payload.g1Tier = parsed.g1Tier || null;
      }
    } catch {}
  }
  return payload;
}

async function submitManualCookie() {
  const raw = document.getElementById('manual-cookie').value.trim();
  if (!raw) return alert('请粘贴 Cookie 或油猴导出的 JSON');
  const autoDetect = !!(document.getElementById('auto-authuser') || {}).checked;
  const payload = parseImportPayload(raw);

  if (!autoDetect) {
    return commitImport({ ...payload, authUser: payload.authUser || 0 }, null);
  }

  // Step 1: probe (测活) every sub-account of this session, then let the user pick.
  const btn = document.getElementById('import-btn');
  if (btn) { btn.disabled = true; btn.textContent = '测活中…'; }
  let accounts = [];
  try {
    const res = await fetch('/api/accounts/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cookies: payload.cookies, g1Tier: payload.g1Tier }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '探测失败');
    accounts = data.accounts || [];
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = '+ 导入并保存'; }
    return alert('测活失败: ' + err.message);
  }
  if (btn) { btn.disabled = false; btn.textContent = '+ 导入并保存'; }

  if (!accounts.length) {
    return alert('该 Cookie 下没有探测到可用账号（可能已失效）');
  }
  PENDING_IMPORT = { payload, accounts };
  renderImportPicker(accounts);
}

function renderImportPicker(accounts) {
  const modal = document.getElementById('import-modal');
  const list = document.getElementById('import-list');
  document.getElementById('import-summary').textContent =
    '共探测到 ' + accounts.length + ' 个可用账号，默认全部勾选：';
  list.innerHTML = accounts.map((a, i) => \`
    <label class="import-row">
      <input type="checkbox" class="import-check" data-idx="\${i}" checked>
      <span class="import-mail">\${a.email ? a.email : '(未取到邮箱)'}</span>
      <span class="import-meta">u/\${a.authUser} · <code>\${a.accountId}</code>\${a.overwrite ? ' · <em>覆盖已有</em>' : ''}</span>
    </label>\`).join('');
  modal.style.display = 'flex';
}

function toggleAllImports(checked) {
  document.querySelectorAll('.import-check').forEach((el) => { el.checked = checked; });
}

function closeImportPicker() {
  document.getElementById('import-modal').style.display = 'none';
  PENDING_IMPORT = null;
}

async function confirmImport() {
  if (!PENDING_IMPORT) return;
  const picked = Array.from(document.querySelectorAll('.import-check'))
    .filter((el) => el.checked)
    .map((el) => PENDING_IMPORT.accounts[Number(el.dataset.idx)])
    .filter(Boolean);
  if (!picked.length) return alert('请至少选择一个账号');
  const { payload } = PENDING_IMPORT;
  closeImportPicker();
  await commitImport(
    {
      ...payload,
      autoAuthUser: true,
      authUsers: picked.map((a) => a.authUser),
      identities: picked.map((a) => ({ authUser: a.authUser, email: a.email, gaiaId: a.gaiaId })),
    },
    picked,
  );
}

async function commitImport(bodyPayload, picked) {
  const res = await fetch('/api/accounts/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyPayload)
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    return alert('导入失败: ' + (data.error || '未知错误'));
  }
  document.getElementById('manual-cookie').value = '';
  const added = data.accounts || (data.account ? [data.account] : []);
  const overwritten = added.filter((a) => a.overwrittenAt).length;
  if (added.length > 1 || (picked && picked.length)) {
    alert('已导入 ' + added.length + ' 个账号' + (overwritten ? '（其中 ' + overwritten + ' 个覆盖了旧 Cookie，数据已继承）' : ''));
  }
  refreshStatus();
}

async function identifyAll() {
  const btn = document.getElementById('identify-btn');
  if (btn) { btn.disabled = true; btn.textContent = '探测中…'; }
  try {
    const res = await fetch('/api/accounts/identify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      alert('探测失败: ' + (data.error || '未知错误'));
    } else {
      const dead = (data.results || []).filter(x => !x.ok);
      alert('已补全 ' + data.updated + ' 个账号' + (dead.length ? '，' + dead.length + ' 个取不到（Cookie 可能已失效）' : ''));
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔎 补全谷歌账号'; }
    refreshStatus();
  }
}

async function testAcc(accountId) {
  testResults[accountId] = { loading: true };
  refreshStatus();
  try {
    const res = await fetch('/api/accounts/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId })
    });
    const data = await res.json();
    testResults[accountId] = {
      loading: false,
      alive: !!data.alive,
      quota429: !!data.quota429,
      reply: data.reply || '',
      elapsedMs: data.elapsedMs || 0,
      error: data.error || ''
    };
  } catch (e) {
    testResults[accountId] = { loading: false, alive: false, error: e.message };
  }
  refreshStatus();
}

function fmtErrTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function renderRecentErrors(logs) {
  const box = document.getElementById('error-logs-box');
  const cnt = document.getElementById('errlog-count');
  if (cnt) cnt.textContent = (logs ? logs.length : 0) + ' 条';
  if (!box) return;
  if (!logs || logs.length === 0) {
    box.innerHTML = '<div style="color:var(--muted);font-size:12.5px;padding:10px 0;">暂无报错记录</div>';
    return;
  }
  const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  box.innerHTML = logs.map(item => {
    const accLabel = item.email
      ? esc(item.email) + (item.accountId ? ' (' + esc(item.accountId) + ')' : '')
      : (item.accountId ? esc(item.accountId) : '未知账号');
    const codeTag = item.status ? '<span class="pill err" style="padding:1px 6px;font-size:11px;">HTTP ' + esc(item.status) + '</span>' : '';
    const modelTag = item.model ? '<span class="pill gray" style="padding:1px 6px;font-size:11px;">' + esc(item.model) + '</span>' : '';
    const srcTag = item.source === 'test' ? '<span class="pill amber" style="padding:1px 6px;font-size:11px;">测活</span>' : '';
    return '<div style="border:1px solid var(--border);background:var(--surface-sub);padding:10px 12px;">'
      + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:6px;font-size:12px;">'
      + '<span style="color:var(--muted);font-family:ui-monospace,monospace;">' + fmtErrTime(item.ts) + '</span>'
      + '<code style="font-weight:600;">' + accLabel + '</code>'
      + codeTag + modelTag + srcTag
      + '</div>'
      + '<div style="font-family:ui-monospace,monospace;font-size:12px;color:var(--danger);word-break:break-word;white-space:pre-wrap;">' + esc(item.message) + '</div>'
      + '</div>';
  }).join('');
}

async function toggleAcc(accountId, disabled) {
  const res = await fetch('/api/accounts/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId, disabled })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    return alert('操作失败: ' + (data.error || '未知错误'));
  }
  refreshStatus();
}

async function clearErrorLogs() {
  await fetch('/api/errors/clear', { method: 'POST' });
  refreshStatus();
}

async function removeAcc(accountId) {
  await fetch('/api/accounts/remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId })
  });
  refreshStatus();
}

// ── 模型列表与模板配置 ───────────────────────────────────────────────────────
const THINKING_LEVEL_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const MODEL_CAT_LABELS = {
  all: '全部',
  enabled: '已启用',
  text: '文本',
  image: '生图',
  audio: '音频',
  music: '音乐',
  live: 'Live',
  agent: 'Agent',
  other: '其他',
};
let MODEL_STATE = {
  updatedAt: null,
  rawModels: [],
  templates: {
    antiCensorEnabled: true,
    antiCensorPrefix: '防外审截断-',
    includeBaseModel: true,
    defaultThinkingLevels: THINKING_LEVEL_ORDER.slice(),
  },
  modelConfigs: {},
  expandedModels: [],
  newModelIds: [],
  summaryText: '',
};
let MODEL_FILTER_CAT = 'all';
let SHOW_EXPANDED_PREVIEW = false;

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtTokens(n) {
  if (!n || typeof n !== 'number') return '-';
  if (n >= 1048576) return Math.round(n / 1048576 * 10) / 10 + 'M';
  if (n >= 1024) return Math.round(n / 1024) + 'K';
  return String(n);
}

function showSavePill(text, cls) {
  const el = document.getElementById('models-save-pill');
  if (!el) return;
  if (!text) {
    el.style.display = 'none';
    return;
  }
  el.style.display = 'inline-flex';
  el.className = 'pill ' + (cls || 'gray');
  el.textContent = text;
}

function updateModelsAccountDropdown(accs) {
  const sel = document.getElementById('models-fetch-account');
  if (!sel) return;
  const cur = sel.value;
  let html = '<option value="">自动选择账号</option>';
  for (let i = 0; i < accs.length; i += 1) {
    const a = accs[i];
    const label = (a.email || a.accountId) + ' (u/' + (a.authUser || 0) + ')';
    html += '<option value="' + escHtml(a.accountId) + '">' + escHtml(label) + '</option>';
  }
  sel.innerHTML = html;
  if (cur && accs.some(function (a) { return a.accountId === cur; })) {
    sel.value = cur;
  }
}

function countModelVariants(model, cfg) {
  if (!cfg || !cfg.enabled) return 0;
  const baseCount = cfg.includeBase !== false ? 1 : 0;
  const lvlCount = Array.isArray(cfg.thinkingLevels) ? cfg.thinkingLevels.length : 0;
  const perMode = baseCount + lvlCount;
  if (perMode === 0) return 0;
  const prefix = (MODEL_STATE.templates && MODEL_STATE.templates.antiCensorPrefix) || '防外审截断-';
  const wrap = cfg.antiCensor && model.antiCensorEligible && prefix ? 2 : 1;
  return perMode * wrap;
}

function renderTemplateControls() {
  const tpl = MODEL_STATE.templates || {};
  const antiChk = document.getElementById('tpl-anticensor-enabled');
  const antiInp = document.getElementById('tpl-anticensor-prefix');
  const baseChk = document.getElementById('tpl-include-base');
  if (antiChk) antiChk.checked = tpl.antiCensorEnabled !== false;
  if (antiInp && document.activeElement !== antiInp) {
    antiInp.value = typeof tpl.antiCensorPrefix === 'string' ? tpl.antiCensorPrefix : '防外审截断-';
  }
  if (baseChk) baseChk.checked = tpl.includeBaseModel !== false;

  const group = document.getElementById('tpl-levels-group');
  if (!group) return;
  const activeLevels = Array.isArray(tpl.defaultThinkingLevels) ? tpl.defaultThinkingLevels : [];
  let html = '';
  for (let i = 0; i < THINKING_LEVEL_ORDER.length; i += 1) {
    const lvl = THINKING_LEVEL_ORDER[i];
    const checked = activeLevels.indexOf(lvl) !== -1;
    html += '<label class="lvl-chip ' + (checked ? 'checked' : 'supported') + '">'
      + '<input type="checkbox" data-tpl-level="' + lvl + '"' + (checked ? ' checked' : '') + '>'
      + lvl
      + '</label>';
  }
  group.innerHTML = html;
}

function renderModelCatTabs() {
  const wrap = document.getElementById('model-cat-tabs');
  if (!wrap) return;
  const raw = MODEL_STATE.rawModels || [];
  const cfgs = MODEL_STATE.modelConfigs || {};
  const counts = { all: raw.length, enabled: 0 };
  for (let i = 0; i < raw.length; i += 1) {
    const m = raw[i];
    if (cfgs[m.id] && cfgs[m.id].enabled) counts.enabled += 1;
    counts[m.category] = (counts[m.category] || 0) + 1;
  }
  const order = ['all', 'enabled', 'text', 'image', 'audio', 'music', 'live', 'agent', 'other'];
  let html = '';
  for (let i = 0; i < order.length; i += 1) {
    const cat = order[i];
    if (cat !== 'all' && cat !== 'enabled' && !counts[cat]) continue;
    const active = MODEL_FILTER_CAT === cat;
    html += '<button type="button" class="cat-btn' + (active ? ' active' : '') + '" data-cat="' + cat + '">'
      + escHtml(MODEL_CAT_LABELS[cat] || cat) + ' (' + (counts[cat] || 0) + ')'
      + '</button>';
  }
  wrap.innerHTML = html;
}

function renderModelSummaryAndStats() {
  const raw = MODEL_STATE.rawModels || [];
  const cfgs = MODEL_STATE.modelConfigs || {};
  const expanded = MODEL_STATE.expandedModels || [];
  const enabledCount = raw.filter(function (m) { return cfgs[m.id] && cfgs[m.id].enabled; }).length;
  const newCount = (MODEL_STATE.newModelIds || []).length;
  const summary = MODEL_STATE.summaryText || '';

  const statPill = document.getElementById('models-stat-pill');
  if (statPill) {
    if (raw.length === 0) {
      statPill.className = 'pill amber';
      statPill.textContent = '尚未添加';
    } else {
      statPill.className = 'pill green';
      const ts = MODEL_STATE.updatedAt ? (' · ' + fmtErrTime(MODEL_STATE.updatedAt)) : '';
      const newTxt = newCount > 0 ? (' · 新+' + newCount) : '';
      statPill.textContent = '已添加 ' + raw.length + ' · 启用 ' + enabledCount + ' · 展开 ' + expanded.length + newTxt + ts;
    }
  }

  const topBox = document.getElementById('models-summary-box');
  if (topBox) {
    topBox.textContent = summary || (raw.length > 0 ? '当前未启用任何模型，请在下方勾选' : '尚未添加模型，请先导入 Cookie 后点击「获取并选择模型」');
  }

  const prevText = document.getElementById('models-preview-text');
  if (prevText) {
    prevText.textContent = summary || '—';
  }
  const prevTitle = document.getElementById('models-preview-title');
  if (prevTitle) {
    prevTitle.textContent = '模板预览（已启用 ' + enabledCount + ' 个基础模型 → 展开 ' + expanded.length + ' 个 API 模型 ID）';
  }
  const expEl = document.getElementById('models-expanded-text');
  if (expEl) {
    expEl.style.display = SHOW_EXPANDED_PREVIEW ? 'block' : 'none';
    expEl.textContent = expanded.length > 0 ? expanded.map(function (x) { return x.id; }).join('\\n') : '（空）';
  }
  const togBtn = document.getElementById('toggle-expanded-btn');
  if (togBtn) {
    togBtn.textContent = SHOW_EXPANDED_PREVIEW ? '收起展开 ID' : ('查看全部展开 ID (' + expanded.length + ')');
  }
}

function renderModelTable() {
  renderModelCatTabs();
  const tbody = document.getElementById('models-tbody');
  if (!tbody) return;
  const raw = MODEL_STATE.rawModels || [];
  if (raw.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted);justify-content:center;">尚未添加模型，请先导入 Cookie 后点击「🔄 获取并选择模型」勾选要添加的模型</td></tr>';
    return;
  }
  const cfgs = MODEL_STATE.modelConfigs || {};
  const newSet = new Set(MODEL_STATE.newModelIds || []);
  const q = ((document.getElementById('model-search-input') || {}).value || '').trim().toLowerCase();

  const filtered = raw.filter(function (m) {
    const cfg = cfgs[m.id] || {};
    if (MODEL_FILTER_CAT === 'enabled' && !cfg.enabled) return false;
    if (MODEL_FILTER_CAT !== 'all' && MODEL_FILTER_CAT !== 'enabled' && m.category !== MODEL_FILTER_CAT) return false;
    if (q) {
      const hay = (m.id + ' ' + (m.displayName || '') + ' ' + (m.description || '')).toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted);justify-content:center;">无匹配模型</td></tr>';
    return;
  }

  let html = '';
  for (let i = 0; i < filtered.length; i += 1) {
    const m = filtered[i];
    const cfg = cfgs[m.id] || { enabled: false, includeBase: true, antiCensor: false, thinkingLevels: [] };
    const supportedLevels = (m.thinking && Array.isArray(m.thinking.supportedLevels)) ? m.thinking.supportedLevels : [];
    const activeLevels = Array.isArray(cfg.thinkingLevels) ? cfg.thinkingLevels : [];
    const isNew = newSet.has(m.id);
    const catLabel = MODEL_CAT_LABELS[m.category] || m.category;
    const mid = escHtml(m.id);

    let lvlHtml = '<div class="lvl-group">';
    for (let j = 0; j < THINKING_LEVEL_ORDER.length; j += 1) {
      const lvl = THINKING_LEVEL_ORDER[j];
      const isSup = supportedLevels.indexOf(lvl) !== -1;
      const isChk = activeLevels.indexOf(lvl) !== -1;
      const cls = 'lvl-chip ' + (isChk ? 'checked' : (isSup ? 'supported' : 'unsupported'));
      const title = isSup ? ('上游支持 ' + lvl) : ('上游未声明支持 ' + lvl + '（可手动强制勾选）');
      const shortLbl = lvl === 'minimal' ? 'min' : (lvl === 'medium' ? 'med' : lvl);
      lvlHtml += '<label class="' + cls + '" title="' + escHtml(title) + '">'
        + '<input type="checkbox" data-model-id="' + mid + '" data-field="level" data-level="' + lvl + '"' + (isChk ? ' checked' : '') + '>'
        + (isSup ? '<span class="lvl-dot"></span>' : '')
        + shortLbl
        + '</label>';
    }
    lvlHtml += '</div>';

    const antiTitle = m.antiCensorEligible
      ? '为该模型及所选思考强度额外生成带防外审截断前缀的变体'
      : '生图/音频/Live 等非文本模型不适用防外审截断包装';
    const variants = countModelVariants(m, cfg);

    html += '<tr class="' + (cfg.enabled ? '' : 'model-disabled') + '">'
      + '<td data-label="启用"><input type="checkbox" data-model-id="' + mid + '" data-field="enabled"' + (cfg.enabled ? ' checked' : '') + ' style="width:auto;margin:0;cursor:pointer;"></td>'
      + '<td data-label="模型 ID">'
        + '<div class="model-name-cell">'
          + '<div><code style="font-weight:600;">' + mid + '</code>'
          + (isNew ? ' <span class="pill green" style="padding:0 5px;font-size:10px;">NEW</span>' : '')
          + '</div>'
          + '<div class="model-meta-line">'
            + '<span>' + escHtml(m.displayName || '') + '</span>'
            + '<span class="pill gray" style="padding:0 5px;font-size:10px;">' + escHtml(catLabel) + '</span>'
            + '<span>' + fmtTokens(m.inputTokenLimit) + '/' + fmtTokens(m.outputTokenLimit) + '</span>'
            + (m.thinking && m.thinking.defaultLevel ? '<span>默认思考:' + escHtml(m.thinking.defaultLevel) + '</span>' : '')
            + (!m.supportsGenerateContent ? '<span class="pill amber" style="padding:0 5px;font-size:10px;">非 generateContent</span>' : '')
          + '</div>'
        + '</div>'
      + '</td>'
      + '<td data-label="基础名"><input type="checkbox" data-model-id="' + mid + '" data-field="includeBase"' + (cfg.includeBase !== false ? ' checked' : '') + ' style="width:auto;margin:0;cursor:pointer;"></td>'
      + '<td data-label="防外审截断" title="' + escHtml(antiTitle) + '">'
        + '<input type="checkbox" data-model-id="' + mid + '" data-field="antiCensor"'
        + (cfg.antiCensor && m.antiCensorEligible ? ' checked' : '')
        + (m.antiCensorEligible ? '' : ' disabled')
        + ' style="width:auto;margin:0;cursor:' + (m.antiCensorEligible ? 'pointer' : 'not-allowed') + ';">'
      + '</td>'
      + '<td data-label="思考强度">' + lvlHtml + '</td>'
      + '<td data-label="展开数"><span class="pill ' + (variants > 0 ? 'green' : 'gray') + '" style="padding:1px 6px;font-size:11px;">×' + variants + '</span></td>'
      + '<td data-label="操作"><button type="button" class="danger" data-action="remove-model" data-model-id="' + mid + '">移除</button></td>'
      + '</tr>';
  }
  tbody.innerHTML = html;
}

function applyModelState(data) {
  MODEL_STATE = {
    updatedAt: data.updatedAt || null,
    rawModels: Array.isArray(data.rawModels) ? data.rawModels : [],
    templates: data.templates || MODEL_STATE.templates,
    modelConfigs: data.modelConfigs || {},
    expandedModels: Array.isArray(data.expandedModels) ? data.expandedModels : [],
    newModelIds: Array.isArray(data.newModelIds) ? data.newModelIds : [],
    summaryText: data.summaryText || '',
  };
  window.__LAST_MODELS_TS__ = MODEL_STATE.updatedAt;
  renderTemplateControls();
  renderModelSummaryAndStats();
  renderModelTable();
}

async function loadModelsCatalog() {
  try {
    const res = await fetch('/api/models');
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.ok) {
      applyModelState(data);
    }
  } catch (e) {}
}

async function saveModelsConfig(payload) {
  showSavePill('保存中…', 'amber');
  try {
    const res = await fetch('/api/models/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok || !data.ok) {
      showSavePill('保存失败', 'err');
      alert('保存模型配置失败: ' + (data.error || '未知错误'));
      return;
    }
    applyModelState(data);
    showSavePill('已保存', 'green');
    setTimeout(function () { showSavePill(''); }, 1600);
  } catch (e) {
    showSavePill('保存失败', 'err');
    alert('保存模型配置失败: ' + e.message);
  }
}

function onTemplateFieldChange() {
  const antiChk = document.getElementById('tpl-anticensor-enabled');
  const antiInp = document.getElementById('tpl-anticensor-prefix');
  const baseChk = document.getElementById('tpl-include-base');
  const levels = [];
  const lvlInputs = document.querySelectorAll('#tpl-levels-group input[data-tpl-level]');
  for (let i = 0; i < lvlInputs.length; i += 1) {
    if (lvlInputs[i].checked) levels.push(lvlInputs[i].getAttribute('data-tpl-level'));
  }
  saveModelsConfig({
    templates: {
      antiCensorEnabled: !!(antiChk && antiChk.checked),
      antiCensorPrefix: antiInp ? antiInp.value.trim() : '防外审截断-',
      includeBaseModel: !!(baseChk && baseChk.checked),
      defaultThinkingLevels: levels,
    },
  });
}

async function applyModelPreset(mode) {
  if (mode === 'clear' && !confirm('确定要清空所有已启用的模型吗？')) return;
  await saveModelsConfig({ applyTemplateTo: mode });
}

let MODEL_PICKER = {
  models: [],
  existingSet: new Set(),
  selectedSet: new Set(),
  filterCat: 'all',
  accountId: null,
  authUser: null,
};

function renderModelPickerCats() {
  const wrap = document.getElementById('model-picker-cats');
  if (!wrap) return;
  const models = MODEL_PICKER.models || [];
  const counts = { all: models.length, missing: 0 };
  for (let i = 0; i < models.length; i += 1) {
    const m = models[i];
    if (!MODEL_PICKER.existingSet.has(m.id)) counts.missing += 1;
    counts[m.category] = (counts[m.category] || 0) + 1;
  }
  const labels = Object.assign({ missing: '未添加' }, MODEL_CAT_LABELS);
  const order = ['all', 'missing', 'text', 'image', 'audio', 'music', 'live', 'agent', 'other'];
  let html = '';
  for (let i = 0; i < order.length; i += 1) {
    const cat = order[i];
    if (cat !== 'all' && cat !== 'missing' && !counts[cat]) continue;
    const active = MODEL_PICKER.filterCat === cat;
    html += '<button type="button" class="cat-btn' + (active ? ' active' : '') + '" data-picker-cat="' + cat + '">'
      + escHtml(labels[cat] || cat) + ' (' + (counts[cat] || 0) + ')'
      + '</button>';
  }
  wrap.innerHTML = html;
}

function getFilteredPickerModels() {
  const q = ((document.getElementById('model-picker-search') || {}).value || '').trim().toLowerCase();
  return (MODEL_PICKER.models || []).filter(function (m) {
    if (MODEL_PICKER.filterCat === 'missing' && MODEL_PICKER.existingSet.has(m.id)) return false;
    if (MODEL_PICKER.filterCat !== 'all' && MODEL_PICKER.filterCat !== 'missing' && m.category !== MODEL_PICKER.filterCat) return false;
    if (q) {
      const hay = (m.id + ' ' + (m.displayName || '') + ' ' + (m.description || '')).toLowerCase();
      if (hay.indexOf(q) === -1) return false;
    }
    return true;
  });
}

function updatePickerCount() {
  const n = MODEL_PICKER.selectedSet.size;
  const cntEl = document.getElementById('model-picker-count');
  if (cntEl) cntEl.textContent = '已选 ' + n + ' 个';
  const btn = document.getElementById('model-picker-confirm-btn');
  if (btn) btn.textContent = n > 0 ? ('确认添加 (' + n + ')') : '确认添加';
}

function renderModelPickerList() {
  renderModelPickerCats();
  updatePickerCount();
  const listEl = document.getElementById('model-picker-list');
  if (!listEl) return;
  const filtered = getFilteredPickerModels();
  if (filtered.length === 0) {
    listEl.innerHTML = '<div style="padding:18px 0;text-align:center;color:var(--muted);font-size:12.5px;">无匹配模型</div>';
    return;
  }
  let html = '';
  for (let i = 0; i < filtered.length; i += 1) {
    const m = filtered[i];
    const mid = escHtml(m.id);
    const isAdded = MODEL_PICKER.existingSet.has(m.id);
    const isChecked = MODEL_PICKER.selectedSet.has(m.id);
    const catLabel = MODEL_CAT_LABELS[m.category] || m.category;
    const levels = (m.thinking && Array.isArray(m.thinking.supportedLevels)) ? m.thinking.supportedLevels : [];
    html += '<label class="import-row">'
      + '<input type="checkbox" data-picker-model="' + mid + '"' + (isChecked ? ' checked' : '') + '>'
      + '<div class="picker-row-info">'
        + '<div><code style="font-weight:600;">' + mid + '</code>'
        + (isAdded ? ' <span class="pill gray" style="padding:0 5px;font-size:10px;">已添加</span>' : '')
        + (!m.supportsGenerateContent ? ' <span class="pill amber" style="padding:0 5px;font-size:10px;">非 generateContent</span>' : '')
        + '</div>'
        + '<div class="picker-row-sub">'
          + '<span>' + escHtml(m.displayName || '') + '</span>'
          + '<span class="pill gray" style="padding:0 5px;font-size:10px;">' + escHtml(catLabel) + '</span>'
          + '<span>' + fmtTokens(m.inputTokenLimit) + '/' + fmtTokens(m.outputTokenLimit) + '</span>'
          + (levels.length ? '<span>思考: ' + escHtml(levels.join('/')) + '</span>' : '')
        + '</div>'
      + '</div>'
      + '</label>';
  }
  listEl.innerHTML = html;
}

function pickerSelectPreset(mode) {
  if (mode === 'none') {
    MODEL_PICKER.selectedSet.clear();
  } else if (mode === 'visible') {
    const visible = getFilteredPickerModels();
    for (let i = 0; i < visible.length; i += 1) {
      MODEL_PICKER.selectedSet.add(visible[i].id);
    }
  } else if (mode === 'recommended') {
    const all = MODEL_PICKER.models || [];
    for (let i = 0; i < all.length; i += 1) {
      const m = all[i];
      if (m.supportsGenerateContent && (m.category === 'text' || m.category === 'image')) {
        MODEL_PICKER.selectedSet.add(m.id);
      }
    }
  }
  renderModelPickerList();
}

function closeModelPicker() {
  const modal = document.getElementById('model-picker-modal');
  if (modal) modal.style.display = 'none';
}

async function openModelPicker() {
  const btn = document.getElementById('models-refresh-btn');
  const sel = document.getElementById('models-fetch-account');
  if (btn) { btn.disabled = true; btn.textContent = '拉取中…'; }
  try {
    const payload = {};
    if (sel && sel.value) payload.accountId = sel.value;
    const res = await fetch('/api/models/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok || !data.ok) {
      alert('获取上游模型失败: ' + (data.error || '未知错误'));
      return;
    }
    const existingIds = Array.isArray(data.existingIds) ? data.existingIds : [];
    const models = Array.isArray(data.models) ? data.models : [];
    MODEL_PICKER = {
      models: models,
      existingSet: new Set(existingIds),
      selectedSet: new Set(),
      filterCat: existingIds.length > 0 ? 'missing' : 'all',
      accountId: data.accountId || null,
      authUser: data.authUser != null ? data.authUser : null,
    };
    const missingCount = models.filter(function (m) { return !MODEL_PICKER.existingSet.has(m.id); }).length;
    const sumEl = document.getElementById('model-picker-summary');
    if (sumEl) {
      sumEl.textContent = '上游共返回 ' + models.length + ' 个模型（已添加 ' + existingIds.length + ' 个，未添加 ' + missingCount + ' 个），请主动勾选要添加的模型。';
    }
    const searchEl = document.getElementById('model-picker-search');
    if (searchEl) searchEl.value = '';
    const modal = document.getElementById('model-picker-modal');
    if (modal) modal.style.display = 'flex';
    renderModelPickerList();
  } catch (e) {
    alert('获取上游模型失败: ' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔄 获取并选择模型'; }
  }
}

async function confirmAddSelectedModels() {
  const ids = Array.from(MODEL_PICKER.selectedSet);
  if (ids.length === 0) return alert('请至少勾选一个要添加的模型');
  const btn = document.getElementById('model-picker-confirm-btn');
  if (btn) { btn.disabled = true; btn.textContent = '添加中…'; }
  try {
    const res = await fetch('/api/models/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelIds: ids,
        accountId: MODEL_PICKER.accountId || undefined,
        authUser: MODEL_PICKER.authUser != null ? MODEL_PICKER.authUser : undefined,
        enableSelected: true,
      }),
    });
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok || !data.ok) {
      alert('添加模型失败: ' + (data.error || '未知错误'));
      return;
    }
    closeModelPicker();
    applyModelState(data);
    showSavePill('已添加 ' + data.addedCount + ' 个' + (data.updatedCount ? ('，更新 ' + data.updatedCount + ' 个') : ''), 'green');
    setTimeout(function () { showSavePill(''); }, 2600);
  } catch (e) {
    alert('添加模型失败: ' + e.message);
  } finally {
    if (btn) { btn.disabled = false; updatePickerCount(); }
  }
}

async function removeConfiguredModel(modelId) {
  if (!confirm('确定从列表中移除模型 "' + modelId + '" 吗？')) return;
  try {
    const res = await fetch('/api/models/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: modelId }),
    });
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok || !data.ok) {
      alert('移除模型失败: ' + (data.error || '未知错误'));
      return;
    }
    applyModelState(data);
    showSavePill('已移除 ' + modelId, 'green');
    setTimeout(function () { showSavePill(''); }, 1800);
  } catch (e) {
    alert('移除模型失败: ' + e.message);
  }
}

function toggleExpandedPreview() {
  SHOW_EXPANDED_PREVIEW = !SHOW_EXPANDED_PREVIEW;
  renderModelSummaryAndStats();
}

function copyModelSummary() {
  const text = MODEL_STATE.summaryText || '';
  if (!text) return alert('当前没有可复制的模型清单');
  navigator.clipboard.writeText(text);
  showSavePill('已复制摘要', 'green');
  setTimeout(function () { showSavePill(''); }, 1200);
}

function copyExpandedModels() {
  const expanded = MODEL_STATE.expandedModels || [];
  if (expanded.length === 0) return alert('当前没有展开的模型 ID');
  navigator.clipboard.writeText(expanded.map(function (x) { return x.id; }).join('\\n'));
  showSavePill('已复制 ' + expanded.length + ' 个 ID', 'green');
  setTimeout(function () { showSavePill(''); }, 1200);
}

(function bindModelEvents() {
  const tplGroup = document.getElementById('tpl-levels-group');
  if (tplGroup) {
    tplGroup.addEventListener('change', function (ev) {
      if (ev.target && ev.target.getAttribute('data-tpl-level')) {
        onTemplateFieldChange();
      }
    });
  }
  const catTabs = document.getElementById('model-cat-tabs');
  if (catTabs) {
    catTabs.addEventListener('click', function (ev) {
      const btn = ev.target && ev.target.closest('button[data-cat]');
      if (!btn) return;
      MODEL_FILTER_CAT = btn.getAttribute('data-cat') || 'all';
      renderModelTable();
    });
  }
  const tbody = document.getElementById('models-tbody');
  if (tbody) {
    tbody.addEventListener('click', function (ev) {
      const btn = ev.target && ev.target.closest('button[data-action="remove-model"]');
      if (!btn) return;
      const mid = btn.getAttribute('data-model-id');
      if (mid) removeConfiguredModel(mid);
    });
    tbody.addEventListener('change', function (ev) {
      const el = ev.target;
      if (!el || !el.getAttribute) return;
      const modelId = el.getAttribute('data-model-id');
      const field = el.getAttribute('data-field');
      if (!modelId || !field) return;
      const cur = Object.assign(
        { enabled: false, includeBase: true, antiCensor: false, thinkingLevels: [] },
        MODEL_STATE.modelConfigs[modelId] || {}
      );
      if (field === 'enabled') {
        cur.enabled = !!el.checked;
      } else if (field === 'includeBase') {
        cur.includeBase = !!el.checked;
      } else if (field === 'antiCensor') {
        cur.antiCensor = !!el.checked;
      } else if (field === 'level') {
        const lvl = el.getAttribute('data-level');
        const nextSet = new Set(Array.isArray(cur.thinkingLevels) ? cur.thinkingLevels : []);
        if (el.checked) nextSet.add(lvl); else nextSet.delete(lvl);
        cur.thinkingLevels = THINKING_LEVEL_ORDER.filter(function (x) { return nextSet.has(x); });
      }
      const patch = {};
      patch[modelId] = cur;
      saveModelsConfig({ modelConfigs: patch });
    });
  }
  const pickerCats = document.getElementById('model-picker-cats');
  if (pickerCats) {
    pickerCats.addEventListener('click', function (ev) {
      const btn = ev.target && ev.target.closest('button[data-picker-cat]');
      if (!btn) return;
      MODEL_PICKER.filterCat = btn.getAttribute('data-picker-cat') || 'all';
      renderModelPickerList();
    });
  }
  const pickerList = document.getElementById('model-picker-list');
  if (pickerList) {
    pickerList.addEventListener('change', function (ev) {
      const el = ev.target;
      if (!el || !el.getAttribute) return;
      const mid = el.getAttribute('data-picker-model');
      if (!mid) return;
      if (el.checked) MODEL_PICKER.selectedSet.add(mid);
      else MODEL_PICKER.selectedSet.delete(mid);
      updatePickerCount();
    });
  }
})();

loadModelsCatalog();
refreshStatus();
setInterval(refreshStatus, 5000);
</script>
</body>
</html>`;
}

module.exports = {
  MINIMAL_COOKIE_WHITELIST,
  extractMinimalCookies,
  computeSessionAnchor,
  computeAccountId,
  resolveModelAlias,
  RelayAccountStore,
  renderLoginHtml,
  renderDashboardHtml,
};
