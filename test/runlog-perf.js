#!/usr/bin/env node
'use strict';

/**
 * listRuns 必须只读最新的那几条：看板每 1.5 秒轮询一次，一旦退化成读全部记录，
 * 同步 IO 会把守护进程的事件循环占满，表现为「服务未连接」。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sandbox = path.join(os.tmpdir(), `dsh-runlog-${Date.now()}`);
const runsDir = path.join(sandbox, 'delegate-runs');
fs.mkdirSync(runsDir, { recursive: true });

// 造 200 条记录，时间递增
const base = Date.now() - 4000 * 1000;
const ids = [];
for (let i = 0; i < 200; i += 1) {
  const id = `run-${(base + i * 1000).toString(36)}-${i.toString(36)}`;
  ids.push(id);
  fs.writeFileSync(
    path.join(runsDir, `${id}.json`),
    JSON.stringify({
      id,
      kind: 'task',
      title: 'run ' + i,
      cwd: process.cwd(),
      pid: 1,
      startedAt: base + i * 1000,
      state: 'done',
      toolCalls: 0,
      endedAt: base + i * 1000 + 500,
      durationMs: 500,
    }),
  );
}

process.env.DSH_HOME = sandbox;

// 统计读取次数与耗时
const realRead = fs.readFileSync;
let reads = 0;
fs.readFileSync = function (...args) {
  reads += 1;
  return realRead.apply(this, args);
};

const runlog = require(path.join(__dirname, '..', 'lib', 'runlog'));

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

console.log('\n== 只读最新 N 条 ==');
{
  reads = 0;
  const started = Date.now();
  const runs = runlog.listRuns(10);
  const elapsed = Date.now() - started;
  check('返回 10 条', runs.length === 10, String(runs.length));
  check('读取次数远小于 200（只读最新的）', reads <= 12, `${reads} 次读取`);
  check('耗时可接受（<500ms）', elapsed < 500, `${elapsed}ms`);
  check('按时间倒序', runs[0].startedAt > runs[9].startedAt, `${runs[0].startedAt} vs ${runs[9].startedAt}`);
  check('第一条是最新的', runs[0].id === ids[ids.length - 1], runs[0].id);
}

console.log('\n== 1 秒内重复调用走缓存 ==');
{
  reads = 0;
  runlog.listRuns(10);
  check('第二次不重复读文件', reads === 0, `${reads} 次读取`);
}

process.env.DSH_HOME = undefined;
fs.rmSync(sandbox, { recursive: true, force: true });

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (failures.length) {
  console.log('\n失败项:');
  for (const item of failures) console.log('  - ' + item);
}
process.exit(fail ? 1 : 0);
