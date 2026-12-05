#!/usr/bin/env node
'use strict';

/**
 * Antigravity 目标：写入 ~/.gemini/config/mcp_config.json 的 mcpServers.dsh。
 * 在隔离的 HOME 里跑，不碰真实配置。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sandbox = path.join(os.tmpdir(), `dsh-agy-${Date.now()}`);
const profileHome = path.join(sandbox, 'home');
fs.mkdirSync(profileHome, { recursive: true });

const realHome = os.homedir();
process.env.USERPROFILE = profileHome;
process.env.HOME = profileHome;

const ROOT = path.join(__dirname, '..');
const targets = require(path.join(ROOT, 'lib', 'targets'));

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

const file = path.join(profileHome, '.gemini', 'config', 'mcp_config.json');
const ctx = { nodePath: 'C:/node/node.exe', mcpPath: 'C:/bridge/lib/mcp.js', dshHome: path.join(profileHome, '.dsh') };

console.log('\n== 写入 ==');
{
  const results = targets.applyAll(['antigravity'], ctx, {});
  check('返回 written', results[0].status === 'written', results[0].status);
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('mcpServers.dsh 存在', Boolean(json.mcpServers && json.mcpServers.dsh));
  check('command 是 node', json.mcpServers.dsh.command === ctx.nodePath);
  check('args 指向 mcp.js', json.mcpServers.dsh.args[0] === ctx.mcpPath);
  check('DSH_HOME 已写入', json.mcpServers.dsh.env.DSH_HOME === ctx.dshHome);
  check('timeoutSeconds 为 -1（不设宿主超时）', json.mcpServers.dsh.timeoutSeconds === -1);
}

console.log('\n== 幂等与保留其它服务器 ==');
{
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  json.mcpServers['another-server'] = { command: 'node', args: ['x.js'] };
  fs.writeFileSync(file, JSON.stringify(json, null, 2));
  const again = targets.applyAll(['antigravity'], ctx, {});
  check('重复写入是 unchanged', again[0].status === 'unchanged', again[0].status);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('其它服务器保留', Boolean(after.mcpServers['another-server']));
}

console.log('\n== 损坏文件不覆盖 ==');
{
  fs.writeFileSync(file, '{ broken json');
  const results = targets.applyAll(['antigravity'], ctx, {});
  check('状态是 skipped', results[0].status === 'skipped', results[0].status);
  check('文件内容未变', fs.readFileSync(file, 'utf8') === '{ broken json');
}

console.log('\n== 移除 ==');
{
  fs.writeFileSync(
    file,
    JSON.stringify({ mcpServers: { dsh: { command: 'node', args: ['m.js'] }, keep: { command: 'node' } } }, null, 2),
  );
  const removed = targets.removeAll(['antigravity'], {});
  check('状态是 removed', removed[0].status === 'removed', removed[0].status);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('dsh 已删除', !after.mcpServers.dsh);
  check('其它条目保留', Boolean(after.mcpServers.keep));
}

console.log('\n== 全局规则（AGENTS.md）==');
{
  const agents = require(path.join(ROOT, 'lib', 'agents'));
  const results = agents.installInstructions(ctx.dshHome, {});
  const rulesFile = path.join(profileHome, '.gemini', 'config', 'AGENTS.md');
  check('规则文件已写入', fs.existsSync(rulesFile), results.map((r) => r.file + ':' + r.status).join(', '));
  const text = fs.readFileSync(rulesFile, 'utf8');
  check('包含 dsh-delegate 标记块', text.includes('<!-- dsh-delegate:start -->') && text.includes('<!-- dsh-delegate:end -->'));
  check('正文提到 dsh_task', text.includes('dsh_task'));
  agents.installInstructions(ctx.dshHome, {});
  const again = fs.readFileSync(rulesFile, 'utf8');
  check('重复安装只有一个块', (again.match(/dsh-delegate:start/g) || []).length === 1);
  agents.removeInstructions(ctx.dshHome);
  const removed = fs.readFileSync(rulesFile, 'utf8');
  check('移除后标记消失', !removed.includes('dsh-delegate:start'));
}

process.env.USERPROFILE = realHome;
process.env.HOME = realHome;
fs.rmSync(sandbox, { recursive: true, force: true });

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
