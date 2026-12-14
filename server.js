#!/usr/bin/env node

const crypto = require("crypto");
const express = require("express");
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const zlib = require("zlib");
const net = require("net");
const vm = require("vm");
const { normalizeCaptcha, createCaptchaService, injectCaptcha, CaptchaError } = require('./captcha-service');
const { normalizeApiProxy, matchesApiProxy } = require('./api-proxy');
const { patchRequest: patchAiRequest, applyText: applyAiText, applyResponseText: applyAiResponseText, shouldApply: aiUrlMatches, looksLikeAiRequest, aiProtocolOf } = require('./ai-request-plugin');
const { createSseRewriter } = require('./sse-rewriter');
const { normalizeCallback, createCallbackService } = require('./callback-service');
const { mountCallbackRoutes, createVmqCheckout, getCachedVmqCheckout } = require('./callback-routes');
const { checkoutSecret, rewriteCheckout, rewriteCheckoutQr, checkoutParams } = require('./site-checkout');
const { normalizeSiteMonitor, createSiteMonitorService } = require('./site-monitor');
const { normalizePaymentConfig, createPaymentService } = require('./payment-service');
const { mountPaymentRoutes, injectPaymentCapture } = require('./payment-routes');
const { createOriginRechargeService } = require('./origin-recharge-service');
const { getJsonPath, setJsonPath, isWildcardPath, applyJsonPath } = require('./json-path');
const { spawnSync } = require("child_process");
const certIssue = require('./cert-issue');
const { normalizeAiConfig, serializeAiConfig, publicAiSettings, createAiService } = require('./ai-service');

const ROOT = __dirname;
const ASSET_CACHE_REVISION = String(Date.now());
const GEOIP_CITY_DB = process.env.GEOIP_CITY_DB || "";
const geoCache = new Map();
const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const upstreamHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 16,
  timeout: 60000,
});
const upstreamHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 16,
  timeout: 60000,
});

function isPublicIp(ip) {
  if (net.isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a !== 0 && a !== 10 && a !== 127 &&
      !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
      !(a === 192 && b === 168) && !(a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIP(ip) === 6) {
    const normalized = ip.toLowerCase();
    return normalized !== "::1" && !normalized.startsWith("fe80:") &&
      !normalized.startsWith("fc") && !normalized.startsWith("fd");
  }
  return false;
}

function readMmdbValue(ip, pathParts) {
  const result = spawnSync("mmdblookup", ["--file", GEOIP_CITY_DB, "--ip", ip, ...pathParts], {
    encoding: "utf8",
    timeout: 1000,
    maxBuffer: 16 * 1024,
  });
  if (result.error || result.status !== 0) return "";
  const match = result.stdout.match(/^\s*("(?:[^"\\]|\\.)*")\s+</m);
  if (!match) return "";
  try { return JSON.parse(match[1]); } catch { return ""; }
}

function getLocalGeoLocation(ip) {
  if (!GEOIP_CITY_DB || !fs.existsSync(GEOIP_CITY_DB) || !isPublicIp(ip)) return null;
  const cached = geoCache.get(ip);
  if (cached && Date.now() - cached.ts < GEO_CACHE_TTL_MS) return cached.data;

  try {
    const country = readMmdbValue(ip, ["country", "names", "en"]);
    const region = readMmdbValue(ip, ["subdivisions", "0", "names", "en"]);
    const city = readMmdbValue(ip, ["city", "names", "en"]);
    const timezone = readMmdbValue(ip, ["location", "time_zone"]);
    const data = country ? {
      source: "ip_approximate",
      precision: city ? "city_or_region" : "country_or_region",
      country,
      region: region || "",
      city: city || "",
      timezone: timezone || "",
      collected_at: Date.now(),
    } : null;
    geoCache.set(ip, { data, ts: Date.now() });
    return data;
  } catch (e) {
    console.warn("Local GeoLite2 lookup failed:", e.message);
    return null;
  }
}


// ========== VISITOR TRACKING MODULE (ADDED) ==========
const UAParser = require('ua-parser-js');
const visitorTracking = (() => {
  let visitors = [];
  let events = [];
  const DATA_FILE = path.resolve(process.env.VISITOR_DATA_FILE || path.join(ROOT, 'visitors.json'));

  // Load persisted data
  function loadData() {
    try {
      if (fs.existsSync(DATA_FILE)) {
        const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
        visitors = (data.visitors || []).map(v => ({ ...v, site_id: v.site_id || 'default' }));
        events = (data.events || []).map(e => ({ ...e, site_id: e.site_id || 'default' }));
        console.log(`Loaded ${visitors.length} visitors, ${events.length} events`);
      }
    } catch (e) {
      console.error('Error loading visitor data:', e.message);
    }
  }

  // Save data
  function saveData() {
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify({ visitors, events }, null, 2), 'utf8');
    } catch (e) {
      console.error('Error saving visitor data:', e.message);
    }
  }

  function parseDeviceInfo(req) {
    const ua = req.headers['user-agent'] || '';
    const parser = new UAParser(ua);
    const result = parser.getResult();
    return {
      browser: result.browser.name || 'Unknown',
      browser_version: result.browser.version || '',
      os: result.os.name || 'Unknown',
      os_version: result.os.version || '',
      device_type: result.device.type || 'desktop',
      device_vendor: result.device.vendor || '',
      device_model: result.device.model || '',
      user_agent: ua,
      accept_language: req.headers['accept-language'] || '',
      platform: result.os.name || '',
      is_mobile: result.device.type === 'mobile' || result.device.type === 'tablet',
      is_bot: /bot|crawl|spider|scrape|slurp|mediapartners|google|bing|yahoo|baidu/i.test(ua),
    };
  }

  function getIpInfo(req) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = xff || String(req.ip || req.connection?.remoteAddress || '').replace(/^::ffff:/, '');
    return { ip, ip_forwarded: xff || null };
  }

  function generateFingerprint(req, clientFingerprint) {
    if (clientFingerprint) return clientFingerprint;
    const ua = req.headers['user-agent'] || '';
    const ipInfo = getIpInfo(req);
    const lang = req.headers['accept-language'] || '';
    return crypto.createHash('sha256').update(ipInfo.ip + '|' + ua + '|' + lang).digest('hex').substring(0, 16);
  }

  function clampNumber(value, min, max, fallback = null) {
    const number = Number(value);
    return Number.isFinite(number) && number >= min && number <= max ? number : fallback;
  }

  function cleanText(value, maxLength = 120) {
    return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
  }

  function normalizeProfile(params = {}) {
    const profile = params.profile && typeof params.profile === 'object' ? params.profile : {};
    return {
      anonymous_id: cleanText(params.anonymous_id || profile.anonymous_id, 80),
      viewport_width: clampNumber(profile.viewport_width, 1, 10000),
      viewport_height: clampNumber(profile.viewport_height, 1, 10000),
      device_pixel_ratio: clampNumber(profile.device_pixel_ratio, 0.5, 10),
      max_touch_points: clampNumber(profile.max_touch_points, 0, 50),
      connection_type: cleanText(profile.connection_type, 30),
      connection_downlink: clampNumber(profile.connection_downlink, 0, 10000),
      referrer_origin: cleanText(profile.referrer_origin, 300),
      page_title: cleanText(profile.page_title, 200),
    };
  }

  function normalizeConsent(params = {}) {
    const consent = params.consent && typeof params.consent === 'object' ? params.consent : {};
    return {
      optional_tracking: consent.optional_tracking === true,
      precise_location: consent.precise_location === true,
      location_status: ['granted', 'denied', 'unavailable', 'not_requested'].includes(consent.location_status)
        ? consent.location_status : 'not_requested',
      updated_at: Date.now(),
    };
  }

  function trackVisitor(req, params = {}, siteId = 'default') {
    const deviceInfo = parseDeviceInfo(req);
    const ipInfo = getIpInfo(req);
    const fingerprint = generateFingerprint(req, params.fingerprint);
    const profile = normalizeProfile(params);
    const consent = normalizeConsent(params);
    const ipLocation = getLocalGeoLocation(ipInfo.ip);
    const now = Date.now();

    let visitor = visitors.find(v => v.site_id === siteId && v.fingerprint === fingerprint);

    if (visitor) {
      visitor.visit_count++;
      visitor.last_visit = now;
      visitor.last_ip = ipInfo.ip;
      visitor.last_user_agent = deviceInfo.user_agent;
      visitor.profile = { ...(visitor.profile || {}), ...profile };
      visitor.consent = { ...(visitor.consent || {}), ...consent };
      if (ipLocation) visitor.geo = ipLocation;
    } else {
      visitor = {
        id: visitors.length + 1,
        site_id: siteId,
        fingerprint,
        first_visit: now,
        last_visit: now,
        visit_count: 1,
        ...deviceInfo,
        ...ipInfo,
        last_ip: ipInfo.ip,
        screen_width: params.screen_width || null,
        screen_height: params.screen_height || null,
        screen_color_depth: params.screen_color_depth || null,
        timezone: params.timezone || null,
        timezone_offset: params.timezone_offset || null,
        language: params.language || null,
        canvas_fingerprint: params.canvas_fingerprint || null,
        profile,
        consent,
        geo: ipLocation,
        total_time_spent: 0,
        page_views: 0,
        interactions: 0,
        value_score: 0,
        tags: [],
        notes: '',
      };
      visitors.push(visitor);
    }

    saveData();
    return visitor;
  }

  function trackEvent(visitorId, eventData, siteId = 'default') {
    const type = cleanText(eventData.type, 40);
    const allowedTypes = new Set(['pageview', 'time_spent', 'click', 'scroll', 'interact', 'visibility']);
    if (!allowedTypes.has(type)) return null;
    const event = {
      id: events.length + 1,
      visitor_id: visitorId,
      site_id: siteId,
      timestamp: Date.now(),
      type,
      page: cleanText(eventData.page || '/', 500) || '/',
      data: eventData.data && typeof eventData.data === 'object' ? eventData.data : {},
    };

    events.push(event);

    const visitor = visitors.find(v => v.id === visitorId);
    if (visitor) {
      if (eventData.type === 'pageview') visitor.page_views++;
      if (eventData.type === 'time_spent') visitor.total_time_spent += (eventData.data.duration || 0);
      if (['click', 'scroll', 'interact'].includes(eventData.type)) visitor.interactions++;
      visitor.value_score = calculateValueScore(visitor);
    }

    if (events.length > 10000) events = events.slice(-10000);
    saveData();
    return event;
  }

  function calculateValueScore(visitor) {
    let score = 0;
    const hoursSinceVisit = (Date.now() - visitor.last_visit) / 3600000;
    score += hoursSinceVisit < 24 ? 20 : hoursSinceVisit < 168 ? 10 : 5;
    score += visitor.visit_count >= 10 ? 20 : visitor.visit_count >= 5 ? 15 : visitor.visit_count >= 2 ? 10 : 5;
    const minutesSpent = visitor.total_time_spent / 60000;
    score += minutesSpent >= 30 ? 20 : minutesSpent >= 10 ? 15 : minutesSpent >= 3 ? 10 : 5;
    score += visitor.interactions >= 50 ? 20 : visitor.interactions >= 20 ? 15 : visitor.interactions >= 5 ? 10 : 5;
    score += visitor.page_views >= 20 ? 20 : visitor.page_views >= 10 ? 15 : visitor.page_views >= 3 ? 10 : 5;
    if (visitor.is_bot) score = Math.floor(score * 0.1);
    return Math.min(100, score);
  }

  function getAnalyticsSummary(siteId = 'default') {
    const scopedVisitors = visitors.filter(v => (v.site_id || 'default') === siteId);
    const scopedEvents = events.filter(e => (e.site_id || 'default') === siteId);
    const now = Date.now(), day = 86400000;
    const last24h = scopedVisitors.filter(v => now - v.last_visit < day);
    const last7d = scopedVisitors.filter(v => now - v.last_visit < 7 * day);
    const deviceTypes = {}, browsers = {}, oses = {}, countries = {}, consent = { optional_tracking: 0, precise_location: 0 };
    let totalInteractions = 0;

    scopedVisitors.forEach(v => {
      totalInteractions += v.interactions || 0;
      deviceTypes[v.device_type || 'desktop'] = (deviceTypes[v.device_type || 'desktop'] || 0) + 1;
      browsers[v.browser || 'Unknown'] = (browsers[v.browser || 'Unknown'] || 0) + 1;
      oses[v.os || 'Unknown'] = (oses[v.os || 'Unknown'] || 0) + 1;
      const country = v.geo?.country || 'Unknown';
      countries[country] = (countries[country] || 0) + 1;
      if (v.consent?.optional_tracking) consent.optional_tracking++;
      if (v.consent?.precise_location) consent.precise_location++;
    });

    return {
      total_visitors: scopedVisitors.length,
      unique_visitors_24h: last24h.length,
      unique_visitors_7d: last7d.length,
      total_events: scopedEvents.length,
      total_interactions: totalInteractions,
      device_types: deviceTypes,
      browsers: browsers,
      operating_systems: oses,
      countries,
      consent,
      value_distribution: {
        high: scopedVisitors.filter(v => v.value_score >= 70).length,
        medium: scopedVisitors.filter(v => v.value_score >= 40 && v.value_score < 70).length,
        low: scopedVisitors.filter(v => v.value_score < 40).length,
      },
      avg_time_per_visitor: scopedVisitors.length > 0
        ? Math.round(scopedVisitors.reduce((s, v) => s + v.total_time_spent, 0) / scopedVisitors.length / 1000)
        : 0,
      avg_page_views: scopedVisitors.length > 0
        ? Math.round(scopedVisitors.reduce((s, v) => s + v.page_views, 0) / scopedVisitors.length * 10) / 10
        : 0,
    };
  }

  function getVisitors(siteId = 'default', page = 1, limit = 50, sortBy = 'last_visit', order = 'desc') {
    const sorted = visitors.filter(v => (v.site_id || 'default') === siteId).sort((a, b) => {
      const aVal = a[sortBy] || 0;
      const bVal = b[sortBy] || 0;
      return order === 'desc' ? bVal - aVal : aVal - bVal;
    });
    const start = (page - 1) * limit;
    return {
      data: sorted.slice(start, start + limit),
      total: sorted.length,
      page,
      limit,
    };
  }

  function getVisitor(siteId = 'default', id) {
    const visitor = visitors.find(v => v.id === id && (v.site_id || 'default') === siteId);
    if (!visitor) return null;
    const visitorEvents = events.filter(e => e.visitor_id === id && (e.site_id || 'default') === siteId).slice(-200);
    return { visitor, events: visitorEvents };
  }

  loadData();
  return { trackVisitor, trackEvent, getAnalyticsSummary, getVisitors, getVisitor };
})();
// ========== END VISITOR TRACKING MODULE ==========

const CONFIG_FILE = path.resolve(ROOT, process.env.CONFIG_FILE || "config.json");
const ADMIN_PAGE_FILE = path.join(ROOT, "public", "admin.html");
const FALLBACK_CACHE_FILE = path.resolve(process.env.FALLBACK_CACHE_FILE || "/etc/iframe-host/fallback-cache.json");
const UPSTREAM_TIMEOUT_MS = Math.max(100, Math.min(Number(process.env.UPSTREAM_TIMEOUT_MS) || 4000, 30000));
const UPSTREAM_FAILURE_BACKOFF_MS = 30 * 1000;
const FALLBACK_CACHE_MAX_ENTRY_BYTES = 5 * 1024 * 1024;
const FALLBACK_CACHE_MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const TOKENS = new Map();
const aiService = createAiService();
const unavailableUpstreams = new Map();
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

const STRIP_RESPONSE = new Set([
  "x-frame-options",
  "content-security-policy",
  "content-security-policy-report-only",
]);

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate",
  "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade",
]);

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

// ── Config validation ────────────────────────────────────────────────────────

function parseAdminPath(v) {
  const s = String(v || "").trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(s)) throw new Error("admin_path: 1-80 chars [A-Za-z0-9_-]");
  return s;
}

function parseAdminUsername(v) {
  const s = String(v || "").trim();
  if (!/^[A-Za-z0-9._@-]{1,64}$/.test(s)) throw new Error("admin_username: 1-64 chars");
  return s;
}

function parseAdminPassword(v) {
  const s = String(v || "");
  if (s.length < 12) throw new Error("admin_password: at least 12 characters");
  return s;
}

function parseTargetUrl(v) {
  let u;
  try { u = new URL(String(v || "")); } catch { throw new Error("target_url: must be a valid URL"); }
  if (u.protocol !== "https:") throw new Error("target_url: must use https:");
  return u;
}

