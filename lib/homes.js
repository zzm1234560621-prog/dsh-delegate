'use strict';

/**
 * 看板可以切换的账户列表（每个账户有自己的 DSH_HOME）。
 * 存在「运行本看板那个账户」的 DSH_HOME/delegate-homes.json，形如：
 *   { "homes": [{ "id": "agy2", "label": "agy2", "home": "C:\\Users\\agy2\\.dsh" }] }
 * 默认账户（本进程自己的 DSH_HOME）永远在列表里。
 */

const fs = require('node:fs');
const path = require('node:path');
const { baseDshHome } = require('./dsh');

function file() {
  return path.join(baseDshHome(), 'delegate-homes.json');
}

function defaultLabel() {
  // ...\Users\zzm12\.dsh → zzm12
  const parent = path.basename(path.dirname(baseDshHome()));
  return parent && parent !== 'Users' ? `当前账户（${parent}）` : '当前账户';
}

function readExtra() {
  try {
    const parsed = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return Array.isArray(parsed.homes) ? parsed.homes : [];
  } catch {
    return [];
  }
}

function writeExtra(homes) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify({ homes }, null, 2) + '\n');
}

function list() {
  return [
    { id: 'default', label: defaultLabel(), home: baseDshHome(), default: true },
    ...readExtra().map((h) => ({ id: h.id, label: h.label || h.id, home: h.home })),
  ];
}

function resolve(id) {
  if (!id || id === 'default') return baseDshHome();
  const found = readExtra().find((h) => h.id === id);
  return found ? found.home : null;
}

function add(input) {
  const home = path.resolve(String(input.home || ''));
  if (!home || !fs.existsSync(home) || !fs.statSync(home).isDirectory()) {
    throw new Error('目录不存在或不是目录：' + home);
  }
  if (home.toLowerCase() === baseDshHome().toLowerCase()) {
    throw new Error('这就是当前账户');
  }
  const extra = readExtra();
  if (extra.some((h) => h.home.toLowerCase() === home.toLowerCase())) {
    throw new Error('这个目录已经在列表里了');
  }
  const id = String(input.id || '').trim() || ('home-' + Math.random().toString(36).slice(2, 8));
  const label = String(input.label || '').trim() || path.basename(path.dirname(home)) || id;
  extra.push({ id, label, home });
  writeExtra(extra);
  return list();
}

function remove(id) {
  if (!id || id === 'default') throw new Error('默认账户不能移除');
  const extra = readExtra();
  const next = extra.filter((h) => h.id !== id);
  if (next.length === extra.length) throw new Error('没有这个账户：' + id);
  writeExtra(next);
  return list();
}

module.exports = { list, resolve, add, remove, file };
