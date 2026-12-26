'use strict';

/**
 * 云端 HTTP MCP 服务的运行时管理：由守护进程按设置启动/停止/重启。
 * 网页上改白名单、域名、口令后调用 ensure() 即可生效。
 */

const { readSettings } = require('./config');

let current = null; // { server, port, url, key }
let lastError = null;

function keyOf(settings) {
  return JSON.stringify([
    settings.httpPort,
    settings.httpPublicHost,
    settings.httpAllowedRoots,
    settings.httpPasscode,
    settings.httpApiKey,
    settings.httpRatePerMin,
    settings.httpSoftWaitMs,
  ]);
}

async function stop() {
  if (!current) return;
  try {
    await new Promise((resolve) => current.server.close(resolve));
  } catch {
    /* ignore */
  }
  current = null;
}

/** 按当前设置同步运行状态；返回 { running, url, port, error }。 */
async function ensure(settings = readSettings()) {
  if (!settings.httpEnabled) {
    await stop();
    lastError = null;
    return status();
  }
  if (!Array.isArray(settings.httpAllowedRoots) || !settings.httpAllowedRoots.length) {
    await stop();
    lastError = 'httpAllowedRoots 为空';
    return status();
  }
  if (!settings.httpPublicHost) {
    await stop();
    lastError = 'httpPublicHost 为空';
    return status();
  }

  const key = keyOf(settings);
  if (current && current.key === key) return status();

  await stop();
  try {
    const { start } = require('./mcp-http');
    const started = await start({});
    current = {
      server: started.server,
      port: started.port,
      url: started.url,
      localUrl: started.localUrl,
      key,
      startedAt: Date.now(),
    };
    lastError = null;
  } catch (cause) {
    lastError = cause && cause.message ? cause.message : String(cause);
  }
  return status();
}

function status() {
  return {
    running: Boolean(current),
    port: current ? current.port : null,
    url: current ? current.url : null,
    localUrl: current ? current.localUrl : null,
    startedAt: current ? current.startedAt : null,
    error: lastError,
  };
}

module.exports = { ensure, stop, status };