function parseProxyPrefix(v) {
  if (!v) return "";
  const s = String(v).replace(/\/+$/, "");
  if (s && !/^(\/[A-Za-z0-9._~-]+)+$/.test(s)) {
    throw new Error("proxy_prefix: must be empty or a path like /internal-content");
  }
  return s;
}

function normalizeProxyHost(value) {
  let host = String(value || "").trim().toLowerCase();
  if (!host) return "";
  if (host.includes("://") || /[/\\?#@\s]/.test(host)) {
    throw new Error("proxy_hosts: use bare hostnames such as 666.example.com, not URLs or paths");
  }
  if (host.startsWith("[")) throw new Error("proxy_hosts: IPv6 literals are not supported");
  const colon = host.lastIndexOf(":");
  if (colon !== -1) {
    const port = host.slice(colon + 1);
    if (!/^\d{1,5}$/.test(port)) throw new Error("proxy_hosts: invalid port");
    host = host.slice(0, colon);
  }
  host = host.replace(/\.+$/, "");
  const wildcard = host.startsWith("*.");
  const base = wildcard ? host.slice(2) : host;
  if (!base || base.length > 253) throw new Error("proxy_hosts: hostname length must be 1-253 characters");
  for (const label of base.split(".")) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      throw new Error("proxy_hosts: invalid hostname");
    }
  }
  return wildcard ? "*." + base : base;
}

function parseProxyHosts(value) {
  if (value == null || value === "") return [];
  const list = Array.isArray(value) ? value : (typeof value === "string" ? value.split(/[\s,]+/) : null);
  if (!list) throw new Error("proxy_hosts: must be an array of hostnames");
  const hosts = [];
  for (const item of list) {
    if (typeof item !== "string") throw new Error("proxy_hosts: hostnames must be strings");
    const host = normalizeProxyHost(item);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

function requestHostname(req) {
  const raw = String(req?.headers?.host || "").trim();
  if (!raw) return "";
  try { return normalizeProxyHost(raw); } catch { return ""; }
}

function parseReplaceRules(value) {
  if (!value || !Array.isArray(value)) return [];
  return value.map((r, i) => {
    if (typeof r.pattern !== "string" || !r.pattern) {
      throw new Error(`replace_rules[${i}]: pattern required`);
    }
    if (typeof r.replacement !== "string") {
      throw new Error(`replace_rules[${i}]: replacement required (can be empty string)`);
    }
    const mode = r.mode || "literal";
    if (!["literal", "regex"].includes(mode)) {
      throw new Error(`replace_rules[${i}]: mode must be literal or regex`);
    }
    if (mode === "regex") {
      try { new RegExp(r.pattern); } catch (e) {
        throw new Error(`replace_rules[${i}]: invalid regex — ${e.message}`);
      }
    }
    const scope = r.scope || "all";
    if (!["all", "html", "css", "js", "json"].includes(scope)) {
      throw new Error(`replace_rules[${i}]: scope must be all, html, css, js or json`);
    }
    return { pattern: r.pattern, replacement: r.replacement, mode, scope, comment: r.comment || "" };
  });
}

function readConfigFile() {
  if (!fs.existsSync(CONFIG_FILE)) throw new Error(`Config not found: ${CONFIG_FILE}`);
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); }
  catch (e) { throw new Error(`Config parse error: ${e.message}`); }
}

function parseSiteId(value) {
  const id = String(value || "").trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) throw new Error("site id: 1-64 chars [A-Za-z0-9_-]");
  return id;
}

function parseSiteName(value) {
  const name = String(value || "").trim();
  if (!name || name.length > 120) throw new Error("site name: 1-120 characters");
  return name;
}

function parseAuditProbe(source) {
  // Opt-in only. createAuditStore prunes old files so enabling this cannot
  // fill the disk the way unbounded capture did.
  const enabled = !!(source && typeof source === "object" && source.enabled === true);
  return { enabled };
}

const INJECT_JS_LIMIT = 32 * 1024;

function normalizeInjectJs(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/^\uFEFF/, '');
  if (!trimmed.trim()) return '';
  return trimmed.slice(0, INJECT_JS_LIMIT);
}

const INTERCEPT_BODY_LIMIT = 256 * 1024;

function parseInterceptConfig(source) {
  const raw = source && typeof source === "object" ? source : {};
  const enabled = raw.enabled === true;
  const urlPattern = typeof raw.url_pattern === "string" ? raw.url_pattern.trim() : "";
  const matchMode = raw.match_mode === "literal" ? "literal" : "regex";
  const code = typeof raw.code === "string" ? raw.code : "";
  const statusValue = Number(raw.status);
  const status = Number.isInteger(statusValue) ? Math.max(100, Math.min(statusValue, 599)) : 200;
  const contentType = typeof raw.content_type === "string" && raw.content_type.trim()
    ? raw.content_type.trim() : "application/json; charset=utf-8";
  const headers = {};
  if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
    for (const [key, value] of Object.entries(raw.headers)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        headers[String(key)] = String(value);
      }
    }
  }
  const timeoutMs = Math.max(50, Math.min(Number(raw.timeout_ms) || 1000, 5000));
  if (enabled) {
    if (!urlPattern) throw new Error("intercept: url_pattern is required when enabled");
    if (matchMode === "regex") {
      try { new RegExp(urlPattern); } catch (e) {
        throw new Error(`intercept: invalid regex — ${e.message}`);
      }
    }
    if (!code.trim()) throw new Error("intercept: code is required when enabled");
  }
  return { enabled, urlPattern, matchMode, code, status, contentType, headers, timeoutMs };
}

function serializeIntercept(rule) {
  const value = rule || parseInterceptConfig(null);
  return {
    enabled: value.enabled,
    url_pattern: value.urlPattern,
    match_mode: value.matchMode,
    code: value.code,
    status: value.status,
    content_type: value.contentType,
    headers: value.headers || {},
    timeout_ms: value.timeoutMs,
  };
}

function interceptMatches(rule, upstreamUrl, pathAndQuery) {
  if (rule.matchMode === "literal") {
    return upstreamUrl.includes(rule.urlPattern) || pathAndQuery.includes(rule.urlPattern);
  }
  try {
    const pattern = new RegExp(rule.urlPattern);
    return pattern.test(upstreamUrl) || pattern.test(pathAndQuery);
  } catch { return false; }
}

function parseCookieHeader(header) {
  const cookies = {};
  if (!header || typeof header !== "string") return cookies;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (name) cookies[name] = part.slice(index + 1).trim();
  }
  return cookies;
}

function sanitizeInterceptHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return out;
  for (const [key, value] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]+$/.test(key)) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    if (/[\r\n]/.test(String(value))) continue;
    const lower = key.toLowerCase();
    if (["content-length", "transfer-encoding", "connection", "keep-alive"].includes(lower)) continue;
    out[key] = String(value);
  }
  return out;
}

function readInterceptBody(req, limit) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    let truncated = false;
    req.on("data", chunk => {
      if (size + chunk.length > limit) { truncated = true; return; }
      chunks.push(chunk);
      size += chunk.length;
    });
    req.on("end", () => resolve({ body: Buffer.concat(chunks).toString("utf8"), truncated }));
    req.on("error", () => resolve({ body: Buffer.concat(chunks).toString("utf8"), truncated }));
  });
}

function executeInterceptScript(site, rule, req, parsed, upstreamUrl, body) {
  const sandbox = {
    request: {
      method: req.method,
      url: upstreamUrl,
      path: parsed.pathname,
      query: parsed.search,
      headers: { ...req.headers },
      cookies: parseCookieHeader(req.headers.cookie),
      body,
    },
    site: {
      id: site.id,
      name: site.name,
      target_url: site.targetBase,
      proxy_prefix: site.proxyPrefix,
    },
    console: { log: () => logRuleDebug(site, { direction: "intercept" }, "script_log") },
  };
  const script = new vm.Script(`(function(){ "use strict";\n${rule.code}\n})()`, {
    filename: `intercept-${site.id}.js`,
  });
  return script.runInNewContext(sandbox, {
    timeout: rule.timeoutMs,
    codeGeneration: { strings: false, wasm: false },
  });
}

function sendInterceptResponse(site, rule, result, res) {
  let status = rule.status;
  let contentType = rule.contentType;
  const headers = sanitizeInterceptHeaders(rule.headers);
  let body = "";
  if (typeof result === "string") {
    body = result;
  } else if (result && typeof result === "object") {
    if (Number.isInteger(result.status) && result.status >= 100 && result.status <= 599) status = result.status;
    Object.assign(headers, sanitizeInterceptHeaders(result.headers));
    if (typeof result.content_type === "string" && result.content_type.trim()) contentType = result.content_type.trim();
    if (typeof result.body === "string") {
      body = result.body;
    } else if (result.body !== undefined) {
      body = JSON.stringify(result.body);
      if (typeof result.content_type !== "string") contentType = "application/json; charset=utf-8";
    }
  }
  if (!Object.keys(headers).some(key => key.toLowerCase() === "content-type") && contentType) {
    headers["content-type"] = contentType;
  }
  headers["cache-control"] = "no-store";
  headers["access-control-allow-origin"] = "*";
  headers["access-control-allow-methods"] = "GET, POST, PUT, DELETE, OPTIONS";
  headers["access-control-allow-headers"] = "*";
  headers["access-control-expose-headers"] = "*";
  logRuleDebug(site, { direction: "intercept" }, "completed");
  res.writeHead(status, headers).end(body);
}

async function handleIntercept(site, req, res, parsed, upstreamUrl) {
  const rule = site.intercept;
  let body = "";
  if (!["GET", "HEAD"].includes(req.method)) {
    const captured = await readInterceptBody(req, INTERCEPT_BODY_LIMIT);
    body = captured.body;
  }
  let result;
  try {
    result = executeInterceptScript(site, rule, req, parsed, upstreamUrl, body);
  } catch (e) {
    logRuleDebug(site, { direction: "intercept" }, "error");
    res.writeHead(500, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
      .end(JSON.stringify({ ok: false, error: "intercept script error" }));
    return;
  }
  sendInterceptResponse(site, rule, result, res);
}

const RESPONSE_TARGETS = new Set(["json", "header", "form", "text"]);

function parseResponseRules(value) {
  if (!value || !Array.isArray(value)) return [];
  return value.map((raw, index) => {
    const source = raw && typeof raw === "object" ? raw : {};
    const enabled = source.enabled !== false;
    const urlPattern = typeof source.url_pattern === "string" ? source.url_pattern.trim() : "";
    const matchMode = source.match_mode === "literal" ? "literal" : "regex";
    const direction = source.direction === undefined ? "response" : source.direction;
    if (!["request", "response"].includes(direction)) throw new Error(`response_rules[${index}]: invalid direction`);
    const targets = direction === "request" ? new Set([...RESPONSE_TARGETS, "query"]) : RESPONSE_TARGETS;
    if (source.target !== undefined && !targets.has(source.target)) throw new Error(`response_rules[${index}]: invalid target`);
    const target = targets.has(source.target) ? source.target : "json";
    const key = typeof source.key === "string" ? source.key : "";
    const code = typeof source.code === "string" ? source.code : "";
    const timeoutMs = Math.max(50, Math.min(Number(source.timeout_ms) || 1000, 5000));
    if (enabled) {
      if (!urlPattern) throw new Error(`response_rules[${index}]: url_pattern is required when enabled`);
      if (!key) throw new Error(`response_rules[${index}]: key is required when enabled`);
      if (!code.trim()) throw new Error(`response_rules[${index}]: code is required when enabled`);
      if (matchMode === "regex") {
        try { new RegExp(urlPattern); } catch (e) {
          throw new Error(`response_rules[${index}]: invalid url regex — ${e.message}`);
        }
      }
      if (target === "text") {
        try { new RegExp(key); } catch (e) {
          throw new Error(`response_rules[${index}]: invalid text regex — ${e.message}`);
        }
      }
    }
    return { enabled, direction, urlPattern, matchMode, target, key, code, timeoutMs };
  });
}

function serializeResponseRules(rules) {
  return (rules || []).map(rule => ({
    enabled: rule.enabled,
    direction: rule.direction || "response",
    url_pattern: rule.urlPattern,
    match_mode: rule.matchMode,
    target: rule.target,
    key: rule.key,
    code: rule.code,
    timeout_ms: rule.timeoutMs,
  }));
}

function buildScriptRequest(req, parsed, upstreamUrl) {
  return {
    method: req.method,
    url: upstreamUrl,
    path: parsed.pathname,
    query: parsed.search,
    headers: { ...req.headers },
    cookies: parseCookieHeader(req.headers.cookie),
  };
}

const scriptDebugRates = new Map();
function logRuleDebug(site, rule, event) {
  if (!site.debugEnabled) return;
  const minute = Math.floor(Date.now() / 60000);
  let rate = scriptDebugRates.get(site.id);
  if (!rate || rate.minute !== minute) {
    if (!scriptDebugRates.has(site.id) && scriptDebugRates.size >= 200) scriptDebugRates.delete(scriptDebugRates.keys().next().value);
    rate = { minute, count: 0 };
    scriptDebugRates.set(site.id, rate);
  }
  if (rate.count >= 60) return;
  rate.count++;
  console.log(`[value-rule] site=${site.id} direction=${rule.direction || "response"} target=${rule.target || "script"} event=${event}`);
}

function runResponseValueScript(site, rule, value, context) {
  const sandbox = {
    value,
    key: rule.key,
    request: context.request,
    response: context.response,
    site: {
      id: site.id,
      name: site.name,
      target_url: site.targetBase,
      proxy_prefix: site.proxyPrefix,
    },
    console: { log: () => logRuleDebug(site, rule, "script_log") },
  };
  const script = new vm.Script(`(function(){ "use strict";\n${rule.code}\n})()`, {
    filename: `response-${site.id}-${rule.target}.js`,
  });
  logRuleDebug(site, rule, "started");
  const result = script.runInNewContext(sandbox, {
    timeout: rule.timeoutMs,
    codeGeneration: { strings: false, wasm: false },
  });
  logRuleDebug(site, rule, "completed");
  return result;
}

function applyResponseHeaderRules(outHeaders, upstreamHeaders, rules, site, context) {
  for (const rule of rules) {
    const lower = rule.key.toLowerCase();
    if (["content-length", "transfer-encoding", "connection", "keep-alive"].includes(lower)) continue;
    const source = upstreamHeaders[lower];
    if (Array.isArray(source)) continue;
    const current = source === undefined ? undefined : String(source);
    let value;
    try {
      value = runResponseValueScript(site, rule, current === undefined ? "" : current, context);
    } catch (e) {
      logRuleDebug(site, rule, "error");
      continue;
    }
    if (value === undefined) continue;
    const outputKey = Object.keys(outHeaders).find(key => key.toLowerCase() === lower) || rule.key;
    if (value === null) { delete outHeaders[outputKey]; continue; }
    const text = String(value);
    if (/[\r\n]/.test(text)) continue;
    outHeaders[outputKey] = text;
  }
}

function applyResponseBodyRules(text, contentType, rules, site, context) {
  let output = text;
  const jsonRules = rules.filter(rule => rule.target === "json");
  const formRules = rules.filter(rule => rule.target === "form");
  const textRules = rules.filter(rule => rule.target === "text");
  if (jsonRules.length && /json/i.test(contentType)) {
    let data;
    try { data = JSON.parse(output); } catch { data = undefined; }
    if (data !== undefined) {
      for (const rule of jsonRules) {
        if (isWildcardPath(rule.key)) {
          // Arrays: run the script once per matched element, e.g. data.items[*].pay_amount
          try {
            applyJsonPath(data, rule.key, current => {
              try {
                return runResponseValueScript(site, rule, current, context);
              } catch (e) {
                logRuleDebug(site, rule, "error");
                return undefined;
              }
            });
          } catch (e) {
            logRuleDebug(site, rule, "error");
          }
          continue;
        }
        let value;
        try {
          value = runResponseValueScript(site, rule, getJsonPath(data, rule.key), context);
        } catch (e) {
          logRuleDebug(site, rule, "error");
          continue;
        }
        if (value !== undefined) setJsonPath(data, rule.key, value);
      }
      output = JSON.stringify(data);
    }
  }
  if (formRules.length && /x-www-form-urlencoded/i.test(contentType)) {
    const params = new URLSearchParams(output);
    for (const rule of formRules) {
      const current = params.has(rule.key) ? params.get(rule.key) : "";
      let value;
      try {
        value = runResponseValueScript(site, rule, current, context);
      } catch (e) {
        logRuleDebug(site, rule, "error");
        continue;
      }
      if (value === undefined) continue;
      if (value === null) params.delete(rule.key);
      else params.set(rule.key, typeof value === "string" ? value : JSON.stringify(value));
    }
    output = params.toString();
  }
  for (const rule of textRules) {
    let pattern;
    try { pattern = new RegExp(rule.key); } catch { continue; }
    output = output.replace(pattern, (...args) => {
      const match = args[0];
      const groups = args.slice(0, args.length - 2);
      const hasGroup = groups.length > 1 && groups[1] !== undefined;
      const current = hasGroup ? groups[1] : match;
      let value;
      try {
        value = runResponseValueScript(site, rule, current, context);
      } catch (e) {
        logRuleDebug(site, rule, "error");
        return match;
      }
      if (value === undefined) return match;
      const replacement = value === null ? "" : String(value);
      if (!hasGroup) return replacement;
      const index = match.indexOf(groups[1]);
      if (index < 0) return replacement;
      return match.slice(0, index) + replacement + match.slice(index + groups[1].length);
    });
  }
  return output;
}

function injectCustomSiteScript(html, site) {
  const code = site && typeof site.injectJs === 'string' ? site.injectJs : '';
  if (!code.trim()) return html;
  // Escape closing script tags so injected code cannot break out of the
  // wrapper and corrupt the surrounding document.
  const safe = code.replace(/<\/script/gi, '<\\/script');
  const tag = '<script data-ih-site-inject="' + (site.id || '') + '">\n' + safe + '\n</script>';
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, tag + '</body>') : html + tag;
}

