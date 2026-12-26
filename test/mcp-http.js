#!/usr/bin/env node
'use strict';

/**
 * Streamable HTTP MCP：鉴权、OAuth（DCR + PKCE）、工具白名单与目录策略。
 * 全程本机 127.0.0.1，不碰真实设置（显式传参、DSH_HOME 隔离）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const sandbox = path.join(os.tmpdir(), `dsh-http-${Date.now()}`);
fs.mkdirSync(sandbox, { recursive: true });
process.env.DSH_HOME = sandbox;

const ROOT = path.join(__dirname, '..');
const { start, enforcePolicy } = require(path.join(ROOT, 'lib', 'mcp-http'));

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name + (detail ? ` — ${detail}` : ''));
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const PORT = 7805;
const apiKey = 'test-api-key';
const passcode = '246810';

function request(method, p, { headers = {}, body, form } = {}) {
  return new Promise((resolve, reject) => {
    const payload = form ? new URLSearchParams(form).toString() : body !== undefined ? JSON.stringify(body) : undefined;
    const h = { ...headers };
    if (form) h['content-type'] = 'application/x-www-form-urlencoded';
    else if (body !== undefined) h['content-type'] = 'application/json';
    if (payload) h['content-length'] = Buffer.byteLength(payload);
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: h }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

(async () => {
  const started = await start({
    port: PORT,
    publicHost: 'dsh.example.com',
    allowedRoots: ['D:/chinese game'],
    passcode,
    apiKey,
  });

  console.log('\n== 鉴权 ==');
  {
    const health = await request('GET', '/health');
    check('/health 无需鉴权', health.status === 200);
    const no = await request('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    check('无 token → 401', no.status === 401);
    check('401 带 resource_metadata', /resource_metadata=/.test(no.headers['www-authenticate'] || ''));
    const bad = await request('POST', '/mcp', {
      headers: { authorization: 'Bearer nope' },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    check('错 token → 401', bad.status === 401);
    const ok = await request('POST', '/mcp', {
      headers: { authorization: 'Bearer ' + apiKey },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    check('静态 apiKey 可用', ok.status === 200 && ok.text.includes('dsh_task'));
    const names = (JSON.parse(ok.text).result.tools || []).map((t) => t.name);
    check('HTTP 列出 dsh_allow（云端也能管白名单）', names.includes('dsh_allow'));
    check('HTTP 列 4 个工具', names.length === 4, names.join(','));
  }

  console.log('\n== 工具与策略 ==');
  {
    const init = await request('POST', '/mcp', {
      headers: { authorization: 'Bearer ' + apiKey },
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    });
    check('initialize 返回 session id', Boolean(init.headers['mcp-session-id']));
    check('initialize 返回 serverInfo', init.text.includes('dsh-delegate'));

    const outside = await request('POST', '/mcp', {
      headers: { authorization: 'Bearer ' + apiKey },
      body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dsh_task', arguments: { task: 'x', cwd: 'C:/Windows' } } },
    });
    check('白名单外的 cwd 被拒绝', outside.text.includes('策略拒绝'));

    const unknown = await request('POST', '/mcp', {
      headers: { authorization: 'Bearer ' + apiKey },
      body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dsh_nope', arguments: {} } },
    });
    check('未开放的工具被拒绝', unknown.text.includes('未在 HTTP 端点开放'));

    const decision = enforcePolicy(
      { method: 'tools/call', params: { name: 'dsh_task', arguments: { task: 'x', permission_mode: 'danger-full-access', approval_policy: 'ask', soft_wait_ms: 999999 } } },
      { allowedRoots: ['D:/chinese game'], softWaitMs: 20000, maxParallel: 8 },
    );
    check('permission_mode 强制 workspace-write', decision.message.params.arguments.permission_mode === 'workspace-write');
    check('approval_policy 强制 never', decision.message.params.arguments.approval_policy === 'never');
    check('soft_wait_ms 被封顶', decision.message.params.arguments.soft_wait_ms === 20000);
    check('默认 cwd 落在白名单', decision.message.params.arguments.cwd.replace(/\\/g, '/') === 'D:/chinese game');
  }

  console.log('\n== OAuth（DCR + PKCE）==');
  {
    const reg = await request('POST', '/oauth/register', {
      body: { client_name: 'Gemini', redirect_uris: ['https://gemini.google.com/oauth/callback'] },
    });
    const client = JSON.parse(reg.text);
    check('注册成功', reg.status === 201 && Boolean(client.client_id));

    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const form = {
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: 'https://gemini.google.com/oauth/callback',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
    };
    const page = await request('GET', '/oauth/authorize?' + new URLSearchParams(form).toString());
    check('授权页渲染', page.status === 200 && page.text.includes('授权口令'));

    const wrong = await request('POST', '/oauth/authorize', { form: { ...form, passcode: '000000' } });
    check('错口令 → 401', wrong.status === 401);

    const granted = await request('POST', '/oauth/authorize', { form: { ...form, passcode } });
    check('对口令 → 302', granted.status === 302 && Boolean(granted.headers.location));
    const code = new URL(granted.headers.location).searchParams.get('code');

    const badPkce = await request('POST', '/oauth/token', {
      form: {
        grant_type: 'authorization_code',
        code,
        client_id: client.client_id,
        redirect_uri: form.redirect_uri,
        code_verifier: 'wrong-verifier',
      },
    });
    check('PKCE 校验失败', badPkce.status === 400);

    // 用新 code 正常换 token
    const granted2 = await request('POST', '/oauth/authorize', { form: { ...form, passcode } });
    const code2 = new URL(granted2.headers.location).searchParams.get('code');
    const tok = await request('POST', '/oauth/token', {
      form: {
        grant_type: 'authorization_code',
        code: code2,
        client_id: client.client_id,
        redirect_uri: form.redirect_uri,
        code_verifier: verifier,
      },
    });
    const tokens = JSON.parse(tok.text);
    check('换成 access token', tok.status === 200 && Boolean(tokens.access_token));

    const withOauth = await request('POST', '/mcp', {
      headers: { authorization: 'Bearer ' + tokens.access_token },
      body: { jsonrpc: '2.0', id: 9, method: 'tools/list' },
    });
    check('OAuth token 可调 /mcp', withOauth.status === 200);

    const meta = await request('GET', '/.well-known/oauth-authorization-server');
    check('AS metadata 有 registration_endpoint', meta.text.includes('/oauth/register'));
    const resource = await request('GET', '/.well-known/oauth-protected-resource');
    check('resource metadata 指向 /mcp', resource.text.includes('https://dsh.example.com/mcp'));

    const reused = await request('POST', '/mcp', {
      headers: { authorization: 'Bearer ' + tokens.access_token },
      body: { jsonrpc: '2.0', id: 10, method: 'ping' },
    });
    check('ping 正常', reused.status === 200);
  }

  started.server.close();
  fs.rmSync(sandbox, { recursive: true, force: true });

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  if (failures.length) {
    console.log('\n失败项:');
    for (const item of failures) console.log('  - ' + item);
  }
  process.exit(fail ? 1 : 0);
})().catch((cause) => {
  console.error('FAIL', cause);
  process.exit(1);
});
