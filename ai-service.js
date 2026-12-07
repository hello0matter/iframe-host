"use strict";

const DEFAULT_BASE_URL = "https://api.1314mc.net/v1";
const DEFAULT_MODEL = "gpt-5.5";
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_AUDIT_ROWS = 16;
const MAX_BODY_CHARS = 6000;

function text(value, max = 500) {
  return String(value == null ? "" : value).slice(0, max);
}

function normalizeAiConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const protocol = source.protocol === "responses" ? "responses" : "chat_completions";
  let baseUrl;
  try { baseUrl = new URL(String(source.base_url || DEFAULT_BASE_URL)); }
  catch { throw new Error("ai.base_url must be an absolute http(s) URL"); }
  if (!/^https?:$/.test(baseUrl.protocol)) throw new Error("ai.base_url must use http or https");
  const timeoutMs = Math.max(3000, Math.min(Number(source.timeout_ms) || DEFAULT_TIMEOUT_MS, 120000));
  const maxTokens = Math.max(200, Math.min(Number(source.max_tokens) || 3000, 16000));
  return {
    enabled: source.enabled === true,
    baseUrl: baseUrl.toString().replace(/\/$/, ""),
    model: text(source.model || DEFAULT_MODEL, 120) || DEFAULT_MODEL,
    protocol,
    apiKey: typeof source.api_key === "string" ? source.api_key.trim() : "",
    apiKeyEnv: text(source.api_key_env || "IH_AI_API_KEY", 120) || "IH_AI_API_KEY",
    timeoutMs,
    maxTokens,
  };
}

function serializeAiConfig(ai) {
  return {
    enabled: ai.enabled === true,
    base_url: ai.baseUrl,
    model: ai.model,
    protocol: ai.protocol,
    api_key: ai.apiKey || "",
    api_key_env: ai.apiKeyEnv,
    timeout_ms: ai.timeoutMs,
    max_tokens: ai.maxTokens,
  };
}

function resolveApiKey(ai) {
  return String(process.env[ai.apiKeyEnv] || ai.apiKey || "").trim();
}

function publicAiSettings(ai) {
  return {
    enabled: ai.enabled === true,
    base_url: ai.baseUrl,
    model: ai.model,
    protocol: ai.protocol,
    api_key_env: ai.apiKeyEnv,
    timeout_ms: ai.timeoutMs,
    max_tokens: ai.maxTokens,
    has_api_key: !!resolveApiKey(ai),
    api_key_source: process.env[ai.apiKeyEnv] ? "environment" : (ai.apiKey ? "stored" : "none"),
  };
}

function endpointFor(ai) {
  if (/\/chat\/completions$/i.test(ai.baseUrl) || /\/responses$/i.test(ai.baseUrl)) return ai.baseUrl;
  return ai.baseUrl + (ai.protocol === "responses" ? "/responses" : "/chat/completions");
}

const SECRET_KEY = /(authorization|cookie|set-cookie|token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|session|csrf)/i;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER = /(Bearer\s+)[A-Za-z0-9._~+\/=-]+/gi;
const JWT = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const LONG_HEX = /\b[a-f0-9]{32,}\b/gi;
const PHONE = /(?<!\d)(?:\+?86[ -]?)?1[3-9]\d{9}(?!\d)/g;

function redactString(value, max = MAX_BODY_CHARS) {
  return text(value, max)
    .replace(BEARER, "$1[REDACTED]")
    .replace(JWT, "[REDACTED_JWT]")
    .replace(LONG_HEX, "[REDACTED_HEX]")
    .replace(EMAIL, "[REDACTED_EMAIL]")
    .replace(PHONE, "[REDACTED_PHONE]");
}

function redact(value, depth = 0, key = "") {
  if (depth > 8) return "[TRUNCATED]";
  if (value == null) return value;
  if (SECRET_KEY.test(key)) return "[REDACTED]";
  if (typeof value === "string") {
    const clipped = text(value, MAX_BODY_CHARS);
    if (/^data:[^,]+;base64,/i.test(clipped)) return "[BINARY_OMITTED]";
    return redactString(clipped);
  }
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 40).map(item => redact(item, depth + 1, key));
  const out = {};
  for (const [name, item] of Object.entries(value).slice(0, 60)) out[name] = redact(item, depth + 1, name);
  return out;
}

function trimAuditRow(row) {
  const request = row.request || {};
  const response = row.response || {};
  return {
    time: row.timestamp ? new Date(row.timestamp).toISOString() : "",
    method: text(request.method, 12),
    path: text(request.path, 500),
    query: text(request.query, 1000),
    status: response.status,
    type: row.type || "",
    duration_ms: row.duration_ms,
    request_content_type: text(request.content_type, 200),
    response_content_type: text(response.content_type, 200),
    request_headers: redact(request.headers || {}),
    response_headers: redact(response.headers || {}),
    request_body: redact(request.body || ""),
    response_body: redact(response.body || ""),
  };
}