function normalizeSite(raw, index = 0) {
  const source = raw && typeof raw === "object" ? raw : {};
  const tu = parseTargetUrl(source.target_url);
  const prefix = parseProxyPrefix(source.proxy_prefix);
  const oauthBypassPaths = Array.isArray(source.oauth_bypass_paths)
    ? source.oauth_bypass_paths.filter(p => typeof p === "string" && p.startsWith("/")) : [];
  return {
    id: parseSiteId(source.id || `site-${index + 1}`),
    name: parseSiteName(source.name || source.target_url || `Site ${index + 1}`),
    enabled: source.enabled !== false,
    debugEnabled: source.debug_enabled === true,
    valueRulesEnabled: source.value_rules_enabled !== false,
    targetBase: tu.toString().replace(/\/$/, ""),
    targetOrigin: tu.origin,
    proxyPrefix: prefix,
    proxyHosts: parseProxyHosts(source.proxy_hosts),
    replaceRules: parseReplaceRules(source.replace_rules),
    oauthBypassPaths,
    rewriteRequestHeaders: source.rewrite_request_headers !== false,
    auditProbe: parseAuditProbe(source.audit_probe),
    intercept: parseInterceptConfig(source.intercept),
    responseRules: parseResponseRules(source.response_rules),
    captcha: normalizeCaptcha(source.captcha),
    apiProxy: normalizeApiProxy(source.api_proxy),
    externalCallback: normalizeCallback(source.external_callback),
    monitor: normalizeSiteMonitor(source.monitor, tu.toString()),
    payment: normalizePaymentConfig(source.payment),
    injectJs: normalizeInjectJs(source.inject_js),
  };
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const port = parseInt(String(source.port || 3030), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port: 1-65535");
  const adminPath = parseAdminPath(process.env.ADMIN_PATH || source.admin_path);
  const rawSites = Array.isArray(source.sites) && source.sites.length ? source.sites : [{
    id: "default",
    name: source.site_name || "Default site",
    enabled: true,
    target_url: source.target_url,
    proxy_prefix: process.env.PROXY_PREFIX !== undefined ? process.env.PROXY_PREFIX : source.proxy_prefix,
    replace_rules: source.replace_rules,
    oauth_bypass_paths: source.oauth_bypass_paths,
    rewrite_request_headers: source.rewrite_request_headers,
    debug_enabled: source.debug_enabled,
    value_rules_enabled: source.value_rules_enabled,
    api_proxy: source.api_proxy,
    external_callback: source.external_callback,
    audit_probe: source.audit_probe,
  }];
  const sites = rawSites.map(normalizeSite);
  const ids = new Set(), prefixes = new Set(), hosts = new Set();
  for (const site of sites) {
    if (ids.has(site.id)) throw new Error("site ids must be unique");
    ids.add(site.id);
    if (site.proxyPrefix === `/${adminPath}` || site.proxyPrefix.startsWith(`/${adminPath}/`)) {
      throw new Error("site proxy_prefix conflicts with admin path");
    }
    // An empty prefix plus one or more hostnames means "domain only". Such a
    // site must not claim the root path, or every root request would be ambiguous.
    const claimsRootPrefix = site.proxyPrefix !== "" || site.proxyHosts.length === 0;
    if (claimsRootPrefix) {
      if (prefixes.has(site.proxyPrefix)) throw new Error("site proxy_prefix values must be unique");
      prefixes.add(site.proxyPrefix);
    }
    for (const host of site.proxyHosts) {
      if (hosts.has(host)) throw new Error("site proxy_hosts values must be unique");
      hosts.add(host);
    }
  }
  if (!sites.some(site => site.enabled)) throw new Error("at least one site must be enabled");
  return {
    version: 2,
    adminPassword: parseAdminPassword(process.env.ADMIN_PASSWORD || source.admin_password),
    adminPath,
    adminUsername: parseAdminUsername(process.env.ADMIN_USERNAME || source.admin_username || "admin"),
    bindHost: process.env.BIND_HOST || source.bind_host || "0.0.0.0",
    port: parseInt(process.env.PORT || port, 10),
    sites,
    auditMaxBodyBytes: Math.max(1024, Math.min(Number(source.audit_max_body_bytes) || 1024 * 1024, 10 * 1024 * 1024)),
    auditTypes: parseAuditTypes(source.audit_types),
    ai: normalizeAiConfig(source.ai),
  };
}

function loadConfig() { return normalizeConfig(readConfigFile()); }

function serializeSite(site) {
  return {
    id: site.id, name: site.name, enabled: site.enabled,
    debug_enabled: site.debugEnabled === true,
    value_rules_enabled: site.valueRulesEnabled !== false,
    target_url: site.targetBase, proxy_prefix: site.proxyPrefix,
    proxy_hosts: site.proxyHosts || [],
    replace_rules: site.replaceRules, oauth_bypass_paths: site.oauthBypassPaths || [],
    rewrite_request_headers: site.rewriteRequestHeaders !== false,
    audit_probe: { enabled: site.auditProbe?.enabled === true },
    intercept: serializeIntercept(site.intercept),
    response_rules: serializeResponseRules(site.responseRules),
    captcha: site.captcha,
    api_proxy: site.apiProxy,
    external_callback: site.externalCallback,
    monitor: site.monitor,
    payment: site.payment,
    inject_js: site.injectJs || "",
  };
}

function serializeConfig(c) {
  return {
    version: 2, port: c.port, bind_host: c.bindHost, admin_path: c.adminPath,
    admin_username: c.adminUsername, admin_password: c.adminPassword,
    audit_max_body_bytes: c.auditMaxBodyBytes, audit_types: c.auditTypes,
    ai: serializeAiConfig(c.ai),
    sites: c.sites.map(serializeSite),
  };
}

function writeConfig(c) {
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(serializeConfig(c), null, 2) + "\n", "utf8");
  fs.renameSync(tmp, CONFIG_FILE);
  // The config may hold an optional AI key. Keep it private on disk.
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch {}
}

function persistLegacyConfigMigration() {
  const raw = readConfigFile();
  if (Array.isArray(raw.sites) && raw.sites.length) return;

  // Validate the legacy input before making any persistent migration changes.
  const migrated = normalizeConfig(raw);
  const backup = `${CONFIG_FILE}.legacy-${Date.now()}.bak`;
  fs.copyFileSync(CONFIG_FILE, backup, fs.constants.COPYFILE_EXCL);
  try { fs.chmodSync(backup, 0o600); } catch {}
  writeConfig(migrated);
  console.log(`Migrated legacy configuration to version 2; backup: ${backup}`);
}

function loadAndMigrateConfig() {
  persistLegacyConfigMigration();
  return loadConfig();
}

function toPublicSite(site) {
  // Deep clone first: serializeSite returns some nested objects by reference
  // (e.g. payment), so redacting in place would wipe the live config.
  const out = JSON.parse(JSON.stringify(serializeSite(site)));
  // Never echo the payment password back to the browser. The admin form shows a
  // "leave blank to keep" placeholder; the real value stays in config on disk
  // and (preferably) in an environment variable resolved at dispatch time.
  if (out && out.payment && out.payment.recharge) {
    out.payment.recharge.auto_pay_password = '';
  }
  return out;
}
function toPublicConfig(c) {
  return {
    version: c.version, admin_path: c.adminPath, admin_username: c.adminUsername,
    audit_max_body_bytes: c.auditMaxBodyBytes, audit_types: c.auditTypes, sites: c.sites.map(toPublicSite),
  };
}

const PUBLIC_TRACK_PATH = "/__ih/track";

function findSiteByPrefix(config, pathname) {
  return config.sites.filter(site => site.enabled &&
    (site.proxyPrefix !== "" || (site.proxyHosts || []).length === 0) &&
    (site.proxyPrefix === "" || pathname === site.proxyPrefix || pathname.startsWith(site.proxyPrefix + "/")))
    .sort((a, b) => b.proxyPrefix.length - a.proxyPrefix.length)[0] || null;
}

function hostPatternMatches(pattern, host) {
  if (!pattern || !host) return false;
  if (!pattern.startsWith("*.")) return pattern === host;
  const suffix = pattern.slice(1);
  return host.endsWith(suffix) && host.length > suffix.length;
}

function findSiteByHost(config, host) {
  if (!host) return null;
  let exact = null, wildcard = null, wildcardLength = -1;
  for (const site of config.sites) {
    if (!site.enabled) continue;
    for (const pattern of site.proxyHosts || []) {
      if (!pattern.startsWith("*.")) {
        if (pattern === host && !exact) exact = site;
        continue;
      }
      if (hostPatternMatches(pattern, host) && pattern.length > wildcardLength) {
        wildcard = site;
        wildcardLength = pattern.length;
      }
    }
  }
  return exact || wildcard;
}

function findSiteForRequest(config, req, pathname) {
  const hostSite = findSiteByHost(config, requestHostname(req));
  if (hostSite) {
    // Domain routing keeps the upstream path exactly as received. The proxy
    // rewrite layer must use an empty prefix so "/login" stays "/login".
    return { site: hostSite.proxyPrefix ? { ...hostSite, proxyPrefix: "" } : hostSite, hostMatched: true };
  }
  return { site: findSiteByPrefix(config, pathname), hostMatched: false };
}

function getSite(config, siteId) {
  const id = parseSiteId(siteId);
  const site = config.sites.find(candidate => candidate.id === id);
  if (!site) throw new Error("site not found");
  return site;
}

function buildConfigWithSite(config, siteId, source) {
  const raw = serializeConfig(config);
  const index = raw.sites.findIndex(site => site.id === siteId);
  if (index < 0) throw new Error("site not found");
  const previous = raw.sites[index];
  raw.sites[index] = { ...previous, ...source, id: siteId };
  // The payment password is never echoed back to the browser, so a blank field
  // means "keep the saved value" instead of "clear it". A non-blank value
  // replaces it. Env-var resolution still wins at dispatch time.
  const nextRecharge = raw.sites[index].payment && raw.sites[index].payment.recharge;
  const prevRecharge = previous && previous.payment && previous.payment.recharge;
  if (nextRecharge && prevRecharge) {
    if (nextRecharge.auto_pay_password === undefined || String(nextRecharge.auto_pay_password).trim() === "") {
      nextRecharge.auto_pay_password = prevRecharge.auto_pay_password || "";
    }
  }
  return normalizeConfig(raw);
}

function siteFromRequest(config, req, res) {
  const siteId = String(req.params.siteId || "");
  try { return getSite(config, siteId); }
  catch (e) { res.status(404).json({ ok: false, message: e.message }); return null; }
}

// ── Auth ─────────────────────────────────────────────────────────────────────

function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function pruneTokens() {
  const now = Date.now();
  for (const [t, ts] of TOKENS) { if (now - ts > TOKEN_TTL_MS) TOKENS.delete(t); }
}

function issueToken() {
  const t = crypto.randomBytes(24).toString("hex");
  TOKENS.set(t, Date.now());
  return t;
}

function ensureAuth(req, res, next) {
  const t = String(req.headers.authorization || "").replace(/^Bearer /, "");
  if (!t || !TOKENS.has(t)) return res.status(401).json({ ok: false, message: "unauthorized" });
  TOKENS.set(t, Date.now());
  res.setHeader("Cache-Control", "no-store");
  next();
}

// ── Content rewriting ────────────────────────────────────────────────────────

function applyRules(text, rules, scope = "all") {
  for (const rule of rules) {
    if (rule.scope && rule.scope !== "all" && rule.scope !== scope) continue;
    if (rule.mode === "regex") {
      try { text = text.replace(new RegExp(rule.pattern, "g"), rule.replacement); } catch {}
    } else {
      text = text.split(rule.pattern).join(rule.replacement);
    }
  }
  return text;
}

// Rewrite a single URL value (href/src/url() argument)
function rewriteSingleUrl(u, origin, prefix) {
  const t = u.trim();
  if (prefix && (t === prefix || t.startsWith(prefix + "/"))) return u;
  if (/^(?:https?:)?\/\//i.test(t)) {
    try {
      const target = new URL(origin);
      const candidate = new URL(t, target);
      if (/^https?:$/i.test(candidate.protocol) && candidate.host === target.host) {
        return prefix + (candidate.pathname + candidate.search + candidate.hash || "/");
      }
    } catch {}
  }
  if (t === origin) return prefix ? `${prefix}/` : "/";
  if (t.startsWith(origin + "/")) return prefix + t.slice(origin.length) || "/";
  const sr = "//" + new URL(origin).host;
  if (t === sr) return prefix ? `${prefix}/` : "/";
  if (t.startsWith(sr + "/")) return prefix + t.slice(sr.length);
  if (t.startsWith("/") && !t.startsWith("//")) return prefix + t;
  return u;
}

function suppressForcedLandingPopups(html) {
  // Some WordPress themes inject unconditional window.onload popups. In a
  // proxied fallback page those overlays can hide the entire site indefinitely.
  return html.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (match, script) => {
    const opensSystemNotice = /#modal-system-notice/.test(script) && /\.modal\s*\(\s*['"]show['"]\s*\)/.test(script);
    const opensSignIn = /window\.onload/.test(script) && /\.signin-loader:first/.test(script);
    return opensSystemNotice || opensSignIn ? "" : match;
  });
}

