#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { normalizeApiProxy } = require('./api-proxy');
const { normalizeCallback } = require('./callback-service');
const { normalizeCaptcha } = require('./captcha-service');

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
  if (host.includes("://") || /[/\\?#@\s]/.test(host)) throw new Error("proxy_hosts: invalid hostname");
  const colon = host.lastIndexOf(":");
  if (colon !== -1) {
    if (!/^\d{1,5}$/.test(host.slice(colon + 1))) throw new Error("proxy_hosts: invalid port");
    host = host.slice(0, colon);
  }
  host = host.replace(/\.+$/, "");
  const wildcard = host.startsWith("*.");
  const base = wildcard ? host.slice(2) : host;
  if (!base || base.length > 253) throw new Error("proxy_hosts: invalid hostname");
  for (const label of base.split(".")) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) throw new Error("proxy_hosts: invalid hostname");
  }
  return wildcard ? "*." + base : base;
}

function parseProxyHosts(value) {
  const list = Array.isArray(value) ? value : (typeof value === "string" ? value.split(/[\s,]+/) : []);
  const hosts = [];
  for (const item of list) {
    const host = normalizeProxyHost(item);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

function parseTargetUrl(value, label) {
  let target;
  try { target = new URL(String(value || "")); }
  catch { throw new Error(`${label}: must be a valid URL`); }
  if (target.protocol !== "https:") throw new Error(`${label}: must use https:`);
  return target.toString().replace(/\/$/, "");
}

function parseSite(site, index) {
  if (!site || typeof site !== "object") throw new Error(`sites[${index}]: must be an object`);
  const id = String(site.id || "").trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) {
    throw new Error(`sites[${index}].id: 1-64 chars [A-Za-z0-9_-], starting alphanumeric`);
  }
  return {
    id,
    prefix: parseProxyPrefix(site.proxy_prefix),
    hosts: parseProxyHosts(site.proxy_hosts),
    targetUrl: parseTargetUrl(site.target_url, `sites[${index}].target_url`),
    enabled: site.enabled !== false,
    captcha: normalizeCaptcha(site.captcha),
    apiProxy: normalizeApiProxy(site.api_proxy),
    externalCallback: normalizeCallback(site.external_callback),
  };
}

function loadConfig(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const port = parseInt(String(raw.port || 3030), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port: 1-65535");

  const sites = Array.isArray(raw.sites) && raw.sites.length
    ? raw.sites.map(parseSite)
    : [{
        id: "default",
        prefix: parseProxyPrefix(raw.proxy_prefix),
        targetUrl: parseTargetUrl(raw.target_url, "target_url"),
        enabled: true,
        apiProxy: normalizeApiProxy(raw.api_proxy),
        externalCallback: normalizeCallback(raw.external_callback),
      }];
  const ids = new Set();
  const prefixes = new Set();
  const hosts = new Set();
  for (const site of sites) {
    if (ids.has(site.id)) throw new Error(`duplicate site id: ${site.id}`);
    const claimsRootPrefix = site.prefix !== "" || site.hosts.length === 0;
    if (claimsRootPrefix && prefixes.has(site.prefix)) throw new Error(`duplicate proxy_prefix: ${site.prefix || "/"}`);
    ids.add(site.id);
    if (claimsRootPrefix) prefixes.add(site.prefix);
    for (const host of site.hosts) {
      if (hosts.has(host)) throw new Error(`duplicate proxy_hosts: ${host}`);
      hosts.add(host);
    }
  }
  if (!sites.some(site => site.enabled)) throw new Error("at least one site must be enabled");

  return {
    adminPath: parseAdminPath(raw.admin_path),
    adminUsername: parseAdminUsername(raw.admin_username || "admin"),
    adminPassword: parseAdminPassword(raw.admin_password),
    bindHost: raw.bind_host || "0.0.0.0",
    port,
    sites,
  };
}

function main() {
  const input = process.argv[2] || "config.json";
  const configPath = path.resolve(process.cwd(), input);
  if (!fs.existsSync(configPath)) throw new Error(`Config not found: ${configPath}`);

  const result = loadConfig(configPath);
  console.log(`Config OK: ${configPath}`);
  console.log(`Sites: ${result.sites.length}`);
  for (const site of result.sites) {
    console.log(`- ${site.id}: ${site.targetUrl} via ${site.prefix || "(root)"}${site.enabled ? "" : " (disabled)"}`);
  }
  console.log(`Bind host: ${result.bindHost}`);
  console.log(`Admin path: ${result.adminPath}`);
  console.log(`Admin username: ${result.adminUsername}`);
}

try { main(); }
catch (e) { console.error(`Config check failed: ${e.message}`); process.exit(1); }
