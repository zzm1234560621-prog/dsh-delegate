'use strict';

/**
 * MCP over Streamable HTTP（给 Gemini 网页版这类云端客户端用）。
 *
 * 本地 stdio 版（lib/mcp.js）是宿主拉起的进程；云端客户端连不到 127.0.0.1，
 * 所以这里把同一套工具包成 HTTPS 可达的端点：
 *
 *   POST /mcp             JSON-RPC（initialize / tools/list / tools/call）
 *   GET  /.well-known/oauth-protected-resource
 *   GET  /.well-known/oauth-authorization-server
 *   POST /oauth/register  动态客户端注册（Gemini 用这个）
 *   GET/POST /oauth/authorize  口令页 → 授权码
 *   POST /oauth/token     code / refresh_token 换 access token
 *
 * 防护：
 *   - 必须 Bearer token（OAuth access token，或配置的静态 apiKey）；
 *   - Host 只接受配置的公开域名与本机回环；
 *   - 只暴露 dsh_task / dsh_parallel / dsh_job；
 *   - 任务工作目录必须落在 httpAllowedRoots 里，沙箱强制 workspace-write、
 *     审批强制 never；单次等待上限 httpSoftWaitMs（默认 20 秒，避免云端超时）；
 *   - 每 token 每分钟限流；请求体上限 1MB；所有工具调用写审计日志。
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const mcp = require('./mcp');
const { dshHome } = require('./dsh');
const { readSettings, writeSettings } = require('./config');

const ALLOWED_TOOLS = new Set(['dsh_task', 'dsh_parallel', 'dsh_job', 'dsh_allow']);

function storeFile() {
  return path.join(dshHome(), 'http-oauth.json');
}

function logFile() {
  return path.join(dshHome(), 'logs', 'mcp-http.log');
}

function audit(line) {
  try {
    fs.mkdirSync(path.dirname(logFile()), { recursive: true });
    fs.appendFileSync(logFile(), `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* 审计写不进去不影响主流程 */
  }
}

function loadStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    return { clients: {}, codes: {}, tokens: {}, refreshes: {}, ...parsed };
  } catch {
    return { clients: {}, codes: {}, tokens: {}, refreshes: {} };
  }
}