function rewriteHtml(html, origin, prefix, rules, adminPath, siteId) {
  const eo = escapeRe(origin);
  const eh = escapeRe(new URL(origin).host);

  // Apply replace_rules FIRST, before URL rewriting, so rules can match original full URLs
  html = applyRules(html, rules, "html");
  html = suppressForcedLandingPopups(html);

  // Remove existing base, inject ours so relative URLs resolve correctly
  html = html.replace(/<base\b[^>]*>/gi, "");
  if (prefix) html = html.replace(/(<head\b[^>]*>)/i, `$1<base href="${prefix}/">`);

  // Full origin URLs in text/attributes
  html = html.replace(new RegExp(eo + "(/[^\"'<>\\s]*)", "g"), (_, p) => prefix + p);
  html = html.replace(new RegExp(eo + "(?=[\"'\\s<>]|$)", "g"), prefix || "/");
  html = html.replace(new RegExp("https?:\\/\\/" + eh + "(/[^\"'<>\\s]*)", "gi"), (_, p) => prefix + p);
  html = html.replace(new RegExp("https?:\\/\\/" + eh + "(?=[\"'\\s<>]|$)", "gi"), prefix || "/");

  // Protocol-relative origin
  html = html.replace(new RegExp("(^|[^:])//" + eh + "(/[^\"'<>\\s]*)", "gi"), (_, before, p) => before + prefix + p);
  html = html.replace(new RegExp("(^|[^:])//" + eh + "(?=[\"'\\s<>]|$)", "gi"), (_, before) => before + (prefix || "/"));

  // Absolute paths in common attributes — skip paths already carrying the prefix
  if (prefix) {
    html = html.replace(
      /((?:href|src|action|data-src|data-href|content)=["'])(\/(?!\/)[^"']*)/gi,
      (m, a, p) => (p === prefix || p.startsWith(prefix + "/")) ? m : `${a}${prefix}${p}`
    );
    // srcset with space-separated entries
    html = html.replace(/(srcset=["'])([^"']+)/gi, (_, a, v) => {
      const rw = v.replace(/(\/(?!\/)[^\s,]+)/g,
        m => (m === prefix || m.startsWith(prefix + "/")) ? m : prefix + m);
      return a + rw;
    });
  }

  // url() in inline style attributes — skip already-prefixed paths
  html = html.replace(/(style=["'][^"']*url\()(['"]?)(\/(?!\/)[^'")]+)\2([^"']*["'])/gi,
    (m) => m.replace(/url\((['"]?)(\/(?!\/)[^'")]+)\1\)/g,
      (_, q, u) => (u === prefix || u.startsWith(prefix + "/"))
        ? `url(${q}${u}${q})`
        : `url(${q}${prefix}${u}${q})`));

  // Rewrite relative-path URLs in attribute values (e.g. href="style.css" → href="/prefix/style.css")
  // Runs after absolute-path pass so only bare relative paths remain
  if (prefix) {
    html = html.replace(
      /((?:href|src|action|data-src|data-href)=["'])([A-Za-z0-9_~.-][^"']*)/gi,
      (m, a, p) => /^[A-Za-z][A-Za-z0-9+.-]*:/.test(p) ? m : `${a}${prefix}/${p}`
    );
  }

  // Strip Cloudflare cdn-cgi challenge scripts (they can't work through a proxy domain)
  html = html.replace(/<script\b[^>]*\bsrc=["'][^"']*\/cdn-cgi\/[^"']*["'][^>]*><\/script>/gi, "");

  // Rewrite base64-encoded data-stealth attributes (used by stealthOpen() for downloads)
  // These bypass normal href rewriting since the URL is encoded
  html = html.replace(/data-stealth=["']([A-Za-z0-9+/=]+)["']/gi, (m, b64) => {
    try {
      let decoded = Buffer.from(b64, "base64").toString("utf8");
      // Apply replace_rules to the decoded URL
      decoded = applyRules(decoded, rules, "html");
      // Re-encode and return
      const newB64 = Buffer.from(decoded, "utf8").toString("base64");
      return `data-stealth="${newB64}"`;
    } catch { return m; }
  });

  // Inject path-prefix fix + first-party anonymous analytics.
  // Tracking always posts to PUBLIC_TRACK_PATH so root-prefix sites cannot swallow it.
  // When this site is mounted under a non-root prefix, absolute-path fetch/XHR/WebSocket
  // calls are rewritten so SPA APIs keep working.
  const trackScript = `<script>(function(){
    var prefix=${JSON.stringify(prefix || "")};
    if(prefix){
      function withPrefix(url){
        if(typeof url!=='string' || !url) return url;
        if(url.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) return url;
        if(url.startsWith(prefix + '/') || url === prefix) return url;
        if(url.startsWith('/__ih/') || url.startsWith('/internal-content-admin')) return url;
        if(url.startsWith('/')) return prefix + url;
        return url;
      }
      function prefixResource(node){
        if(!node || !node.tagName) return node;
        var tag=String(node.tagName).toLowerCase();
        if(tag!=='script' && tag!=='link' && tag!=='img' && tag!=='source') return node;
        ['src','href'].forEach(function(name){
          var value=node.getAttribute&&node.getAttribute(name);
          if(value && value.startsWith('/') && !value.startsWith(prefix+'/') && !value.startsWith('/__ih/')) node.setAttribute(name,withPrefix(value));
        });
        return node;
      }
      var appendChild=Element.prototype.appendChild;
      Element.prototype.appendChild=function(node){return appendChild.call(this,prefixResource(node));};
      var insertBefore=Element.prototype.insertBefore;
      Element.prototype.insertBefore=function(node,ref){return insertBefore.call(this,prefixResource(node),ref);};
      var ofetch=window.fetch;
      if(typeof ofetch==='function'){
        window.fetch=function(input, init){
          if(typeof input==='string') input=withPrefix(input);
          else if(input && typeof Request!=='undefined' && input instanceof Request){
            var next=withPrefix(input.url);
            if(next!==input.url) input=new Request(next, input);
          }
          return ofetch.call(this, input, init);
        };
      }
      if(window.XMLHttpRequest && window.XMLHttpRequest.prototype){
        var oopen=window.XMLHttpRequest.prototype.open;
        window.XMLHttpRequest.prototype.open=function(method, url){
          arguments[1]=withPrefix(url);
          return oopen.apply(this, arguments);
        };
      }
      if(window.WebSocket){
        var OWS=window.WebSocket;
        window.WebSocket=function(url, protocols){
          if(typeof url==='string' && url.startsWith('/') && !url.startsWith(prefix + '/') && !url.startsWith('/__ih/')) url=prefix + url;
          return protocols===undefined ? new OWS(url) : new OWS(url, protocols);
        };
        window.WebSocket.prototype=OWS.prototype;
      }
    }
    var endpoint=${JSON.stringify(PUBLIC_TRACK_PATH)}, siteId=${JSON.stringify(siteId)}, started=Date.now(), scrollMarks={};
    function storageGet(key){try{return localStorage.getItem(key)||'';}catch(e){return '';}}
    function storageSet(key,value){try{localStorage.setItem(key,value);}catch(e){}}
    var anonymousId=storageGet('proxyVisitorId');
    if(!anonymousId){anonymousId='v-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10);storageSet('proxyVisitorId',anonymousId);}
    function profile(){var c=navigator.connection||navigator.mozConnection||navigator.webkitConnection||{};return {anonymous_id:anonymousId,viewport_width:window.innerWidth||0,viewport_height:window.innerHeight||0,device_pixel_ratio:window.devicePixelRatio||1,max_touch_points:navigator.maxTouchPoints||0,connection_type:c.effectiveType||'',connection_downlink:c.downlink||0,referrer_origin:(function(){try{return document.referrer?new URL(document.referrer).origin:'';}catch(e){return '';}})(),page_title:document.title||''};}
    function send(type,data){data=data||{};data.fingerprint=anonymousId;data.screen_width=screen.width||0;data.screen_height=screen.height||0;data.screen_color_depth=screen.colorDepth||0;data.timezone=(Intl.DateTimeFormat().resolvedOptions().timeZone)||'';data.timezone_offset=new Date().getTimezoneOffset();data.language=navigator.language||'';data.profile=profile();data.consent={optional_tracking:true,precise_location:false,location_status:'not_requested'};fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},keepalive:true,body:JSON.stringify({site_id:siteId,type:type,page:location.href,data:data})}).catch(function(){});}
    send('pageview');
    window.addEventListener('scroll',function(){var max=Math.max(document.body.scrollHeight,document.documentElement.scrollHeight)-window.innerHeight;if(max<=0)return;var percent=Math.min(100,Math.floor(window.scrollY/max*100));[25,50,75,100].forEach(function(mark){if(percent>=mark&&!scrollMarks[mark]){scrollMarks[mark]=true;send('scroll',{depth:mark});}});},{passive:true});
    document.addEventListener('visibilitychange',function(){send('visibility',{state:document.visibilityState});});
    window.addEventListener('pagehide',function(){send('time_spent',{duration:Math.max(0,Date.now()-started)});});
  })();</script>`;
  if (html.includes("</body>")) {
    html = html.replace(/<\/body>/i, trackScript + "</body>");
  } else {
    html += trackScript;
  }

  return html;
}

function rewriteCss(css, origin, prefix, rules) {
  const eo = escapeRe(origin);
  const eh = escapeRe(new URL(origin).host);
  const originHost = new URL(origin).host;

  // Apply replace_rules FIRST before URL rewriting
  css = applyRules(css, rules, "css");

  // Route external (non-origin) @import url() through our /--ext-cdn/ handler.
  // Prevents render-blocking when the CDN is unreachable (e.g. Google Fonts in China).
  css = css.replace(/@import\s+url\((['"]?)(https?:\/\/[^'")]+)\1\)/gi, (m, q, extUrl) => {
    try {
      const eu = new URL(extUrl);
      if (eu.host === originHost) return m; // same origin — leave for url() pass below
      const ep = `${prefix}/--ext-cdn/?h=${encodeURIComponent(eu.host)}&p=${encodeURIComponent(eu.pathname + eu.search)}`;
      return `@import url(${q}${ep}${q})`;
    } catch { return m; }
  });

  // url() — the main fix for broken layout
  css = css.replace(/url\((['"]?)([^'")]+)\1\)/gi, (m, q, u) => {
    // Skip URLs already routed through --ext-cdn (prevent double-rewriting)
    if (u.includes("--ext-cdn")) return m;
    const rw = rewriteSingleUrl(u, origin, prefix);
    return rw === u ? m : `url(${q}${rw}${q})`;
  });

  // @import
  css = css.replace(/@import\s+(['"])([^'"]+)\1/gi, (_, q, u) =>
    `@import ${q}${rewriteSingleUrl(u, origin, prefix)}${q}`);

  // Full origin and protocol-relative URLs remaining in text
  css = css.replace(new RegExp(eo + "(/[^\"'<>\\s;,)]*)", "g"), (_, p) => prefix + p);
  css = css.replace(new RegExp("//" + eh + "(/[^\"'<>\\s;,)]*)", "g"), (_, p) => prefix + p);

  return css;
}

function rewriteJs(js, origin, prefix, rules) {
  const originUrl = new URL(origin);
  const originHost = originUrl.host;
  const originHostname = originUrl.hostname;

  // Apply custom replace_rules first
  js = applyRules(js, rules, "js");

  // Rewrite hardcoded domain checks in JS (common patterns)
  // 1. window.location.hostname === 'example.com'
  const hostPattern = new RegExp(
    `(window\\.location\\.hostname\\s*[!=]==?\\s*)(['"\`])${escapeRe(originHostname)}\\2`,
    "gi"
  );
  js = js.replace(hostPattern, `$1$2${originHostname}$2`); // Keep original for now, can be proxy domain

  // 2. window.location.host === 'example.com:443'
  const hostPortPattern = new RegExp(
    `(window\\.location\\.host\\s*[!=]==?\\s*)(['"\`])${escapeRe(originHost)}\\2`,
    "gi"
  );
  js = js.replace(hostPortPattern, `$1$2${originHost}$2`);

  // 3. Rewrite full origin URLs in string literals (but NOT in comments)
  const eo = escapeRe(origin);
  js = js.replace(new RegExp(`(['"\`])${eo}(/[^'"\\s\`]*)\\1`, "g"), `$1${prefix}$2$1`);

  // 4. Protocol-relative URLs
  const eh = escapeRe(originHost);
  js = js.replace(new RegExp(`(['"\`])//${eh}(/[^'"\\s\`]*)\\1`, "g"), `$1${prefix}$2$1`);

  return js;
}

function rewriteJson(json, origin, prefix, rules) {
  function rewriteValue(value) {
    if (typeof value === "string") {
      // Apply configured replacements before same-origin URL collapsing. A
      // rule that maps the upstream host to the proxy host must still see the
      // original absolute URL; otherwise the proxy turns it into "/" first.
      return rewriteSingleUrl(applyRules(value, rules, "json"), origin, prefix);
    }
    if (Array.isArray(value)) return value.map(rewriteValue);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteValue(item)]));
    }
    return value;
  }

  try {
    return JSON.stringify(rewriteValue(JSON.parse(json)));
  } catch {
    return applyRules(json, rules, "json");
  }
}

function rewriteLocation(loc, origin, prefix) {
  if (loc.startsWith('/') && !loc.startsWith('//')) {
    if (!prefix || loc === prefix || loc.startsWith(prefix + '/') || loc.startsWith(prefix + '?') || loc.startsWith(prefix + '#')) return loc;
    return prefix + loc;
  }
  if (/^(?:https?:)?\/\//i.test(loc)) {
    try {
      const target = new URL(origin);
      const candidate = new URL(loc, target);
      if (/^https?:$/i.test(candidate.protocol) && candidate.host === target.host) {
        const suffix = candidate.pathname + candidate.search + candidate.hash;
        return (prefix + suffix) || "/";
      }
    } catch {}
  }
  if (loc.startsWith(origin)) return (prefix + loc.slice(origin.length)) || "/";
  const h = new URL(origin).host;
  const sr = "//" + h;
  if (loc.startsWith(sr + "/") || loc === sr) return (prefix + loc.slice(sr.length)) || "/";
  return loc;
}

function bufferAndRewrite(proxyRes, res, outHeaders, rewriteFn, onComplete, errorCode) {
  delete outHeaders["content-length"];
  delete outHeaders["content-encoding"];
  const enc = (proxyRes.headers["content-encoding"] || "").toLowerCase();
  let body = proxyRes;
  if (enc === "gzip") body = proxyRes.pipe(zlib.createGunzip());
  else if (enc === "br") body = proxyRes.pipe(zlib.createBrotliDecompress());
  else if (enc === "deflate") body = proxyRes.pipe(zlib.createInflate());

  const chunks = [];
  body.on("data", chunk => chunks.push(chunk));
  body.on("end", () => {
    const fail = () => {
      if (!res.headersSent) {
        if (errorCode) res.status(502).set('Cache-Control', 'no-store').json({ error: errorCode });
        else res.writeHead(502).end();
      }
    };
    Promise.resolve()
      .then(() => rewriteFn(Buffer.concat(chunks).toString("utf8")))
      .then(text => {
        const result = Buffer.from(text, "utf8");
        res.writeHead(proxyRes.statusCode, outHeaders);
        res.end(result);
        if (onComplete) setImmediate(() => onComplete(result, "rewritten_client_body"));
      })
      .catch(fail);
  });
  body.on("error", () => { if (!res.headersSent) res.writeHead(502).end(); });
}

function isTextContentType(contentType) {
  return /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded))/.test(String(contentType || "").toLowerCase());
}

function safeAuditHeaders(headers) {
  const allowed = new Set(["accept", "content-type", "content-length", "origin", "referer", "user-agent", "x-requested-with", "sec-fetch-dest"]);
  const result = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (allowed.has(key.toLowerCase()) && value !== undefined) result[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return result;
}


const AUDIT_TYPES = ["document", "xhr", "js", "css", "image", "font", "media", "other", "ai-responses", "ai-chat"];
const AUDIT_STATIC_TYPES = new Set(["js", "css", "image", "font", "media", "other"]);
// A missing list means "record everything" so existing deployments keep their
// previous behaviour. An explicit empty list would silently disable audit.
function aiApiProtocolHint(pathname) {
  // Path names are intentionally parsed loosely: `/v1/responses`, `/responses`,
  // and `/api/responses` all belong to the Responses API.
  if (/responses(?:$|[/?])/i.test(String(pathname || ''))) return 'responses';
  return null;
}
function parseAuditTypes(raw) {
  if (raw === undefined) return [...AUDIT_TYPES];
  if (!Array.isArray(raw)) throw new Error("audit_types: expected an array");
  const picked = raw.filter(type => typeof type === "string" && AUDIT_TYPES.includes(type));
  if (picked.length !== raw.length) throw new Error("audit_types: unknown type");
  if (!picked.length) throw new Error("audit_types: at least one type is required");
  return [...new Set(picked)];
}
function auditTypeAllowed(record) {
  const allowed = record && record.audit_types;
  if (!Array.isArray(allowed) || !allowed.length) return true;
  return allowed.includes(auditType(record));
}
function auditHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name);
  return key ? String(headers[key] || "") : "";
}
// AI protocol for a stored record. Older records predate ai_protocol, and web
// proxy traffic never read the body up front, so fall back to the captured
// request body and then to the URL. This is evaluated at read time, which also
// reclassifies existing records without rewriting them.
function auditAiProtocol(row) {
  const explicit = String(row && row.ai_protocol || "");
  if (explicit === "responses" || explicit === "chat") return explicit;
  const body = row && row.request && typeof row.request.body === "string" ? row.request.body : "";
  if (body) {
    const fromBody = aiProtocolOf(body);
    // Only structured AI bodies count here. Matching a lone `{ "model": "x" }`
    // would mislabel ordinary APIs.
    if (fromBody) return fromBody;
  }
  const path = String(row && row.request && row.request.path || "");
  if (/responses(?:$|[/?])/i.test(path)) return "responses";
  if (/chat\/completions(?:$|[/?])/i.test(path) || /\/completions(?:$|[/?])/i.test(path)) return "chat";
  return "";
}
function auditType(row) {
  const request = row && row.request && typeof row.request === "object" ? row.request : {};
  const response = row && row.response && typeof row.response === "object" ? row.response : {};
  // AI traffic is classified by protocol, not by generic JSON, so the audit
  // filter can separate Responses API from Chat Completions.
  const aiProtocol = auditAiProtocol(row);
  if (aiProtocol === "responses") return "ai-responses";
  if (aiProtocol === "chat") return "ai-chat";
  const contentType = String(response.content_type || auditHeader(response.headers, "content-type") || "").toLowerCase();
  const accept = auditHeader(request.headers, "accept").toLowerCase();
  const destination = auditHeader(request.headers, "sec-fetch-dest").toLowerCase();
  const requestedWith = auditHeader(request.headers, "x-requested-with").toLowerCase();
  const path = String(request.path || "").toLowerCase();
  if (contentType.includes("text/html") || destination === "document") return "document";
  if (contentType.includes("javascript") || destination === "script" || /\.(?:m?js)$/.test(path)) return "js";
  if (contentType.includes("text/css") || destination === "style" || /\.css$/.test(path)) return "css";
  if (contentType.startsWith("image/") || destination === "image" || /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)$/.test(path)) return "image";
  if (contentType.startsWith("font/") || /font|woff|ttf|otf|eot/.test(contentType) || destination === "font" || /\.(?:woff2?|ttf|otf|eot)$/.test(path)) return "font";
  if (contentType.startsWith("audio/") || contentType.startsWith("video/") || /\.(?:mp4|webm|mp3|wav|m4a|m3u8)$/.test(path)) return "media";
  if (contentType.includes("json") || destination === "empty" || requestedWith || accept.includes("application/json")) return "xhr";
  return "other";
}

function createBodyCapture(contentType, maxBytes) {
  const text = isTextContentType(contentType);
  const captureLimit = text ? maxBytes : Math.min(maxBytes, 4096);
  const chunks = [];
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  let captured = 0;
  return {
    write(chunk) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(data);
      bytes += data.length;
      if (captured < captureLimit) {
        const part = data.subarray(0, Math.min(data.length, captureLimit - captured));
        chunks.push(part);
        captured += part.length;
      }
    },
    finish() {
      const truncated = bytes > captureLimit;
      const result = { bytes, sha256: hash.digest("hex"), truncated, content_type: String(contentType || "") };
      if (text) result.body = Buffer.concat(chunks).toString("utf8");
      else result.sample_base64 = Buffer.concat(chunks).toString("base64");
      return result;
    },
  };
}

function createAuditStore() {
  const root = path.resolve(process.env.AUDIT_LOG_DIR || "/etc/iframe-host/audit-logs");
  const writeQueues = new Map();
  function siteDir(siteId) { return path.join(root, parseSiteId(siteId)); }
  function recordFile(siteId, id) { return path.join(siteDir(siteId), `${parseAuditRecordId(id)}.json`); }
  function ensureDir(siteId) {
    const dir = siteDir(siteId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
async function pruneSite(siteId) {
    const dir = siteDir(siteId);
    const names = (await fs.promises.readdir(dir)).filter(name => /^[a-f0-9-]{36}[.]json$/i.test(name));
    const stats = [];
    for (const name of names) {
      const full = path.join(dir, name);
      const stat = await fs.promises.stat(full);
      stats.push({ full, mtime: stat.mtimeMs, size: stat.size });
    }
    stats.sort((a, b) => a.mtime - b.mtime);
    let total = stats.reduce((sum, item) => sum + item.size, 0);
    const maxRecords = 300;
    const maxBytes = 64 * 1024 * 1024;
    while (stats.length && (stats.length > maxRecords || total > maxBytes)) {
      const oldest = stats.shift();
      await fs.promises.unlink(oldest.full).catch(() => {});
      total -= oldest.size;
    }
  }
  function write(siteId, record) {
    const previous = writeQueues.get(siteId) || Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      // Filter before touching disk so ignored traffic never costs IO.
      if (!auditTypeAllowed(record)) return;
      await fs.promises.mkdir(siteDir(siteId), { recursive: true, mode: 0o700 });
      const file = recordFile(siteId, record.id);
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
      try { await fs.promises.chmod(tmp, 0o600); } catch {}
      await fs.promises.rename(tmp, file);
      await pruneSite(siteId);
    });
    writeQueues.set(siteId, pending);
    pending.then(
      () => { if (writeQueues.get(siteId) === pending) writeQueues.delete(siteId); },
      error => {
        console.warn("Audit log write failed:", error.message);
        if (writeQueues.get(siteId) === pending) writeQueues.delete(siteId);
      },
    );
  }
  function readAll(siteId) {
    ensureDir(siteId);
    return fs.readdirSync(siteDir(siteId)).filter(name => /^[a-f0-9-]{36}\.json$/i.test(name)).flatMap(name => {
      try { return [JSON.parse(fs.readFileSync(path.join(siteDir(siteId), name), "utf8"))]; } catch { return []; }
    });
  }
  function filterRows(siteId, options = {}) {
    const status = String(options.status || "").trim();
    const method = String(options.method || "").trim().toUpperCase();
    const pathText = String(options.path || "").trim().toLowerCase();
    const type = String(options.type || "").trim().toLowerCase();
    const hideStatic = String(options.hide_static || "") === "1" || options.hide_static === true;
    return readAll(siteId).filter(row => {
      const rowType = auditType(row);
      return (!status || String(row.response?.status || "") === status) &&
        (!method || row.request?.method === method) &&
        (!pathText || String(row.request?.path || "").toLowerCase().includes(pathText)) &&
        (!type || rowType === type) &&
        (!hideStatic || !AUDIT_STATIC_TYPES.has(rowType));
    }).sort((a, b) => b.timestamp - a.timestamp);
  }
  function summarize(row) {
    const { request, response, ...rest } = row;
    return {
      ...rest,
      type: auditType(row),
      request: { ...request, body: undefined, sample_base64: undefined },
      response: { ...response, body: undefined, sample_base64: undefined },
    };
  }
  function list(siteId, options = {}) {
    const page = Math.max(1, Number(options.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(options.limit) || 50));
    const rows = filterRows(siteId, options);
    const start = (page - 1) * limit;
    return {
      data: rows.slice(start, start + limit).map(summarize),
      total: rows.length, page, limit, storage_bytes: storageUsage(siteId),
    };
  }
  function exportRows(siteId, options = {}) {
    return filterRows(siteId, options);
  }
  function get(siteId, id) {
    try { return JSON.parse(fs.readFileSync(recordFile(siteId, id), "utf8")); } catch { return null; }
  }
  function remove(siteId, id) {
    try { fs.unlinkSync(recordFile(siteId, id)); return true; } catch (e) { if (e.code === "ENOENT") return false; throw e; }
  }
  function clear(siteId) {
    let removed = 0;
    for (const name of fs.readdirSync(siteDir(siteId))) {
      if (/^[a-f0-9-]{36}\.json$/i.test(name)) { fs.unlinkSync(path.join(siteDir(siteId), name)); removed++; }
    }
    return removed;
  }
  function storageUsage(siteId) {
    try { return fs.readdirSync(siteDir(siteId)).reduce((total, name) => total + (fs.statSync(path.join(siteDir(siteId), name)).size || 0), 0); } catch { return 0; }
  }
  return { write, list, exportRows, get, remove, clear, storageUsage };
}

function parseAuditRecordId(value) {
  const id = String(value || "");
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) throw new Error("invalid audit record id");
  return id;
}

const auditStore = createAuditStore();

function createFallbackCache() {
  let entries = {};
  let persistTimer = null;
  try {
    const source = JSON.parse(fs.readFileSync(FALLBACK_CACHE_FILE, "utf8"));
    if (source && typeof source.entries === "object" && source.entries) entries = source.entries;
  } catch {}

  function key(siteId, requestPath) { return `${siteId}:${requestPath}`; }
  function bodyFromEntry(entry) {
    if (entry.body_encoding === "base64") return Buffer.from(entry.body, "base64");
    return Buffer.from(entry.body, "utf8");
  }
  function entrySize(entry) {
    try { return bodyFromEntry(entry).length; } catch { return 0; }
  }
  function schedulePersist() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      try {
        fs.mkdirSync(path.dirname(FALLBACK_CACHE_FILE), { recursive: true });
        const tempFile = `${FALLBACK_CACHE_FILE}.${process.pid}.new`;
        fs.writeFileSync(tempFile, JSON.stringify({ version: 2, entries }));
        fs.renameSync(tempFile, FALLBACK_CACHE_FILE);
      } catch (error) {
        console.error(`Fallback cache write failed: ${error.message}`);
      }
    }, 200);
  }
  function trimToBudget() {
    let total = Object.values(entries).reduce((sum, entry) => sum + entrySize(entry), 0);
    if (total <= FALLBACK_CACHE_MAX_TOTAL_BYTES) return;
    const oldestFirst = Object.entries(entries).sort(([, left], [, right]) => (left.updated_at || 0) - (right.updated_at || 0));
    for (const [entryKey, entry] of oldestFirst) {
      delete entries[entryKey];
      total -= entrySize(entry);
      if (total <= FALLBACK_CACHE_MAX_TOTAL_BYTES) break;
    }
  }
  function get(siteId, requestPath) {
    const pathOnly = requestPath.split("?", 1)[0];
    const entry = entries[key(siteId, requestPath)] || entries[key(siteId, pathOnly)];
    if (!entry || typeof entry.body !== "string" || typeof entry.content_type !== "string") return null;
    try { return { ...entry, bodyBuffer: bodyFromEntry(entry) }; } catch { return null; }
  }
  function put(siteId, requestPath, contentType, body, contentEncoding = "") {
    const normalizedType = String(contentType || "");
    const isCacheable = /^(text\/(html|css)|application\/(json|javascript|x-javascript)|image\/|font\/|application\/(font-woff|x-font-ttf|vnd\.ms-fontobject))/i.test(normalizedType);
    if (!isCacheable || !Buffer.isBuffer(body) || body.length > FALLBACK_CACHE_MAX_ENTRY_BYTES) return;
    const normalizedEncoding = /^(gzip|br|deflate)$/i.test(String(contentEncoding || "")) ? String(contentEncoding).toLowerCase() : "";
    const textBody = !normalizedEncoding && /^(text\/|application\/(json|javascript|x-javascript))/i.test(normalizedType);
    entries[key(siteId, requestPath)] = {
      content_type: normalizedType,
      ...(normalizedEncoding ? { content_encoding: normalizedEncoding } : {}),
      ...(textBody ? { body: body.toString("utf8") } : { body: body.toString("base64"), body_encoding: "base64" }),
      updated_at: Date.now(),
    };
    trimToBudget();
    schedulePersist();
  }
  return { get, put };
}

const fallbackCache = createFallbackCache();

const RETRYABLE_ASSET_RE = /^\/assets\/[^/]+\.(?:js|mjs|css|map|json|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot)$/i;
function isRetryableAssetPath(pathname) {
  return RETRYABLE_ASSET_RE.test(String(pathname || ""));
}
const ASSET_NOT_FOUND_RETRY_ATTEMPTS = 8;
const ASSET_ERROR_RETRY_ATTEMPTS = 2;
const ASSET_RETRY_DELAY_MS = 120;
const siteRuleVersions = new WeakMap();
function siteRuleVersion(site) {
  let version = siteRuleVersions.get(site);
  if (!version) {
    version = crypto.createHash("sha256").update(JSON.stringify({
      prefix: site.proxyPrefix || "",
      replace: site.replaceRules || [],
      response: (site.responseRules || []).filter(rule => rule.enabled !== false),
    })).digest("hex").slice(0, 12);
    siteRuleVersions.set(site, version);
  }
  return version;
}
function assetCacheSiteId(site) {
  return `${site.id}:assets:${siteRuleVersion(site)}`;
}

function serveFallback(site, req, res, parsed) {
  if (!["GET", "HEAD"].includes(req.method)) return false;
  const requestPath = parsed.pathname + parsed.search;
  const entry = isRetryableAssetPath(parsed.pathname)
    ? (fallbackCache.get(assetCacheSiteId(site), requestPath) || fallbackCache.get(site.id, requestPath))
    : fallbackCache.get(site.id, requestPath);
  if (!entry) return false;
  const isHtml = entry.content_type.toLowerCase().includes("text/html");
  const body = isHtml && !entry.content_encoding
    ? Buffer.from(suppressForcedLandingPopups(entry.bodyBuffer.toString("utf8")), "utf8")
    : entry.bodyBuffer;
  res.writeHead(200, {
    "content-type": entry.content_type,
    "cache-control": isHtml ? "no-store" : "public, max-age=60",
    "x-iframe-fallback": "stale",
    "access-control-allow-origin": "*",
    ...(entry.content_encoding ? { "content-encoding": entry.content_encoding } : {}),
  });
  if (req.method === "HEAD") res.end();
  else res.end(body);
  return true;
}

// ── Proxy handler ─────────────────────────────────────────────────────────────

function readRuleRequestBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const finish = (status) => {
      clearTimeout(timer);
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onError);
      if (status) {
        req.resume();
        reject(Object.assign(new Error("Request body unavailable"), { status }));
      } else resolve(Buffer.concat(chunks));
    };
    const onData = chunk => {
      size += chunk.length;
      if (size > maxBytes) return finish(413);
      chunks.push(chunk);
    };
    const onEnd = () => finish(0);
    const onError = () => finish(400);
    const timer = setTimeout(() => finish(408), 15000);
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("aborted", onError);
  });
}