function buildPrompt({ site, rules, audit }) {
  const context = {
    site: {
      id: site.id,
      name: site.name,
      target_url: site.targetBase,
      proxy_hosts: site.proxyHosts || [],
    },
    current_rules: (rules || []).slice(0, 60).map(rule => redact({
      enabled: rule.enabled, direction: rule.direction, url_pattern: rule.url_pattern,
      match_mode: rule.match_mode, target: rule.target, key: rule.key,
    })),
    recent_traffic: (audit || []).slice(0, MAX_AUDIT_ROWS).map(trimAuditRow),
  };
  const system = [
    "You are a defensive web-proxy payment diagnostics assistant.",
    "Analyze only the supplied redacted traffic samples. Do not invent endpoints or values.",
    "Goal: explain why a payment/checkout flow is broken and propose safe, minimal request/response value rules.",
    "Identify the observed stage: method list, order creation, cashier redirect or QR rendering, or settlement. Distinguish evidence from guesses and say what sample is missing.",
    "Separate the customer's requested amount, VMQ matching adjustment, upstream cashier quote, and confirmed settlement. Do not propose rules that change charged, credited, or settled amounts, or treat a query parameter or display-only rewrite as the authoritative price.",
    "Rules use these fields: enabled, direction (request|response), url_pattern, match_mode (regex|literal), target (json|header|form|text|query), key, code, timeout_ms.",
    "target=query is valid only for direction=request. JSON keys support wildcards such as data.items[*].pay_amount. text uses a capture regex as key and replaces capture group 1 when present.",
    "Scripts run in an isolated sandbox. Available variables: value, key, request, response, site, console. Return the replacement value; return undefined to keep the original; null removes a header/form/query value, stores JSON null, or clears text.",
    "Never suggest automatic payment, credential theft, captcha bypass, forged signatures, or hiding security warnings.",
    "Return ONLY a JSON object with keys: summary (string), observations (array of strings), risks (array of strings), recommended_rules (array of rule objects).",
    "Keep at most 6 recommended rules. If there is not enough evidence, return an empty array and say what traffic or audit records are needed.",
  ].join(" ");
  const user = "Site and redacted traffic:\n" + JSON.stringify(context, null, 2);
  return { system, user };
}

function parseJsonReply(raw) {
  const body = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try { return JSON.parse(body); } catch {}
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(body.slice(start, end + 1)); } catch {}
  }
  throw new Error("AI returned a non-JSON answer");
}

function normalizeRecommendations(parsed, parseRule) {
  const list = Array.isArray(parsed && parsed.recommended_rules) ? parsed.recommended_rules : [];
  const accepted = [];
  const rejected = [];
  list.slice(0, 8).forEach((raw, index) => {
    try {
      const normalized = parseRule([raw])[0];
      if (!normalized) throw new Error("empty rule");
      accepted.push({
        enabled: false,
        direction: normalized.direction,
        url_pattern: normalized.urlPattern,
        match_mode: normalized.matchMode,
        target: normalized.target,
        key: normalized.key,
        code: normalized.code,
        timeout_ms: normalized.timeoutMs,
      });
    } catch (error) {
      rejected.push({ index: index + 1, message: error.message });
    }
  });
  return {
    summary: text(parsed && parsed.summary || "", 4000),
    observations: Array.isArray(parsed && parsed.observations) ? parsed.observations.slice(0, 12).map(item => text(item, 1000)) : [],
    risks: Array.isArray(parsed && parsed.risks) ? parsed.risks.slice(0, 12).map(item => text(item, 1000)) : [],
    recommended_rules: accepted,
    rejected_rules: rejected,
  };
}

function createAiService(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("global fetch is unavailable; Node 18+ is required");

  async function call(ai, messages, maxTokens) {
    if (ai.enabled !== true) throw new Error("ai.disabled");
    const apiKey = resolveApiKey(ai);
    if (!apiKey) throw new Error("ai.api_key_missing");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ai.timeoutMs);
    try {
      const response = await fetchImpl(endpointFor(ai), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + apiKey },
        body: JSON.stringify(ai.protocol === "responses" ? {
          model: ai.model,
          input: [
            { role: "system", content: [{ type: "input_text", text: messages.system }] },
            { role: "user", content: [{ type: "input_text", text: messages.user }] },
          ],
          max_output_tokens: maxTokens,
        } : {
          model: ai.model,
          messages: [{ role: "system", content: messages.system }, { role: "user", content: messages.user }],
          temperature: 0.2,
          max_tokens: maxTokens,
        }),
        signal: controller.signal,
      });
      const raw = await response.text();
      if (!response.ok) throw new Error(`ai.upstream_${response.status}: ${redactString(raw, 500)}`);
      let data;
      try { data = JSON.parse(raw); } catch { throw new Error("ai.invalid_upstream_json"); }
      if (ai.protocol === "responses") {
        const output = Array.isArray(data.output) ? data.output : [];
        const parts = output.flatMap(item => Array.isArray(item.content) ? item.content : []).map(part => part && part.text).filter(Boolean);
        if (parts.length) return parts.join("\n");
        if (typeof data.output_text === "string") return data.output_text;
      } else {
        const choice = data.choices && data.choices[0];
        const content = choice && choice.message && choice.message.content;
        if (typeof content === "string") return content;
        if (Array.isArray(content)) return content.map(part => part && part.text || "").join("");
      }
      throw new Error("ai.empty_upstream_reply");
    } catch (error) {
      if (error && error.name === "AbortError") throw new Error("ai.timeout");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function test(ai) {
    const reply = await call(ai, {
      system: "Reply with exactly: OK",
      user: "Connection test from iframe-host admin. Do not include any secret.",
    }, 20);
    return { ok: true, model: ai.model, endpoint: endpointFor(ai), reply: text(reply, 80) };
  }

  async function analyze({ ai, site, rules, audit, parseRule }) {
    const prompt = buildPrompt({ site, rules, audit });
    const reply = await call(ai, prompt, ai.maxTokens);
    const parsed = parseJsonReply(reply);
    return {
      ok: true,
      model: ai.model,
      generated_at: new Date().toISOString(),
      ...normalizeRecommendations(parsed, parseRule),
    };
  }

  return { test, analyze, call };
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  normalizeAiConfig,
  serializeAiConfig,
  publicAiSettings,
  resolveApiKey,
  endpointFor,
  redact,
  redactString,
  createAiService,
  parseJsonReply,
};
