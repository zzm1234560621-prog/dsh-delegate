'use strict';

/**
 * Cloudflare Tunnel supervision, owned by the daemon.
 *
 * The tunnel used to be started by a separate scheduled task; Windows skipped that
 * task on battery (DisallowStartIfOnBatteries / StopIfGoingOnBatteries), so after a
 * battery switch the public endpoint stayed down while the dashboard looked healthy.
 * Now the daemon starts cloudflared itself and respawns it when it exits, so the
 * existing daemon autostart covers the tunnel too.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync, execFile } = require('node:child_process');
const { readSettings } = require('./config');
const { baseDshHome } = require('./dsh');

let child = null;
let restartTimer = null;
let lastError = null;
let currentConfig = null;
let managed = false;

function logLine(line) {
  try {
    fs.appendFileSync(path.join(baseDshHome(), 'delegate-daemon.log'), `${new Date().toISOString()} tunnel ${line}\n`);
  } catch {
    /* ignore */
  }
}

function findConfig(settings) {
  const explicit = settings.cloudflaredConfig && String(settings.cloudflaredConfig).trim();
  const candidates = explicit
    ? [explicit]
    : [
        path.join(os.homedir(), '.cloudflared', 'dsh-mcp.yml'),
        path.join(os.homedir(), '.cloudflared', 'config.yml'),
      ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) return file;
    } catch {
      /* next */
    }
  }
  return null;
}

function findExe(settings) {
  const explicit = settings.cloudflaredPath && String(settings.cloudflaredPath).trim();
  const candidates = [
    ...(explicit ? [explicit] : []),
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) return file;
    } catch {
      /* next */
    }
  }
  return null;
}

function tunnelName(configFile) {
  // dsh-mcp.yml → dsh-mcp (the tunnel name; also what the process command line shows)
  const base = path.basename(configFile).replace(/\.(ya?ml)$/i, '');
  return base;
}

/** 列出正在跑的 cloudflared 里属于这个隧道的（按命令行里的 tunnel 名匹配）。 */
function listManagedPids(name) {
  const script =
    `$p = Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue | ` +
    `Where-Object { $_.CommandLine -and $_.CommandLine -match [regex]::Escape('${name.replace(/'/g, "''")}') }; ` +
    `$p | ForEach-Object { $_.ProcessId }`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 12000,
      windowsHide: true,
    });
    return out
      .split(/\r?\n/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
  } catch {
    return [];
  }
}

function killPids(pids) {
  for (const pid of pids) {
    if (child && child.pid === pid) continue;
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* already gone */
    }
  }
}

function scheduleRestart() {
  if (restartTimer) return;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    ensure().catch(() => {});
  }, 5000);
  restartTimer.unref?.();
}

function spawnTunnel(settings) {
  const configFile = findConfig(settings);
  const exe = findExe(settings);
  if (!configFile || !exe) {
    lastError = !exe ? 'cloudflared.exe 未找到' : '隧道配置文件未找到';
    return false;
  }
  currentConfig = configFile;
  const name = tunnelName(configFile);
  const logFile = path.join(path.dirname(configFile), `${name}.log`);

  child = spawn(exe, ['--config', configFile, '--logfile', logFile, 'tunnel', 'run', name], {
    windowsHide: true,
    stdio: 'ignore',
  });
  lastError = null;
  child.on('error', (cause) => {
    lastError = cause.message;
    logLine(`spawn error: ${cause.message}`);
    child = null;
    scheduleRestart();
  });
  child.on('exit', (code, signal) => {
    logLine(`exit code=${code} signal=${signal}`);
    child = null;
    if (managed) scheduleRestart();
  });
  logLine(`started ${name} pid=${child.pid}`);
  return true;
}

/**
 * 按设置对齐云端隧道：
 * - httpEnabled 且有公开域名/配置 → 保证 cloudflared 在跑（接管别的实例）
 * - 否则停掉自己管的那个
 */
async function ensure(settings = readSettings()) {
  const want = Boolean(settings.httpEnabled && settings.httpPublicHost);
  if (!want) {
    managed = false;
    stop();
    return status();
  }
  managed = true;
  if (child && child.exitCode === null) return status();

  const configFile = findConfig(settings);
  if (!configFile) {
    lastError = '隧道配置文件未找到（~/.cloudflared/dsh-mcp.yml）';
    return status();
  }
  const name = tunnelName(configFile);
  // 接管：停掉旧的任务/手动启动的实例，由守护进程自己起一份并监督
  const others = listManagedPids(name).filter((pid) => !child || pid !== child.pid);
  if (others.length) {
    killPids(others);
    await new Promise((r) => setTimeout(r, 800));
  }
  if (!spawnTunnel(settings)) return status();
  return status();
}

function stop() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (child && child.exitCode === null) {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* ignore */
    }
    child = null;
  }
}

function status() {
  return {
    managed,
    running: Boolean(child && child.exitCode === null),
    pid: child ? child.pid : null,
    config: currentConfig || null,
    error: lastError,
  };
}

module.exports = { ensure, stop, status };