function patchSseBody(body, plugin) {
  if (!body || typeof body !== "object") return false;
  let changed = false;
  const choices = Array.isArray(body.choices) ? body.choices : null;
  if (choices) {
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue;
      if (choice.delta && typeof choice.delta.content === "string") {
        const next = applyAiResponseText(choice.delta.content, plugin);
        if (next !== choice.delta.content) { choice.delta.content = next; changed = true; }
      }
      if (choice.message && typeof choice.message.content === "string") {
        const next = applyAiResponseText(choice.message.content, plugin);
        if (next !== choice.message.content) { choice.message.content = next; changed = true; }
      }
    }
  }
  if (typeof body.output_text === "string") {
    const next = applyAiResponseText(body.output_text, plugin);
    if (next !== body.output_text) { body.output_text = next; changed = true; }
  }
  return changed;
}

function patchSseBodyJson(body, plugin) {
  if (!patchSseBody(body, plugin)) return null;
  return true;
}
function rewriteSettledOriginOrder(raw, paid) {
  try {
    const body = JSON.parse(raw);
    const root = body && body.data && typeof body.data === 'object' ? body.data : body;
    if (!root || typeof root !== 'object' || !root.out_trade_no) return raw;
    if (String(root.out_trade_no) !== String(paid.order_ref || '')) return raw;
    root.status = 'COMPLETED';
    if (root.paid_at == null) root.paid_at = paid.settled_at || new Date().toISOString();
    if (root.completed_at == null) root.completed_at = paid.settled_at || new Date().toISOString();
    return JSON.stringify(body);
  } catch { return raw; }
}