function saveStore(store) {
  try {
    fs.writeFileSync(storeFile(), JSON.stringify(store, null, 2));
  } catch {
    /* ignore */
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function html(res, status, body) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function underRoot(cwd, roots) {
  const value = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return roots.some((root) => {
    const prefix = String(root).replace(/\\/g, '/').replace(/\/+$/, '');
    return value === prefix || value.startsWith(`${prefix}/`);
  });
}

/** 把一个 JSON-RPC 消息交给 mcp.js 处理，拿到回包（无 id 的通知返回 null）。 */
function callMcp(message, timeoutMs) {
  if (!message || typeof message !== 'object') {
    return Promise.resolve({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  }

  if (message.id === undefined) {
    const sink = { reply() {}, replyError() {}, notify() {} };
    mcp.TRANSPORT.run(sink, () => mcp.handle(message));
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(
      () => finish({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'timeout waiting for result' } }),
      timeoutMs,
    );
    const sink = {
      reply(id, result) {
        finish({ jsonrpc: '2.0', id, result });
      },
      replyError(id, code, text) {
        finish({ jsonrpc: '2.0', id, error: { code, message: text } });
      },
      notify() {},
    };
    mcp.TRANSPORT.run(sink, () => mcp.handle(message));
  });
}

/** 把 tools/call 的参数收紧到允许范围；返回新的 message 或 { error }。 */
function enforcePolicy(message, options) {
  if (!message || message.method !== 'tools/call') return { message };
  const params = message.params || {};
  const name = params.name;
  if (!ALLOWED_TOOLS.has(name)) {
    return { error: `工具 ${name} 未在 HTTP 端点开放（只有 dsh_task / dsh_parallel / dsh_job / dsh_allow）` };
  }
  if (name === 'dsh_allow') {
    return { message };
  }

  const args = { ...(params.arguments || {}) };
  const roots = options.allowedRoots;
  const softWait = options.softWaitMs;

  const fixTaskArgs = (target) => {
    if (!target || typeof target !== 'object') return '任务参数无效';
    const cwd = target.cwd ? path.resolve(target.cwd) : path.resolve(roots[0]);
    if (!underRoot(cwd, roots)) {
      return `工作目录不在允许范围内：${target.cwd || '(默认)'}；允许：${roots.join(', ')}`;
    }
    target.cwd = cwd;
    target.permission_mode = 'workspace-write';
    target.approval_policy = 'never';
    const asked = Number(target.soft_wait_ms);
    target.soft_wait_ms = Number.isFinite(asked) && asked > 0 ? Math.min(asked, softWait) : softWait;
    return null;
  };

  if (name === 'dsh_task') {
    const problem = fixTaskArgs(args);
    if (problem) return { error: problem };
  } else if (name === 'dsh_parallel') {
    const tasks = Array.isArray(args.tasks) ? args.tasks : [];
    if (!tasks.length) return { error: 'tasks 不能为空' };
    if (tasks.length > options.maxParallel) return { error: `一次最多 ${options.maxParallel} 个任务` };
    const fixed = [];
    for (const task of tasks) {
      const copy = { ...task };
      copy.cwd = task.cwd || roots[0];
      const problem = fixTaskArgs(copy);
      if (problem) return { error: problem };
      fixed.push(copy);
    }
    args.tasks = fixed;
    if (args.concurrency !== undefined) {
      args.concurrency = Math.min(Number(args.concurrency) || 1, options.maxParallel);
    }
    args.soft_wait_ms = Math.min(Number(args.soft_wait_ms) || softWait, softWait);
  } else if (name === 'dsh_job') {
    const asked = Number(args.wait_ms);
    args.wait_ms = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 30000) : 20000;
  }

  return { message: { ...message, params: { ...params, arguments: args } } };
}

function createLimiter(perMinute) {
  const hits = new Map();
  return function allow(key) {
    const now = Date.now();
    const windowStart = now - 60_000;
    const list = (hits.get(key) || []).filter((t) => t > windowStart);
    if (list.length >= perMinute) {
      hits.set(key, list);
      return false;
    }
    list.push(now);
    hits.set(key, list);
    if (hits.size > 500) for (const [k, v] of hits) if (!v.length) hits.delete(k);
    return true;
  };
}

function escapeHtml(text) {
  return String(text).replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
}

/**
 * @param {object} options
 * @param {number} [options.port]
 * @param {string} [options.publicHost] 例 dsh.example.com（Cloudflare 上的域名）
 * @param {string[]} [options.allowedRoots]
 * @param {string} [options.passcode] 授权页口令；空则启动时生成
 * @param {string} [options.apiKey] 静态 Bearer（测试用）
 */
async function start(options = {}) {
  const settings = readSettings();
  const port = Number(options.port) || Number(settings.httpPort) || 7790;
  const publicHost = String(options.publicHost || settings.httpPublicHost || '').trim();
  const allowedRoots = (options.allowedRoots || settings.httpAllowedRoots || []).map((p) => path.resolve(p));
  const passcode = String(options.passcode || settings.httpPasscode || '');
  const apiKey = String(options.apiKey || settings.httpApiKey || '');
  const ratePerMin = Number(options.ratePerMin || settings.httpRatePerMin) || 30;
  const softWaitMs = Number(options.softWaitMs || settings.httpSoftWaitMs) || 20000;
  const maxParallel = Number(options.maxParallel) || 8;

  if (!allowedRoots.length) throw new Error('httpAllowedRoots 为空：拒绝在没有工作目录白名单的情况下开放 HTTP');
  if (!publicHost) throw new Error('httpPublicHost 为空：把域名填进来（例如 dsh.example.com）');

  let code = passcode;
  if (!code) {
    code = String(Math.floor(100000 + Math.random() * 900000));
    writeSettings({ httpPasscode: code });
    console.log(`[dsh-delegate] 未配置口令，已生成授权口令并写入设置：${code}`);
  }

  const allow = createLimiter(ratePerMin);
  const store = loadStore();
  const baseUrl = `https://${publicHost}`;

  const allowedHost = (host) => {
    if (!host) return false;
    const value = String(host).split(':')[0].toLowerCase();
    return value === publicHost.toLowerCase() || value === '127.0.0.1' || value === 'localhost';
  };

  const tokenValid = (token) => {
    if (!token) return null;
    if (apiKey && token === apiKey) return { kind: 'apikey', label: 'api-key' };
    const entry = store.tokens[sha256(token)];
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt < Date.now()) return null;
    return { kind: 'oauth', label: entry.clientName || 'oauth', clientId: entry.clientId };
  };

  const findClient = (id) => store.clients[id] || null;

  const issueToken = (clientId, clientName) => {
    const access = randomToken(32);
    const refresh = randomToken(32);
    const expiresAt = Date.now() + 3600_000 * 24 * 7;
    store.tokens[sha256(access)] = { clientId, clientName, expiresAt, createdAt: Date.now() };
    store.refreshes[sha256(refresh)] = { clientId, clientName, expiresAt: expiresAt + 3600_000 * 24 * 30 };
    saveStore(store);
    return { access_token: access, token_type: 'Bearer', expires_in: 3600 * 24 * 7, refresh_token: refresh };
  };

  const validateAuthorize = (query) => {
    const client = findClient(query.client_id);
    if (!client) return { error: '未知的 client_id' };
    if (query.response_type !== 'code') return { error: 'response_type 必须是 code' };
    if (!query.redirect_uri || !client.redirect_uris.includes(query.redirect_uri)) {
      return { error: 'redirect_uri 未注册' };
    }
    if (!query.code_challenge || query.code_challenge_method !== 'S256') {
      return { error: '需要 PKCE（code_challenge, S256）' };
    }
    return { client };
  };

  const HIDDEN_FIELDS = [
    'client_id',
    'redirect_uri',
    'state',
    'code_challenge',
    'code_challenge_method',
    'response_type',
    'resource',
  ];

  const renderConsent = (query, error = '') => `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权 DSH MCP</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;justify-content:center;padding:40px}
main{max-width:460px;width:100%}h1{font-size:18px}input,button{font-size:15px;padding:8px 10px;width:100%;box-sizing:border-box}
input{background:#1c1c1c;border:1px solid #444;color:#eee;border-radius:6px;margin:12px 0}
button{background:#3b82f6;border:0;color:#fff;border-radius:6px;cursor:pointer}
code{background:#222;padding:2px 6px;border-radius:4px}.err{color:#f87171}</style></head>
<body><main><h1>允许 ${escapeHtml(query.client_id)} 访问本机 DSH？</h1>
${query.client_name ? `<p>应用：<b>${escapeHtml(query.client_name)}</b></p>` : ''}
<p>授权后它可以在本机 DSH 上执行任务（仅限白名单目录：${escapeHtml(allowedRoots.join(', '))}）。</p>
<form method="post" action="/oauth/authorize">
${HIDDEN_FIELDS.map((k) => (query[k] !== undefined ? `<input type="hidden" name="${k}" value="${escapeHtml(query[k])}">` : '')).join('')}
<label for="passcode">授权口令（在 dsh-delegate 启动日志或设置里查看）</label>
<input id="passcode" name="passcode" type="password" autocomplete="off" required>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<button type="submit">批准授权</button>
</form></main></body></html>`;

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHost(req.headers.host)) return json(res, 403, { error: 'forbidden host' });
      const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

      if (url.pathname === '/health' && req.method === 'GET') {
        return json(res, 200, { ok: true, name: 'dsh-delegate', host: publicHost });
      }

      // --- OAuth discovery
      if (url.pathname === '/.well-known/oauth-protected-resource' && req.method === 'GET') {
        return json(res, 200, {
          resource: `${baseUrl}/mcp`,
          authorization_servers: [baseUrl],
          bearer_methods_supported: ['header'],
          resource_name: 'dsh-delegate',
          scopes_supported: ['dsh:delegate'],
        });
      }

      if (url.pathname === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
        return json(res, 200, {
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/oauth/authorize`,
          token_endpoint: `${baseUrl}/oauth/token`,
          registration_endpoint: `${baseUrl}/oauth/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['dsh:delegate'],
        });
      }

      // --- Dynamic Client Registration
      if (url.pathname === '/oauth/register' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u) => typeof u === 'string') : [];
        if (!redirectUris.length) return json(res, 400, { error: 'invalid_client_metadata', error_description: 'redirect_uris required' });
        const clientId = `dsh-${randomToken(12)}`;
        const clientName = String(body.client_name || 'MCP client').slice(0, 80);
        store.clients[clientId] = { clientName, redirect_uris: redirectUris, createdAt: Date.now() };
        saveStore(store);
        audit(`register client=${clientId} name=${clientName} redirects=${redirectUris.join(',')}`);
        return json(res, 201, {
          client_id: clientId,
          client_name: clientName,
          redirect_uris: redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        });
      }

      // --- Authorization endpoint
      if (url.pathname === '/oauth/authorize' && req.method === 'GET') {
        const query = Object.fromEntries(url.searchParams.entries());
        const check = validateAuthorize(query);
        if (check.error) return html(res, 400, `<p style="font-family:sans-serif">${escapeHtml(check.error)}</p>`);
        query.client_name = check.client.clientName;
        return html(res, 200, renderConsent(query));
      }

      if (url.pathname === '/oauth/authorize' && req.method === 'POST') {
        const raw = await readBody(req);
        const form = new URLSearchParams(raw);
        const query = Object.fromEntries(form.entries());
        const check = validateAuthorize(query);
        if (check.error) return html(res, 400, `<p style="font-family:sans-serif">${escapeHtml(check.error)}</p>`);
        query.client_name = check.client.clientName;
        if (String(query.passcode || '') !== code) {
          return html(res, 401, renderConsent(query, '口令不对'));
        }
        const grant = randomToken(24);
        store.codes[sha256(grant)] = {
          clientId: query.client_id,
          clientName: check.client.clientName,
          redirectUri: query.redirect_uri,
          codeChallenge: query.code_challenge,
          expiresAt: Date.now() + 5 * 60_000,
        };
        saveStore(store);
        const redirect = new URL(query.redirect_uri);
        redirect.searchParams.set('code', grant);
        if (query.state !== undefined) redirect.searchParams.set('state', query.state);
        audit(`authorize client=${query.client_id}`);
        res.writeHead(302, { location: redirect.toString() });
        res.end();
        return undefined;
      }

      // --- Token endpoint
      if (url.pathname === '/oauth/token' && req.method === 'POST') {
        const raw = await readBody(req);
        let params;
        try {
          params = Object.fromEntries(new URLSearchParams(raw).entries());
        } catch {
          params = {};
        }
        if (!params.grant_type) {
          try {
            params = JSON.parse(raw);
          } catch {
            /* keep empty */
          }
        }

        if (params.grant_type === 'authorization_code') {
          const key = sha256(params.code || '');
          const record = store.codes[key];
          if (!record || record.expiresAt < Date.now()) {
            return json(res, 400, { error: 'invalid_grant', error_description: 'code invalid or expired' });
          }
          if (record.clientId !== params.client_id) {
            return json(res, 400, { error: 'invalid_grant', error_description: 'client mismatch' });
          }
          if (record.redirectUri !== params.redirect_uri) {
            return json(res, 400, { error: 'invalid_grant', error_description: 'redirect mismatch' });
          }
          const verifier = String(params.code_verifier || '');
          const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
          if (challenge !== record.codeChallenge) {
            return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE failed' });
          }
          delete store.codes[key];
          const tokens = issueToken(record.clientId, record.clientName);
          audit(`token client=${record.clientId}`);
          return json(res, 200, tokens);
        }

        if (params.grant_type === 'refresh_token') {
          const key = sha256(params.refresh_token || '');
          const record = store.refreshes[key];
          if (!record || record.expiresAt < Date.now()) {
            return json(res, 400, { error: 'invalid_grant', error_description: 'refresh invalid' });
          }
          const tokens = issueToken(record.clientId, record.clientName);
          return json(res, 200, tokens);
        }

        return json(res, 400, { error: 'unsupported_grant_type' });
      }

      // --- MCP endpoint
      if (url.pathname === '/mcp') {
        if (req.method === 'GET') {
          res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'SSE stream not supported; POST JSON-RPC to /mcp' }));
        }
        if (req.method === 'DELETE') {
          return json(res, 200, { ok: true });
        }
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });

        const auth = String(req.headers.authorization || '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        const who = tokenValid(token);
        if (!who) {
          res.writeHead(401, {
            'www-authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
            'content-type': 'application/json',
          });
          return res.end(JSON.stringify({ error: 'unauthorized' }));
        }
        if (!allow(who.label)) {
          res.writeHead(429, { 'retry-after': '30', 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'rate limited' }));
        }

        let payload;
        try {
          payload = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        }

        const messages = Array.isArray(payload) ? payload : [payload];
        const replies = [];

        for (const message of messages) {
          let current = message;
          if (current && current.method === 'tools/call') {
            const decision = enforcePolicy(current, { allowedRoots, softWaitMs, maxParallel });
            if (decision.error) {
              replies.push({
                jsonrpc: '2.0',
                id: current.id,
                error: { code: -32603, message: `策略拒绝：${decision.error}` },
              });
              audit(`deny tool=${current.params && current.params.name} reason=${decision.error}`);
              continue;
            }
            current = decision.message;
            if (current.params && current.params.name) {
              audit(
                `call tool=${current.params.name} token=${who.label} args=${JSON.stringify(current.params.arguments || {}).slice(0, 200)}`,
              );
            }
          }
          const reply = await callMcp(current, softWaitMs + 15000);
          if (reply) {
            // HTTP 端点只暴露白名单里的工具：dsh_allow（改白名单的）这类管理工具
            // 只给本机 stdio 客户端用，云端客户端连列都列不到。
            if (current && current.method === 'tools/list' && reply.result && Array.isArray(reply.result.tools)) {
              reply.result.tools = reply.result.tools.filter((tool) => ALLOWED_TOOLS.has(tool.name));
            }
            replies.push(reply);
          }
        }

        const headers = {};
        if (messages.some((m) => m && m.method === 'initialize')) {
          headers['mcp-session-id'] = randomToken(12);
        }
        if (!replies.length) {
          res.writeHead(202, headers);
          return res.end();
        }
        return json(res, 200, Array.isArray(payload) ? replies : replies[0], headers);
      }

      return json(res, 404, { error: 'not found' });
    } catch (cause) {
      try {
        json(res, 500, { error: cause && cause.message ? cause.message : 'internal error' });
      } catch {
        /* socket already gone */
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    server,
    port,
    url: `https://${publicHost}/mcp`,
    localUrl: `http://127.0.0.1:${port}/mcp`,
    passcode: code,
    allowedRoots,
  };
}

module.exports = { start, enforcePolicy, underRoot };
