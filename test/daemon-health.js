#!/usr/bin/env node
'use strict';

/**
 * 看门狗的健康检查：活着 ≠ 能用。
 * 起三个本地小服务分别模拟「正常」「不应答」「没在听」，验证判定。
 */

const http = require('node:http');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const daemon = require(path.join(ROOT, 'lib', 'daemon'));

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

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

(async () => {
  console.log('\n== 正常服务 ==');
  {
    const { server, port } = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    check('返回 200 判为健康', await daemon.healthCheck(port, 2000));
    server.close();
  }

  console.log('\n== 卡死的服务（接受连接但永不应答）==');
  {
    const sockets = [];
    const server = http.createServer(() => {
      /* 故意不响应 */
    });
    server.on('connection', (socket) => sockets.push(socket));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const started = Date.now();
    const healthy = await daemon.healthCheck(port, 1200);
    check('不响应判为不健康', healthy === false);
    check('按超时返回（<3 秒）', Date.now() - started < 3000, String(Date.now() - started) + 'ms');
    for (const socket of sockets) socket.destroy();
    server.close();
  }

  console.log('\n== 没在监听 ==');
  {
    check('连不上判为不健康', (await daemon.healthCheck(9, 800)) === false);
  }

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  if (failures.length) {
    console.log('\n失败项:');
    for (const item of failures) console.log('  - ' + item);
  }
  process.exit(fail ? 1 : 0);
})();