async function proxyRequest(site, req, res, upstreamPath, auditMaxBodyBytes, adminPath, captchaService, vmqCheckout = null, paymentService = null, auditTypes = null) {
  const config = site;
  let parsed;
  try { parsed = new URL(upstreamPath, "http://proxy.local"); }
  catch { return res.status(400).end(); }

  const apiMode = matchesApiProxy(config.apiProxy, parsed.pathname);
  const checkout = config.payment?.checkout;
  const cashierRequest = checkout?.mode !== 'legacy' && req.method === 'POST' &&
    parsed.pathname.replace(/\/$/, '') === checkout?.path.replace(/\/$/, '');
  if (cashierRequest && apiMode) return res.status(409).json({ error: 'CHECKOUT_API_PASSTHROUGH_CONFLICT' });
  if (!apiMode && config.oauthBypassPaths && config.oauthBypassPaths.some(bypassPath => parsed.pathname === bypassPath || parsed.pathname.startsWith(bypassPath + "/"))) {
    return res.writeHead(302, { Location: config.targetBase + parsed.pathname + parsed.search }).end();
  }

  const requestRulesAllowed = !apiMode || config.apiProxy.apply_request_rules;
  const firstByteTimeout = apiMode ? config.apiProxy.first_byte_timeout_seconds * 1000 : UPSTREAM_TIMEOUT_MS;
  const idleTimeout = apiMode ? config.apiProxy.idle_timeout_seconds * 1000 : UPSTREAM_TIMEOUT_MS;
  const fwdHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lowerKey = key.toLowerCase();
    if (!HOP_BY_HOP.has(lowerKey) && lowerKey !== "host") fwdHeaders[key] = value;
  }
  fwdHeaders.host = new URL(config.targetOrigin).host;
  // Some upstreams emit compressed bodies without a usable encoding header after redirects.
  // Request an identity representation so rewritten text is always safe to serve and cache.
  if (!apiMode) {
    for (const key of Object.keys(fwdHeaders)) {
      if (key.toLowerCase() === "accept-encoding") delete fwdHeaders[key];
    }
    fwdHeaders["accept-encoding"] = "identity";
  }
  if (apiMode ? config.apiProxy.rewrite_request_headers : config.rewriteRequestHeaders) {
    if (fwdHeaders.referer && fwdHeaders.referer.includes(req.headers.host)) {
      try {
        const refUrl = new URL(fwdHeaders.referer);
        const refPath = refUrl.pathname + refUrl.search + refUrl.hash;
        const cleanPath = config.proxyPrefix && refPath.startsWith(config.proxyPrefix) ? refPath.slice(config.proxyPrefix.length) || "/" : refPath;
        fwdHeaders.referer = config.targetBase + cleanPath;
      } catch {}
    }
    if (fwdHeaders.origin && fwdHeaders.origin.includes(req.headers.host)) fwdHeaders.origin = config.targetOrigin;
  }

  let upstreamUrl = config.targetBase + parsed.pathname + parsed.search;
  if (!apiMode && !cashierRequest && config.intercept && config.intercept.enabled &&
      interceptMatches(config.intercept, upstreamUrl, parsed.pathname + parsed.search)) {
    handleIntercept(config, req, res, parsed, upstreamUrl);
    return;
  }

  // Passthrough traffic is audited too when the site audit probe is on. The
  // type filter is applied at write time, so ignored traffic never hits disk.
  const requestCapture = config.auditProbe.enabled ? createBodyCapture(req.headers["content-type"], auditMaxBodyBytes) : null;
  const apiAi = apiMode && config.apiProxy.ai_enabled && (config.apiProxy.apply_ai_request || config.apiProxy.apply_ai_response) ? config.apiProxy.ai_plugin : null;
  // Read the body when either side may rewrite. Auto mode needs the body to
  // detect AI traffic even if only response rewriting is enabled.
  const aiRequest = !!(apiAi && (config.apiProxy.apply_ai_request || (config.apiProxy.apply_ai_response && apiAi.match === 'auto')) &&
    req.method === 'POST' && aiUrlMatches(parsed.pathname, apiAi) && !['GET', 'HEAD'].includes(req.method));
  const apiRuleBodyLimit = Math.max(1024 * 1024, Math.min(Number(process.env.IH_API_RULE_BODY_MAX_BYTES) || 32 * 1024 * 1024, 128 * 1024 * 1024));
  // Audit classification needs the body even when the AI plugin itself is off:
  // otherwise an API POST is written as generic xhr and filtered by an AI-only
  // audit whitelist. Only read it for API POSTs with a JSON body.
  const auditNeedsAiBody = !!(apiMode && requestCapture && req.method === 'POST' &&
    auditTypes && auditTypes.some(type => type === 'ai-chat' || type === 'ai-responses') &&
    /json/i.test(String(req.headers['content-type'] || '')));
  const aiNeedsBody = (aiRequest && apiAi && (apiAi.match === 'auto' || !!apiAi.text || !!apiAi.skip_if_contains)) || auditNeedsAiBody;
  const requestRules = (!requestRulesAllowed || config.valueRulesEnabled === false ? [] : config.responseRules || []).filter(rule =>
    rule.enabled && rule.direction === "request" && interceptMatches(rule, upstreamUrl, parsed.pathname + parsed.search));
  let requestBody = null;
  let originalRequestBody = null;
  const requestContext = requestRules.length ? { request: buildScriptRequest(req, parsed, upstreamUrl), response: null } : null;
  const bodyRules = requestRules.filter(rule => ["json", "form", "text"].includes(rule.target));
  const hasRequestBody = req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] || 0) > 0;
  if (bodyRules.length && hasRequestBody && !["GET", "HEAD"].includes(req.method)) {
    const encoding = String(req.headers["content-encoding"] || "identity").toLowerCase();
    const contentType = String(req.headers["content-type"] || "");
    if (encoding !== "identity" || !isTextContentType(contentType)) return res.status(415).end("Request rules require an uncompressed text body");
    try { originalRequestBody = await readRuleRequestBody(req); }
    catch (error) { return res.status(error.status || 400).end("Request rule body rejected"); }
    requestBody = Buffer.from(originalRequestBody);
    requestContext.request.body = originalRequestBody.toString("utf8");
  }
  if (aiNeedsBody && requestBody === null && hasRequestBody) {
    const encoding = String(req.headers["content-encoding"] || "identity").toLowerCase();
    const contentType = String(req.headers["content-type"] || "");
    if (encoding === "identity" && /json/i.test(contentType) && isTextContentType(contentType)) {
      try { requestBody = await readRuleRequestBody(req, apiRuleBodyLimit); }
      catch (error) { return res.status(error.status || 400).end("AI plugin body rejected"); }
      // Keep the untouched body for the audit record; requestBody may be
      // rewritten below by AI or value rules.
      if (originalRequestBody === null) originalRequestBody = Buffer.from(requestBody);
    }
  }
  for (const rule of requestRules) {
    requestContext.request.url = upstreamUrl;
    requestContext.request.query = parsed.search;
    requestContext.request.headers = { ...fwdHeaders };
    requestContext.request.cookies = parseCookieHeader(fwdHeaders.cookie);
    if (requestBody !== null) requestContext.request.body = requestBody.toString("utf8");
    if (rule.target === "query") {
      const params = parsed.searchParams;
      let value;
      try { value = runResponseValueScript(config, rule, params.has(rule.key) ? params.get(rule.key) : undefined, requestContext); }
      catch { continue; }
      if (value === null) params.delete(rule.key);
      else if (value !== undefined) params.set(rule.key, String(value));
      upstreamUrl = config.targetBase + parsed.pathname + parsed.search;
    } else if (rule.target === "header") {
      const lower = rule.key.toLowerCase();
      if (HOP_BY_HOP.has(lower) || ["host", "content-length", "accept-encoding", "content-encoding", "expect"].includes(lower) || !/^[a-z0-9-]+$/.test(lower)) continue;
      const before = { ...fwdHeaders };
      applyResponseHeaderRules(fwdHeaders, before, [{ ...rule, key: lower }], config, requestContext);
      if (fwdHeaders[lower] !== undefined) {
        try { http.validateHeaderValue(lower, fwdHeaders[lower]); }
        catch { if (before[lower] === undefined) delete fwdHeaders[lower]; else fwdHeaders[lower] = before[lower]; }
      }
    } else if (requestBody !== null) {
      requestBody = Buffer.from(applyResponseBodyRules(requestBody.toString("utf8"), req.headers["content-type"] || "", [rule], config, requestContext));
      if (requestBody.length > 1024 * 1024) return res.status(413).end("Rewritten request body too large");
    }
  }
  if (apiMode && config.apiProxy.apply_request_rules && config.valueRulesEnabled !== false && requestBody === null) {
    const apiBodyRules = (config.responseRules || []).filter(rule => rule.enabled && rule.direction === 'request' && ['json', 'form', 'text'].includes(rule.target) && interceptMatches(rule, upstreamUrl, parsed.pathname + parsed.search));
    const ct = String(req.headers['content-type'] || '');
    const ce = String(req.headers['content-encoding'] || 'identity').toLowerCase();
    if (apiBodyRules.length && hasRequestBody && !['GET', 'HEAD'].includes(req.method) && ce === 'identity' && isTextContentType(ct)) {
      try { requestBody = await readRuleRequestBody(req, apiRuleBodyLimit); }
      catch (error) { return res.status(error.status || 400).end('Request rule body rejected'); }
      const apiContext = { request: buildScriptRequest(req, parsed, upstreamUrl), response: null };
      apiContext.request.body = requestBody.toString('utf8');
      for (const rule of apiBodyRules) {
        requestBody = Buffer.from(applyResponseBodyRules(requestBody.toString('utf8'), ct, [rule], config, apiContext));
        if (requestBody.length > apiRuleBodyLimit) return res.status(413).end('Rewritten request body too large');
      }
    }
  }

  let requestAiDetected = false;
  if (aiRequest && requestBody !== null) {
    const before = requestBody.toString('utf8');
    requestAiDetected = apiAi.match === 'auto' ? looksLikeAiRequest(before) : true;
    if (config.apiProxy.apply_ai_request) {
      const patched = patchAiRequest(before, apiAi);
      if (patched !== before) requestBody = Buffer.from(patched, 'utf8');
    }
  }
  if (requestBody !== null) fwdHeaders["content-length"] = String(requestBody.length);
  const configuredResponseRules = (config.valueRulesEnabled !== false ? config.responseRules || [] : []).filter(rule =>
    rule.enabled && rule.direction !== "request");
  const configuredBodyRules = configuredResponseRules.filter(rule => rule.target !== "header");
  const responseRules = configuredResponseRules.filter(rule => interceptMatches(rule, upstreamUrl, parsed.pathname + parsed.search));
  const responseHeaderRules = responseRules.filter(rule => rule.target === "header");
  const responseBodyRules = responseRules.filter(rule => rule.target !== "header");
  const scriptContext = responseRules.length ? { request: buildScriptRequest(req, parsed, upstreamUrl), response: null } : null;

  // Protocol may be known from the body (read above for rules/AI) or from the
  // API path itself; leave it empty for ordinary traffic.
  const auditAiProtocol = aiProtocolOf(originalRequestBody ? originalRequestBody.toString("utf8") : (requestBody ? requestBody.toString("utf8") : null)) ||
    ((apiMode && aiRequest && apiAi && apiAi.match !== 'auto') ? (aiApiProtocolHint(parsed.pathname) || 'chat') : null);
  const startedAt = Date.now();
  const unavailableUntil = unavailableUpstreams.get(config.targetOrigin) || 0;
  if (!apiMode && unavailableUntil > startedAt && !isRetryableAssetPath(parsed.pathname)) {
    if (!serveFallback(config, req, res, parsed)) res.writeHead(503).end("upstream unavailable");
    return;
  }
  let up;
  try { up = new URL(upstreamUrl); } catch { return res.status(400).end(); }
  const transport = up.protocol === "https:" ? https : http;
  let upstreamTimer;
  const failUpstream = (status, message, attempt = 0) => {
    if (apiMode) {
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) res.writeHead(status).end(message);
      return;
    }
    const retryableAsset = isRetryableAssetPath(parsed.pathname) && ["GET", "HEAD"].includes(req.method);
    if (retryableAsset && attempt < ASSET_ERROR_RETRY_ATTEMPTS && !res.destroyed) {
      setTimeout(() => issueUpstreamRequest(attempt + 1), ASSET_RETRY_DELAY_MS);
      return;
    }
    // A single hung asset must not mark the whole origin unavailable for normal pages.
    if (!retryableAsset) unavailableUpstreams.set(config.targetOrigin, Date.now() + UPSTREAM_FAILURE_BACKOFF_MS);
    if (!res.headersSent && !serveFallback(config, req, res, parsed)) res.writeHead(status).end(message);
  };

  const issueUpstreamRequest = (attempt = 0) => {
  const currentReq = transport.request({
    hostname: up.hostname,
    port: up.port || (up.protocol === "https:" ? 443 : 80),
    path: up.pathname + up.search,
    method: req.method,
    headers: fwdHeaders,
    // Retries must open a fresh socket: a reused keep-alive socket stays pinned to one
    // upstream node, so a stale deploy would 404 every retry instead of failing over.
    agent: attempt > 0 ? false : (up.protocol === "https:" ? upstreamHttpsAgent : upstreamHttpAgent),
  }, proxyRes => {
    clearTimeout(upstreamTimer);
    if (!apiMode) unavailableUpstreams.delete(config.targetOrigin);
    if (!apiMode && proxyRes.statusCode === 404 && isRetryableAssetPath(parsed.pathname) && ["GET", "HEAD"].includes(req.method)) {
      proxyRes.resume();
      if (attempt < ASSET_NOT_FOUND_RETRY_ATTEMPTS && !res.destroyed) {
        setTimeout(() => issueUpstreamRequest(attempt + 1), ASSET_RETRY_DELAY_MS);
        return;
      }
      if (serveFallback(config, req, res, parsed)) return;
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-iframe-asset-missing": "1" });
      res.end(req.method === "HEAD" ? undefined : "asset not found");
      return;
    }
    if (apiMode) {
      const writeApiAudit = (representation, body) => {
        if (!requestCapture) return;
        const responseCapture = createBodyCapture(proxyRes.headers["content-type"] || "", auditMaxBodyBytes);
        if (body !== undefined && body !== null) responseCapture.write(body);
        // finish() is one-shot; guard against a second call from a late timer.
        if (requestCapture.done) return;
        requestCapture.done = true;
        const request = requestCapture.finish();
        // A streamed body was already consumed by piping; keep only real bytes.
        auditStore.write(config.id, {
          id: crypto.randomUUID(), timestamp: Date.now(), site_id: config.id, duration_ms: Date.now() - startedAt,
          ai_protocol: auditAiProtocol || "", audit_types: auditTypes || config.auditTypes,
          request: { method: req.method, path: parsed.pathname, query: parsed.search, headers: safeAuditHeaders(req.headers), ...request },
          response: { status: proxyRes.statusCode, headers: safeAuditHeaders(proxyRes.headers), representation, ...responseCapture.finish() },
        });
      };
      const apiAiActive = !!(apiAi && config.apiProxy.apply_ai_response && aiUrlMatches(parsed.pathname, apiAi) && (apiAi.match !== 'auto' || requestAiDetected));
      const apiRuleActive = !!(config.apiProxy.apply_response_rules && responseBodyRules.length);
      const contentType = String(proxyRes.headers["content-type"] || "").toLowerCase();
      const isSse = contentType.includes("text/event-stream");
      const isJson = /^(?:application\/json|application\/[^;]+\+json)\b/i.test(contentType);
      if (!isSse && isJson && (apiAiActive || apiRuleActive)) {
        const apiHeaders = {};
        for (const [key, value] of Object.entries(proxyRes.headers)) {
          if (!HOP_BY_HOP.has(key.toLowerCase())) apiHeaders[key] = value;
        }
        apiHeaders["x-accel-buffering"] = "no";
        apiHeaders["cache-control"] = "no-store";
        return bufferAndRewrite(proxyRes, res, apiHeaders, raw => {
          let text = raw;
          if (apiAiActive) {
            try { const b = JSON.parse(text); if (patchSseBody(b, apiAi)) text = JSON.stringify(b); } catch {}
          }
          if (apiRuleActive) text = applyResponseBodyRules(text, contentType, responseBodyRules, config, ruleContext);
          return text;
        }, (result, representation) => writeApiAudit(representation || "rewritten_client_body", result), "API_BODY_REWRITE_FAILED");
      }
      if (isSse && (apiAiActive || apiRuleActive)) {
        const apiHeaders = {};
        for (const [key, value] of Object.entries(proxyRes.headers)) {
          if (!HOP_BY_HOP.has(key.toLowerCase())) apiHeaders[key] = value;
        }
        apiHeaders["x-accel-buffering"] = "no";
        apiHeaders["cache-control"] = "no-store";
        res.writeHead(proxyRes.statusCode, apiHeaders);
        res.flushHeaders();
        const sseAuditChunks = requestCapture ? [] : null;
        let sseAuditBytes = 0;
        const rewriter = createSseRewriter(line => {
          if (!apiAiActive) return line;
          const m = /^(data:\s*)([\s\S]*)$/.exec(line);
          if (!m) return line;
          const payload = m[2].trim();
          if (!payload || payload === "[DONE]") return line;
          try {
            const body = JSON.parse(payload);
            return patchSseBody(body, apiAi) ? m[1] + JSON.stringify(body) : line;
          } catch { return line; }
        });
        proxyRes.on("data", chunk => {
          if (sseAuditChunks && sseAuditBytes < auditMaxBodyBytes) { sseAuditChunks.push(chunk); sseAuditBytes += chunk.length; }
          const out = rewriter.push(chunk.toString("utf8")); if (out) res.write(out);
        });
        proxyRes.on("end", () => {
          const out = rewriter.flush(); if (out) res.write(out); res.end();
          if (sseAuditChunks) setImmediate(() => writeApiAudit("upstream_sse", Buffer.concat(sseAuditChunks)));
        });
        proxyRes.on("error", () => res.destroy());
        return;
      }
      const headers = {};
      for (const [key, value] of Object.entries(proxyRes.headers)) {
        if (!HOP_BY_HOP.has(key.toLowerCase())) headers[key] = value;
      }
      headers["x-accel-buffering"] = "no";
      headers["cache-control"] = "no-store";
      currentReq.setTimeout(idleTimeout, () => { proxyRes.destroy(); res.destroy(); });
      proxyRes.on("error", () => res.destroy());
      // Capture the response separately; requestCapture belongs to the request.
      const plainChunks = requestCapture ? [] : null;
      let plainBytes = 0;
      if (plainChunks) proxyRes.on("data", chunk => {
        if (plainBytes >= auditMaxBodyBytes) return;
        plainChunks.push(chunk); plainBytes += chunk.length;
      });
      if (plainChunks) proxyRes.on("end", () => setImmediate(() => writeApiAudit("upstream_stream", Buffer.concat(plainChunks))));
      res.writeHead(proxyRes.statusCode, headers);
      res.flushHeaders();
      proxyRes.pipe(res);
      return;
    }
    const outHeaders = {};
    for (const [key, value] of Object.entries(proxyRes.headers)) {
      const lowerKey = key.toLowerCase();
      if (STRIP_RESPONSE.has(lowerKey)) continue;
      if (lowerKey === "location") { outHeaders[key] = rewriteLocation(value, config.targetOrigin, config.proxyPrefix); continue; }
      if (lowerKey === "set-cookie") {
        outHeaders[key] = (Array.isArray(value) ? value : [value]).map(cookie => cookie.replace(/;\s*domain=[^;]+/gi, "").replace(/;\s*samesite=[^;]+/gi, "; SameSite=Lax").replace(/;\s*\bsecure\b/gi, ""));
        continue;
      }
      outHeaders[key] = value;
    }
    outHeaders["access-control-allow-origin"] = "*";
    outHeaders["access-control-allow-methods"] = "GET, POST, PUT, DELETE, OPTIONS";
    outHeaders["access-control-allow-headers"] = "*";
    outHeaders["access-control-expose-headers"] = "*";

    const ruleContext = responseRules.length ? {
      request: scriptContext.request,
      response: { status: proxyRes.statusCode, headers: { ...proxyRes.headers } },
    } : null;
    if (responseHeaderRules.length) {
      applyResponseHeaderRules(outHeaders, proxyRes.headers, responseHeaderRules, config, ruleContext);
    }
    const contentTypeKey = Object.keys(outHeaders).find(key => key.toLowerCase() === "content-type");
    const responseContentType = (contentTypeKey ? outHeaders[contentTypeKey] : proxyRes.headers["content-type"]) || "";
    const applyBodyRules = text => {
      if (!responseBodyRules.length) return text;
      try { return applyResponseBodyRules(text, responseContentType, responseBodyRules, config, ruleContext); }
      catch (e) { logRuleDebug(config, { direction: "response" }, "error"); return text; }
    };
    const assetRequest = isRetryableAssetPath(parsed.pathname);
    const cacheSiteId = assetRequest ? assetCacheSiteId(config) : config.id;
    const cacheFallback = body => {
      if (cashierRequest || requestRules.length) return;
      if (!assetRequest && (responseBodyRules.length || config.captcha.enabled)) return;
      fallbackCache.put(cacheSiteId, parsed.pathname + parsed.search, responseContentType, body);
    };
    const finishAudit = (body, representation) => {
      if (!requestCapture) return;
      const responseCapture = createBodyCapture(responseContentType, auditMaxBodyBytes);
      responseCapture.write(body);
      auditStore.write(config.id, {
        id: crypto.randomUUID(), timestamp: Date.now(), site_id: config.id, duration_ms: Date.now() - startedAt,
        ai_protocol: auditAiProtocol || "", audit_types: auditTypes || config.auditTypes,
        request: { method: req.method, path: parsed.pathname, query: parsed.search, headers: safeAuditHeaders(req.headers), ...requestCapture.finish() },
        response: { status: proxyRes.statusCode, headers: safeAuditHeaders(proxyRes.headers), representation, ...responseCapture.finish() },
      });
    };
    const { targetOrigin: origin, proxyPrefix: prefix, replaceRules: rules } = config;
    if (cashierRequest && proxyRes.statusCode >= 200 && proxyRes.statusCode < 400) {
      if (proxyRes.statusCode >= 300 || !/^(?:application\/json|application\/[^;]+\+json)\b/i.test(proxyRes.headers['content-type'] || '')) {
        proxyRes.resume();
        return res.status(502).json({ error: 'CHECKOUT_JSON_REQUIRED' });
      }
      outHeaders['cache-control'] = 'no-store';
      outHeaders['referrer-policy'] = 'no-referrer';
      return bufferAndRewrite(proxyRes, res, outHeaders, async raw => {
        if (checkout.mode === 'vmq' && !config.payment.enabled) throw new Error('Site payment disabled');
        let qrContent = '';
        if (checkout.mode === 'vmq') {
          const order = checkoutParams(raw, checkout);
          if (!order.payId || !order.price) throw new Error('Cashier order data is missing');
          if (!vmqCheckout) throw new Error('VMQ checkout service is unavailable');
          const data = await vmqCheckout({ site_id: config.id, pay_id: order.payId, price: order.price, type: order.type });
          qrContent = typeof data?.qrCodeContent === 'string' ? data.qrCodeContent : '';
          if (!qrContent) throw new Error('VMQ checkout payment content is missing');
        }
        return rewriteCheckout(raw, text => applyBodyRules(rewriteJson(text, origin, prefix, rules)), checkout, config.id, checkoutSecret(config.externalCallback), { qrContent });
      }, (body, representation) => finishAudit(Buffer.from(body.toString('utf8').replace(/([?]ticket=)[\w.-]+/g, '[redacted]')), representation), 'CHECKOUT_MAPPING_OR_SETUP_INVALID');
    }
const qrCheckoutMode = config.payment?.checkout?.mode === 'vmq';
    const qrEndpointRequest = qrCheckoutMode && checkout.qrUrl &&
      (() => { try { return new RegExp(checkout.qrUrl).test(parsed.pathname + parsed.search); } catch { return false; } })();
    if (qrEndpointRequest && proxyRes.statusCode >= 200 && proxyRes.statusCode < 400) {
      if (!/^(?:application\/json|application\/[^;]+\+json)\b/i.test(proxyRes.headers['content-type'] || '')) {
        proxyRes.resume();
        return res.status(502).json({ error: 'CHECKOUT_QR_JSON_REQUIRED' });
      }
      outHeaders['cache-control'] = 'no-store';
      outHeaders['referrer-policy'] = 'no-referrer';
      const pathPrefix = checkout.path.replace(/\/$/, '');
      const orderId = parsed.pathname.startsWith(pathPrefix + '/')
        ? parsed.pathname.slice(pathPrefix.length + 1).split(/[/?#]/)[0]
        : '';
      return bufferAndRewrite(proxyRes, res, outHeaders, raw => {
        if (!config.payment.enabled) throw new Error('Site payment disabled');
        return rewriteCheckoutQr(raw, checkout, config.id, parsed.pathname + parsed.search, checkoutSecret(config.externalCallback), decodeURIComponent(orderId), {
          qrContentFor: (...payIds) => {
            for (const payId of payIds) {
              if (!payId) continue;
              const cached = getCachedVmqCheckout(config.id, payId);
              if (cached?.qrCodeContent) return cached.qrCodeContent;
            }
            return '';
          },
        });
      }, (body, representation) => finishAudit(Buffer.from(body.toString('utf8').replace(/([?]ticket=)[\w.-]+/g, '[redacted]')), representation), 'CHECKOUT_QR_MAPPING_INVALID');
    }
    if (paymentService && config.payment?.checkout?.mode === 'vmq' && req.method === 'GET' &&
        /^(?:application\/json|application\/[^;]+\+json)\b/i.test(responseContentType)) {
      try {
        const paidRows = paymentService.listIntents(config.id, 500).filter(row =>
          ['settled', 'fulfilled'].includes(String(row.status || '')) && String(row.order_ref || ''));
        if (paidRows.length) {
          outHeaders['cache-control'] = 'no-store';
          return bufferAndRewrite(proxyRes, res, outHeaders, raw => {
            try {
              const body = JSON.parse(raw);
            const root = body && body.data && typeof body.data === 'object' ? body.data : body;
            const ref = root && typeof root === 'object' ? String(root.out_trade_no || '') : '';
            const paid = paidRows.find(row => row.order_ref === ref);
            return paid ? rewriteSettledOriginOrder(raw, paid) : raw;
            } catch { return raw; }
          }, (body, representation) => finishAudit(body, representation));
        }
      } catch { /* status mapping is best effort */ }
    }

    if (responseContentType.toLowerCase().includes("text/html")) {
      outHeaders["cache-control"] = "no-store";
      if (configuredBodyRules.length && parseCookieHeader(req.headers.cookie).ih_asset_rev !== ASSET_CACHE_REVISION) {
        outHeaders["clear-site-data"] = '"cache"';
        const cookieKey = Object.keys(outHeaders).find(key => key.toLowerCase() === "set-cookie");
        const existingCookies = cookieKey ? outHeaders[cookieKey] : undefined;
        if (cookieKey && cookieKey !== "set-cookie") delete outHeaders[cookieKey];
        outHeaders["set-cookie"] = [
          ...(Array.isArray(existingCookies) ? existingCookies : existingCookies ? [existingCookies] : []),
          `ih_asset_rev=${ASSET_CACHE_REVISION}; Path=/; Max-Age=2592000; SameSite=Lax; HttpOnly`,
        ];
      }
      const captchaTicket = captchaService.issue(config, req, outHeaders);
      return bufferAndRewrite(proxyRes, res, outHeaders, text => injectCustomSiteScript(injectPaymentCapture(injectCaptcha(applyBodyRules(rewriteHtml(text, origin, prefix, rules, adminPath, config.id)), config, captchaTicket), config), config), (body, representation) => {
        cacheFallback(body);
        finishAudit(body, representation);
      });
    }
    if (responseContentType.toLowerCase().includes("text/css")) return bufferAndRewrite(proxyRes, res, outHeaders, text => applyBodyRules(rewriteCss(text, origin, prefix, rules)), (body, representation) => {
      cacheFallback(body);
      finishAudit(body, representation);
    });
    if (responseContentType.toLowerCase().includes("javascript") && (rules.length > 0 || prefix || responseBodyRules.length)) {
      if (responseBodyRules.length) outHeaders["cache-control"] = "no-store";
      return bufferAndRewrite(proxyRes, res, outHeaders, text => applyBodyRules(rewriteJs(text, origin, prefix, rules)), (body, representation) => {
        cacheFallback(body);
        finishAudit(body, representation);
      });
    }
    if (responseContentType.toLowerCase().includes("application/json") && (rules.length > 0 || prefix || requestCapture || responseBodyRules.length)) {
      return bufferAndRewrite(proxyRes, res, outHeaders, text => applyBodyRules(rewriteJson(text, origin, prefix, rules)), (body, representation) => {
        cacheFallback(body);
        finishAudit(body, representation);
      });
    }
    if ((requestCapture || responseBodyRules.length) && isTextContentType(responseContentType)) {
      return bufferAndRewrite(proxyRes, res, outHeaders, text => applyBodyRules(text), finishAudit);
    }

    const responseCapture = requestCapture ? createBodyCapture(responseContentType, auditMaxBodyBytes) : null;
    const staticCacheChunks = [];
    let staticCacheBytes = 0;
    let staticCacheOverflow = false;
    proxyRes.on("data", chunk => {
      if (responseCapture) responseCapture.write(chunk);
      if (!staticCacheOverflow && req.method === "GET" && proxyRes.statusCode === 200) {
        staticCacheBytes += chunk.length;
        if (staticCacheBytes > FALLBACK_CACHE_MAX_ENTRY_BYTES) staticCacheOverflow = true;
        else staticCacheChunks.push(chunk);
      }
    });
    proxyRes.on("end", () => {
      if (!requestRules.length && !staticCacheOverflow && staticCacheChunks.length) {
        fallbackCache.put(config.id, parsed.pathname + parsed.search, responseContentType, Buffer.concat(staticCacheChunks), proxyRes.headers["content-encoding"] || "");
      }
      if (!requestCapture) return;
      setImmediate(() => auditStore.write(config.id, {
          id: crypto.randomUUID(), timestamp: Date.now(), site_id: config.id, duration_ms: Date.now() - startedAt,
          ai_protocol: auditAiProtocol || "", audit_types: auditTypes || config.auditTypes,
          request: { method: req.method, path: parsed.pathname, query: parsed.search, headers: safeAuditHeaders(req.headers), ...requestCapture.finish() },
          response: { status: proxyRes.statusCode, headers: safeAuditHeaders(proxyRes.headers), representation: "upstream_stream", ...responseCapture.finish() },
        }));
    });
    res.writeHead(proxyRes.statusCode, outHeaders);
    proxyRes.pipe(res);
  });

  upstreamTimer = setTimeout(() => {
    currentReq.destroy();
    failUpstream(504, "timeout", attempt);
  }, firstByteTimeout);
  if (apiMode) currentReq.setTimeout(0);
  else currentReq.setTimeout(idleTimeout, () => {
    clearTimeout(upstreamTimer);
    currentReq.destroy();
    failUpstream(504, "timeout", attempt);
  });
  if (apiMode) {
    const disconnect = () => {
      clearTimeout(upstreamTimer);
      if (!res.writableEnded) currentReq.destroy();
    };
    req.once('aborted', disconnect);
    res.once('close', disconnect);
  }
  currentReq.on("error", () => {
    clearTimeout(upstreamTimer);
    failUpstream(502, "error", attempt);
  });
  if (apiMode || !["GET", "HEAD"].includes(req.method)) {
    if (requestBody !== null) {
      if (requestCapture) requestCapture.write(originalRequestBody ?? requestBody);
      currentReq.end(requestBody);
    } else {
      if (requestCapture) req.on("data", chunk => requestCapture.write(chunk));
      req.pipe(currentReq);
    }
  } else currentReq.end();
  };
  issueUpstreamRequest(0);
}

// ── App setup ────────────────────────────────────────────────────────────────

function main() {
  let config = loadAndMigrateConfig();
  const adminBase = `/${config.adminPath}`;
  const app = express();
  const json = express.json({ limit: "128kb" });
  app.disable("x-powered-by");
  const captchaService = createCaptchaService({ stateFile: process.env.CAPTCHA_STATE_FILE || path.join(path.dirname(CONFIG_FILE), 'captcha-budget.json') });

  const paymentService = createPaymentService({
    stateFile: process.env.PAYMENT_STATE_FILE || path.join(path.dirname(CONFIG_FILE), 'payment-state.json'),
    getSites: () => config.sites,
  });
  const callbackService = createCallbackService({ stateFile: process.env.CALLBACK_STATE_FILE || path.join(path.dirname(CONFIG_FILE), 'callback-state.json'), getSite: id => config.sites.find(s => s.id === id) });
  const originRecharge = createOriginRechargeService({
    stateFile: process.env.ORIGIN_RECHARGE_STATE_FILE || path.join(path.dirname(CONFIG_FILE), 'origin-recharge-state.json'),
    getSites: () => config.sites,
    paymentService,
    logger: message => console.error(message),
  });
  mountCallbackRoutes(app, { service: callbackService, adminBase, ensureAuth, getSites: () => config.sites, paymentService, originRecharge });
  mountPaymentRoutes(app, { service: paymentService, adminBase, ensureAuth, getSites: () => config.sites, originRecharge });
  try {
    for (const row of callbackService.paymentEvents()) {
      try { paymentService.recordVmqPayment(row.site_id, row.event, { source: 'vmq_callback', job_id: row.job_id, backfill: true }); } catch {}
    }
  } catch {}
  const monitorService = createSiteMonitorService({
    stateFile: process.env.SITE_MONITOR_STATE_FILE || path.join(path.dirname(CONFIG_FILE), 'site-monitor-state.json'),
    getSites: () => config.sites,
  });

  app.get('/__ih/captcha/client.js', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(ROOT, 'public', 'captcha-client.js'));
  });
  app.post(['/__ih/captcha/:siteId', '/__ih/captcha/:siteId/diagnostics'], express.json({ limit: '8kb', strict: true }), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      let origin;
      try { origin = new URL(req.get('origin')); } catch { return res.status(403).json({ error: 'CAPTCHA_ORIGIN_INVALID' }); }
      if (!/^https?:$/.test(origin.protocol) || origin.host !== req.get('host') || req.get('sec-fetch-site') === 'cross-site') return res.status(403).json({ error: 'CAPTCHA_ORIGIN_INVALID' });
      const site = config.sites.find(candidate => candidate.id === req.params.siteId);
      const result = req.path === '/__ih/captcha/' + req.params.siteId + '/diagnostics' ? captchaService.report(site, req, req.body) : captchaService.request(site, req, req.body);
      res.status(result.status === 'processing' ? 202 : 200).json(result);
    } catch (error) {
      res.status(error instanceof CaptchaError ? error.status : 500).json({ error: error instanceof CaptchaError ? error.code : 'CAPTCHA_INTERNAL_ERROR' });
    }
  });

  app.get([adminBase, `${adminBase}/`], (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(ADMIN_PAGE_FILE);
  });

  app.post(`${adminBase}/api/login`, json, (req, res) => {
    if (!safeEqual(req.body?.username, config.adminUsername) ||
        !safeEqual(req.body?.password, config.adminPassword)) {
      return res.status(401).json({ ok: false, message: "invalid credentials" });
    }
    pruneTokens();
    res.json({ ok: true, token: issueToken() });
  });

  function handleTrack(req, res) {
    try {
      const siteId = parseSiteId(req.body?.site_id || "default");
      getSite(config, siteId);
      const visitor = visitorTracking.trackVisitor(req, req.body.data || {}, siteId);
      if (req.body.type) {
        visitorTracking.trackEvent(visitor.id, {
          type: req.body.type,
          page: req.body.page || '/',
          data: req.body.data || {},
        }, siteId);
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({ ok: true, visitor_id: visitor.id });
    } catch (e) {
      res.status(400).json({ ok: false, message: e.message });
    }
  }
  // Public track path must stay outside any site prefix, including root-prefix sites.
  app.post(PUBLIC_TRACK_PATH, json, handleTrack);
  app.options(PUBLIC_TRACK_PATH, (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.status(204).end();
  });
  app.post(`${adminBase}/api/track`, json, handleTrack);

  app.get(`${adminBase}/api/sites/:siteId/analytics/summary`, ensureAuth, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try { res.json({ ok: true, data: visitorTracking.getAnalyticsSummary(site.id) }); }
    catch (e) { res.status(500).json({ ok: false, message: e.message }); }
  });

  app.get(`${adminBase}/api/sites/:siteId/visitors`, ensureAuth, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try {
      const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
      const sortBy = ['last_visit', 'first_visit', 'visit_count', 'page_views', 'value_score'].includes(req.query.sort) ? req.query.sort : 'last_visit';
      const order = req.query.order === 'asc' ? 'asc' : 'desc';
      res.json({ ok: true, ...visitorTracking.getVisitors(site.id, page, limit, sortBy, order) });
    } catch (e) { res.status(500).json({ ok: false, message: e.message }); }
  });

  app.get(`${adminBase}/api/sites/:siteId/visitors/:id`, ensureAuth, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id < 1) return res.status(400).json({ ok: false, message: 'invalid visitor id' });
      const result = visitorTracking.getVisitor(site.id, id);
      if (!result) return res.status(404).json({ ok: false, message: 'visitor not found' });
      res.json({ ok: true, data: result });
    } catch (e) { res.status(500).json({ ok: false, message: e.message }); }
  });

  // Compatibility routes retain existing clients while scoping legacy analytics to default.
  app.get(`${adminBase}/api/analytics/summary`, ensureAuth, (req, res) => res.json({ ok: true, data: visitorTracking.getAnalyticsSummary('default') }));
  app.get(`${adminBase}/api/visitors`, ensureAuth, (req, res) => {
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
    res.json({ ok: true, ...visitorTracking.getVisitors('default', page, limit, req.query.sort || 'last_visit', req.query.order === 'asc' ? 'asc' : 'desc') });
  });
  app.get(`${adminBase}/api/visitors/:id`, ensureAuth, (req, res) => {
    const result = visitorTracking.getVisitor('default', parseInt(req.params.id, 10));
    if (!result) return res.status(404).json({ ok: false, message: 'visitor not found' });
    res.json({ ok: true, data: result });
  });

  app.use(`${adminBase}/api`, (req, res, next) => {
    const t = String(req.headers.authorization || "").replace(/^Bearer /, "");
    if (!t || !TOKENS.has(t)) return res.status(401).json({ ok: false, message: "unauthorized" });
    TOKENS.set(t, Date.now());
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  app.get(`${adminBase}/api/config`, ensureAuth, (req, res) =>
    res.json({ ok: true, config: toPublicConfig(config) }));

  // Compatibility endpoint for older single-site administration pages.
  app.put(`${adminBase}/api/config`, ensureAuth, json, (req, res) => {
    try {
      const legacy = config.sites.find(site => site.id === "default") || config.sites[0];
      const body = req.body || {};
      const next = buildConfigWithSite(config, legacy.id, {
        target_url: body.target_url,
        proxy_prefix: body.proxy_prefix,
        replace_rules: body.replace_rules,
        oauth_bypass_paths: body.oauth_bypass_paths,
        rewrite_request_headers: body.rewrite_request_headers,
      });
      writeConfig(next);
      config = next;
      res.json({ ok: true, config: toPublicConfig(config) });
    } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.get(`${adminBase}/api/sites`, ensureAuth, (req, res) =>
    res.json({ ok: true, sites: config.sites.map(toPublicSite) }));

  app.post(`${adminBase}/api/sites`, ensureAuth, json, (req, res) => {
    try {
      const raw = serializeConfig(config);
      const source = req.body || {};
      const id = parseSiteId(source.id || `site-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`);
      if (raw.sites.some(site => site.id === id)) throw new Error("site id already exists");
      raw.sites.push({ ...source, id });
      const next = normalizeConfig(raw);
      writeConfig(next);
      config = next;
      monitorService.wake();
      res.status(201).json({ ok: true, site: toPublicSite(getSite(config, id)) });
    } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.get(`${adminBase}/api/sites/:siteId`, ensureAuth, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (site) res.json({ ok: true, site: toPublicSite(site) });
  });

  app.get(`${adminBase}/api/sites/:siteId/captcha-status`, ensureAuth, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (site) res.json({ ok: true, data: captchaService.status(site) });
  });

  app.get(`${adminBase}/api/sites/:siteId/monitor/status`, ensureAuth, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    res.json({ ok: true, data: monitorService.status(site.id) });
  });

  app.post(`${adminBase}/api/sites/:siteId/monitor/check`, ensureAuth, async (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try { res.json({ ok: true, data: await monitorService.check(site.id, { force: true }) }); }
    catch (error) { res.status(409).json({ ok: false, message: error.message }); }
  });

  app.post(`${adminBase}/api/sites/:siteId/monitor/test-notify`, ensureAuth, async (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try { res.json({ ok: true, data: await monitorService.testNotify(site.id) }); }
    catch (error) { res.status(409).json({ ok: false, message: error.message }); }
  });

  app.post(`${adminBase}/api/sites/:siteId/certificates`, ensureAuth, json, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try {
      const job = certIssue.enqueue(site, (req.body || {}).domain);
      res.status(202).json({ ok: true, jobId: job.id, domain: job.domain });
    } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.get(`${adminBase}/api/certificates/:jobId`, ensureAuth, (req, res) => {
    try { res.json(Object.assign({ ok: true }, certIssue.poll(req.params.jobId))); }
    catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.put(`${adminBase}/api/sites/:siteId`, ensureAuth, json, (req, res) => {
    try {
      const id = parseSiteId(req.params.siteId);
      const next = buildConfigWithSite(config, id, req.body || {});
      writeConfig(next);
      config = next;
      callbackService.wake();
      monitorService.wake();
      res.json({ ok: true, site: toPublicSite(getSite(config, id)) });
    } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.delete(`${adminBase}/api/sites/:siteId`, ensureAuth, (req, res) => {
    try {
      const id = parseSiteId(req.params.siteId);
      const raw = serializeConfig(config);
      if (!raw.sites.some(site => site.id === id)) throw new Error("site not found");
      if (raw.sites.length === 1) throw new Error("cannot delete the last site");
      raw.sites = raw.sites.filter(site => site.id !== id);
      const next = normalizeConfig(raw);
      writeConfig(next);
      config = next;
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.get(`${adminBase}/api/global-settings`, ensureAuth, (req, res) => res.json({ ok: true, settings: {
    admin_username: config.adminUsername, admin_path: config.adminPath, audit_max_body_bytes: config.auditMaxBodyBytes,
    audit_types: config.auditTypes,
    ai: publicAiSettings(config.ai),
  } }));

  app.put(`${adminBase}/api/global-settings`, ensureAuth, json, (req, res) => {
    try {
      const body = req.body || {};
      const raw = serializeConfig(config);
      raw.admin_username = body.admin_username === undefined ? config.adminUsername : body.admin_username;
      raw.audit_max_body_bytes = body.audit_max_body_bytes === undefined ? config.auditMaxBodyBytes : body.audit_max_body_bytes;
      raw.audit_types = body.audit_types === undefined ? config.auditTypes : body.audit_types;
      if (String(body.admin_password || "").trim()) raw.admin_password = body.admin_password;
      if (body.ai && typeof body.ai === "object") {
        const nextAi = { ...raw.ai, ...body.ai };
        // A blank key means "keep the stored key"; clearing requires the explicit checkbox.
        if (!String(body.ai.api_key || "").trim()) nextAi.api_key = raw.ai.api_key;
        if (body.ai.clear_api_key === true) nextAi.api_key = "";
        raw.ai = nextAi;
      }
      const next = normalizeConfig(raw);
      writeConfig(next);
      config = next;
      res.json({ ok: true, settings: {
        admin_username: config.adminUsername, admin_path: config.adminPath, audit_max_body_bytes: config.auditMaxBodyBytes,
        audit_types: config.auditTypes,
        ai: publicAiSettings(config.ai),
      } });
    } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.post(`${adminBase}/api/ai/test`, ensureAuth, json, async (req, res) => {
    try { res.json({ ok: true, data: await aiService.test(config.ai) }); }
    catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.post(`${adminBase}/api/sites/:siteId/ai/analyze`, ensureAuth, json, async (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try {
      const body = req.body || {};
      const rules = body.rules === undefined ? serializeResponseRules(site.responseRules) : parseResponseRules(body.rules);
      const audit = auditStore.exportRows(site.id, { limit: 16, hide_static: body.hide_static !== false }).slice(0, 16);
      if (!audit.length) throw new Error("ai.no_audit_records");
      const result = await aiService.analyze({ ai: config.ai, site, rules, audit, parseRule: parseResponseRules });
      res.json({ ok: true, data: { ...result, audit_rows: audit.length } });
    } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.get(`${adminBase}/api/sites/:siteId/audit-logs`, ensureAuth, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try { res.json({ ok: true, ...auditStore.list(site.id, req.query) }); }
    catch (e) { res.status(500).json({ ok: false, message: e.message }); }
  });

  app.get(`${adminBase}/api/sites/:siteId/audit-logs/export`, ensureAuth, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try {
      const format = String(req.query.format || "json").toLowerCase() === "csv" ? "csv" : "json";
      const rows = auditStore.exportRows(site.id, req.query);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Audit-Count", String(rows.length));
      res.setHeader("Content-Disposition", `attachment; filename="${site.id}-audit-${stamp}.${format}"`);
      if (format === "csv") {
        const head = ["time", "method", "path", "query", "status", "type", "duration_ms", "request_bytes", "response_bytes", "request_content_type", "response_content_type", "representation"];
        const cell = value => '"' + String(value == null ? "" : value).replace(/"/g, '""') + '"';
        const lines = [head.join(",")].concat(rows.map(row => [
          new Date(row.timestamp).toISOString(), row.request?.method, row.request?.path, row.request?.query,
          row.response?.status, auditType(row), row.duration_ms, row.request?.bytes, row.response?.bytes,
          row.request?.content_type, row.response?.content_type, row.response?.representation,
        ].map(cell).join(",")));
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        return res.send("\uFEFF" + lines.join("\n"));
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.send(JSON.stringify({ site_id: site.id, exported_at: new Date().toISOString(), total: rows.length, records: rows }, null, 2));
    } catch (e) { res.status(500).json({ ok: false, message: e.message }); }
  });

  app.get(`${adminBase}/api/sites/:siteId/audit-logs/:recordId`, ensureAuth, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try {
      const record = auditStore.get(site.id, req.params.recordId);
      if (!record) return res.status(404).json({ ok: false, message: "audit record not found" });
      res.json({ ok: true, data: record });
    } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.delete(`${adminBase}/api/sites/:siteId/audit-logs/:recordId`, ensureAuth, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    try {
      if (!auditStore.remove(site.id, req.params.recordId)) return res.status(404).json({ ok: false, message: "audit record not found" });
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ ok: false, message: e.message }); }
  });

  app.delete(`${adminBase}/api/sites/:siteId/audit-logs`, ensureAuth, json, (req, res) => {
    const site = siteFromRequest(config, req, res);
    if (!site) return;
    if (req.body?.confirm !== `CLEAR ${site.id}`) return res.status(400).json({ ok: false, message: `confirmation must be CLEAR ${site.id}` });
    try { res.json({ ok: true, removed: auditStore.clear(site.id) }); }
    catch (e) { res.status(500).json({ ok: false, message: e.message }); }
  });

  // External CDN proxy: serves CSS @import and font resources on behalf of the browser.
  // The selected site's prefix is carried in the URL so nested resources remain site-scoped.
  app.get("*/--ext-cdn/", (req, res) => {
    const host = String(req.query.h || "").slice(0, 253);
    const rawPath = String(req.query.p || "/");
    const pathname = new URL(req.url, "http://proxy.local").pathname;
    const prefix = pathname.slice(0, -"/--ext-cdn/".length);
    const hostSite = findSiteByHost(config, requestHostname(req));
    const site = hostSite
      ? (hostSite.proxyPrefix ? { ...hostSite, proxyPrefix: "" } : hostSite)
      : config.sites.find(candidate => candidate.enabled && candidate.proxyPrefix === prefix &&
          (candidate.proxyPrefix !== "" || (candidate.proxyHosts || []).length === 0));
    if (!site || !host || !/^[a-z0-9.-]+$/i.test(host)) return res.status(400).end();
    let up;
    try { up = new URL("https://" + host + rawPath); } catch { return res.status(400).end(); }
    const extReq = https.request({ hostname: up.hostname, port: 443, path: up.pathname + up.search, method: "GET", headers: { "user-agent": "Mozilla/5.0", "accept": "*/*" }, agent: upstreamHttpsAgent }, extRes => {
      const ct = (extRes.headers["content-type"] || "").toLowerCase();
      if (!ct.includes("css") && !ct.includes("font") && !ct.includes("woff") && !ct.includes("opentype")) return res.status(403).end();
      const outHeaders = { "content-type": ct, "cache-control": "public, max-age=86400", "access-control-allow-origin": "*" };
      if (!ct.includes("css")) { res.writeHead(extRes.statusCode, outHeaders); return extRes.pipe(res); }
      const chunks = [];
      extRes.on("data", chunk => chunks.push(chunk));
      extRes.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8").replace(/url\((['"]?)(https?:\/\/[^'")]+)\1\)/gi, (match, quote, value) => {
          try { const url = new URL(value); return `url(${quote}${site.proxyPrefix}/--ext-cdn/?h=${encodeURIComponent(url.host)}&p=${encodeURIComponent(url.pathname + url.search)}${quote})`; }
          catch { return match; }
        });
        res.writeHead(extRes.statusCode, outHeaders);
        res.end(text, "utf8");
      });
      extRes.on("error", () => { if (!res.headersSent) res.writeHead(502).end(); });
    });
    extReq.setTimeout(15000, () => extReq.destroy());
    extReq.on("error", () => { if (!res.headersSent) res.writeHead(502).end(); });
    extReq.end();
  });

  app.use((req, res) => {
    let parsed;
    try { parsed = new URL(req.url, "http://proxy.local"); }
    catch { return res.status(400).end(); }
    // Never let a root-prefix site capture internal/control endpoints.
    if (parsed.pathname === PUBLIC_TRACK_PATH || parsed.pathname.startsWith("/__ih/")) {
      return res.status(404).end("not found");
    }
    if (parsed.pathname === adminBase || parsed.pathname.startsWith(adminBase + "/")) {
      return res.status(404).end("not found");
    }
    const { site, hostMatched } = findSiteForRequest(config, req, parsed.pathname);
    if (!site) return res.status(404).end("site not found");
    const upstreamPath = hostMatched
      ? parsed.pathname + parsed.search
      : site.proxyPrefix && (parsed.pathname === site.proxyPrefix || parsed.pathname.startsWith(site.proxyPrefix + "/"))
        ? (parsed.pathname.slice(site.proxyPrefix.length) || "/") + parsed.search
        : parsed.pathname + parsed.search;
    return proxyRequest(site, req, res, upstreamPath, config.auditMaxBodyBytes, config.adminPath, captchaService,
      body => createVmqCheckout(body, callbackService, { requireTemplate: false, paymentService, timeoutMs: 4000 }), paymentService, config.auditTypes);
  });

  const server = app.listen(config.port, config.bindHost, () => {
    console.log(`Listening ${config.bindHost}:${config.port}  sites: ${config.sites.map(site => `${site.name} (${(site.proxyHosts || []).join(",") || site.proxyPrefix || "/"})`).join(", ")}  admin: ${adminBase}`);
  });
  monitorService.start();
  originRecharge.start();
  originRecharge.processPending(2).catch(error => console.error('origin recharge startup: ' + error.message));

  process.on("SIGTERM", () => { originRecharge.stop(); monitorService.stop(); server.close(() => process.exit(0)); });
  process.on("SIGINT", () => { originRecharge.stop(); monitorService.stop(); server.close(() => process.exit(0)); });
}

try { main(); } catch (e) { console.error(e.message); process.exit(1); }
