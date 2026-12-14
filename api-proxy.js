function normalizeApiProxy(raw) {
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) throw new Error('api_proxy: invalid configuration');
  const source = raw || {};
  for (const key of ['enabled', 'apply_request_rules', 'apply_response_rules', 'rewrite_request_headers', 'ai_enabled', 'apply_ai_request', 'apply_ai_response']) {
    if (source[key] !== undefined && typeof source[key] !== 'boolean') throw new Error('api_proxy: invalid boolean');
  }
  const paths = source.path_prefixes === undefined ? ['/v1'] : source.path_prefixes;
  if (!Array.isArray(paths) || !paths.length || paths.length > 32 || paths.some(p => typeof p !== 'string' || p.length > 256 || !/^\/(?:[A-Za-z0-9_~.-]+\/?)*$/.test(p) || p.split('/').some(s => s === '.' || s === '..'))) throw new Error('api_proxy: invalid path prefixes');
  function seconds(key) {
    const n = source[key] === undefined ? 120 : source[key];
    if (!Number.isInteger(n) || n < 1 || n > 3600) throw new Error('api_proxy: timeout must be 1-3600 seconds');
    return n;
  }
  const ai = normalizeAiPlugin(source.ai_plugin);
  return {
    enabled: source.enabled === true,
    path_prefixes: [...new Set(paths.map(p => p === '/' ? p : p.replace(/\/$/, '')))],
    first_byte_timeout_seconds: seconds('first_byte_timeout_seconds'),
    idle_timeout_seconds: seconds('idle_timeout_seconds'),
    apply_request_rules: source.apply_request_rules === true,
    // Enabling ai_enabled alone must work. These two are advanced opt-outs.
    apply_ai_request: source.apply_ai_request !== false,
    apply_ai_response: source.apply_ai_response !== false,
    apply_response_rules: source.apply_response_rules === true,
    rewrite_request_headers: source.rewrite_request_headers === true,
    ai_enabled: source.ai_enabled === true,
    ai_plugin: ai,
  };
}

function normalizeAiPlugin(raw) {
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) throw new Error('api_proxy: invalid AI plugin');
  const source = raw || {};
  const roles = Array.isArray(source.roles) ? source.roles : ['system', 'developer'];
  if (roles.some(role => !['system', 'developer', 'user'].includes(role))) throw new Error('api_proxy: invalid AI roles');
  const urls = Array.isArray(source.urls) ? source.urls : [];
  if (urls.length > 32 || urls.some(u => typeof u !== 'string' || !u.startsWith('/') || u.length > 512)) throw new Error('api_proxy: invalid AI urls');
  // Existing URL lists keep the old "only these paths" behaviour. With no list,
  // auto-detection avoids requiring every AI endpoint to live under /v1.
  const match = source.match === undefined ? (urls.length ? 'paths' : 'auto') : source.match;
  if (!['auto', 'paths', 'all'].includes(match)) throw new Error('api_proxy: invalid AI match mode');
  const action = ['append', 'prepend', 'replace'].includes(source.action) ? source.action : 'append';
  const text = typeof source.text === 'string' ? source.text : '';
  if (Buffer.byteLength(text) > 8192) throw new Error('api_proxy: AI text too large');
  const skipIfContains = typeof source.skip_if_contains === 'string' ? source.skip_if_contains : '';
  const responseMode = ['off', 'replace'].includes(source.response_mode) ? source.response_mode : 'off';
  return {
    match,
    urls: [...new Set(urls.map(u => u.replace(/\/$/, '') || '/'))],
    roles: [...new Set(roles)],
    action,
    text,
    skip_if_contains: skipIfContains,
    response_mode: responseMode,
  };
}

function matchesApiProxy(config, pathname) {
  return config?.enabled === true && config.path_prefixes.some(p => p === '/' || pathname === p || pathname.startsWith(p + '/'));
}

module.exports = { normalizeApiProxy, normalizeAiPlugin, matchesApiProxy };
