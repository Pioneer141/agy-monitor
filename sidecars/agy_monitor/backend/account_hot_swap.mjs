/**
 * Instant Hot-Swap Engine (无感秒切 · 高危可选功能)
 *
 * Ports the live hot-swap mechanism from `antigravity-region-switcher`:
 * 1. Discovers running Antigravity Language Server hubs (`daemon/hub_*.json` + `ANTIGRAVITY_LS_ADDRESS` fallback).
 * 2. Sends loopback `HasAuthToken` RPC to immediately wake external credential reload (`resetCaches`),
 *    eliminating the 5-minute passive refresh wait and eliminating Antigravity restart.
 * 3. Polls `GetUserStatus` until the target email & model catalog are active on the live Language Server.
 * 4. Best-effort syncs open Antigravity Electron page Redux stores via localhost CDP (`userStatus/setUserStatus`)
 *    so the bottom-left avatar, email, tier, and model list update instantaneously.
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { readDevToolsActivePort } from './hud_injector.mjs';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function getAntigravityDaemonDir(paths = null, env = process.env) {
  if (typeof env?.ANTIGRAVITY_DAEMON_DIR === 'string' && env.ANTIGRAVITY_DAEMON_DIR.trim()) {
    return env.ANTIGRAVITY_DAEMON_DIR.trim();
  }
  const baseAppData =
    (typeof paths?.appDataDir === 'string' && paths.appDataDir.trim()) ||
    path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(baseAppData, 'daemon');
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function postJsonLoopback(port, isHttps, rpcPath, headers, bodyStr, timeoutMs) {
  return new Promise((resolve, reject) => {
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        hostname: '127.0.0.1',
        port,
        path: rpcPath,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': Buffer.byteLength(bodyStr, 'utf8'),
        },
        ...(isHttps ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(text || '{}'));
            } catch {
              resolve({ rawText: text });
            }
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 160)}`));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`RPC timeout (${timeoutMs}ms)`));
    });
    req.on('error', reject);
    req.end(bodyStr);
  });
}

export async function callHubRpc(hub, methodName, body = {}, timeoutMs = 3000) {
  const rpcPath = `/exa.language_server_pb.LanguageServerService/${methodName}`;
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'X-Codeium-Csrf-Token': hub?.csrfToken || '',
  };
  const bodyStr = JSON.stringify(body || {});

  let lastErr = null;
  if (Number(hub?.httpPort) > 0) {
    try {
      return await postJsonLoopback(Number(hub.httpPort), false, rpcPath, headers, bodyStr, timeoutMs);
    } catch (err) {
      lastErr = err;
    }
  }
  if (Number(hub?.httpsPort) > 0) {
    try {
      return await postJsonLoopback(Number(hub.httpsPort), true, rpcPath, headers, bodyStr, timeoutMs);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Language Server 未监听有效的 HTTP/HTTPS 端口');
}

function parseEnvLsHub(env = process.env) {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr) return null;
  try {
    const hasProto = /^https?:\/\//i.test(addr);
    const u = new URL(hasProto ? addr : `http://${addr}`);
    const port = Number(u.port || 0);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const isHttps = u.protocol === 'https:';
    return {
      file: 'env:ANTIGRAVITY_LS_ADDRESS',
      fullPath: '',
      mtimeMs: Date.now(),
      pid: process.pid,
      httpPort: isHttps ? 0 : port,
      httpsPort: isHttps ? port : 0,
      csrfToken: csrf,
      lsVersion: '',
      fromEnv: true,
    };
  } catch {
    return null;
  }
}

export function readCandidateHubFiles({ paths = null, daemonDir = '', env = process.env } = {}) {
  const dir = daemonDir || getAntigravityDaemonDir(paths, env);
  const entries = [];
  const seenPorts = new Set();

  if (dir && fs.existsSync(dir)) {
    try {
      const files = fs
        .readdirSync(dir)
        .filter((name) => /^hub_\d+\.json$/i.test(name));
      for (const name of files) {
        const fullPath = path.join(dir, name);
        try {
          const st = fs.statSync(fullPath);
          const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
          const httpPort = Number(data?.httpPort || 0);
          const httpsPort = Number(data?.httpsPort || 0);
          const pid = Number(data?.pid || 0);
          const portKey = `${httpPort}:${httpsPort}`;
          if (seenPorts.has(portKey)) continue;
          seenPorts.add(portKey);
          entries.push({
            file: name,
            fullPath,
            mtimeMs: st.mtimeMs,
            pid,
            httpPort,
            httpsPort,
            csrfToken: String(data?.csrfToken || ''),
            lsVersion: String(data?.lsVersion || ''),
          });
        } catch {
          // ignore malformed hub file
        }
      }
    } catch {
      // ignore unreadable daemon dir
    }
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const envHub = parseEnvLsHub(env);
  if (envHub) {
    const portKey = `${envHub.httpPort}:${envHub.httpsPort}`;
    if (!seenPorts.has(portKey)) {
      entries.push(envHub);
    }
  }

  return entries;
}

export async function listLiveHubs({
  paths = null,
  daemonDir = '',
  env = process.env,
  readCandidatesFn = readCandidateHubFiles,
  isPidAliveFn = isPidAlive,
  callRpcFn = callHubRpc,
} = {}) {
  const cands = readCandidatesFn({ paths, daemonDir, env }).filter(
    (h) => h && (h.fromEnv || isPidAliveFn(h.pid)),
  );
  const live = [];
  for (const h of cands) {
    try {
      const auth = await callRpcFn(h, 'HasAuthToken', {}, 1500);
      live.push({
        ...h,
        hasToken: Boolean(auth?.hasToken),
      });
    } catch {
      // ignore unresponsive or exiting hub
    }
  }
  return live;
}

export async function triggerHasAuthTokenOnLiveHubs({
  paths = null,
  daemonDir = '',
  env = process.env,
  readCandidatesFn = readCandidateHubFiles,
  isPidAliveFn = isPidAlive,
  callRpcFn = callHubRpc,
} = {}) {
  const cands = readCandidatesFn({ paths, daemonDir, env }).filter(
    (h) => h && (h.fromEnv || isPidAliveFn(h.pid)),
  );
  const results = [];
  for (const h of cands) {
    try {
      const res = await callRpcFn(h, 'HasAuthToken', {}, 2500);
      results.push({ hub: h, ok: true, hasToken: Boolean(res?.hasToken) });
    } catch (err) {
      results.push({ hub: h, ok: false, error: err?.message || String(err) });
    }
  }
  return results;
}

export async function waitForHotSwappedUserStatus({
  targetEmail = '',
  previousEmail = '',
  paths = null,
  daemonDir = '',
  env = process.env,
  timeoutMs = 20_000,
  pollMs = 650,
  readCandidatesFn = readCandidateHubFiles,
  isPidAliveFn = isPidAlive,
  callRpcFn = callHubRpc,
  sleepFn = defaultSleep,
} = {}) {
  const targetLower = String(targetEmail || '').trim().toLowerCase();
  const prevLower = String(previousEmail || '').trim().toLowerCase();
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 20_000);
  let lastTriggerMs = 0;
  let lastSeenEmail = '';
  let sawAnyHub = false;

  while (Date.now() < deadline) {
    if (Date.now() - lastTriggerMs >= 4000) {
      lastTriggerMs = Date.now();
      const trig = await triggerHasAuthTokenOnLiveHubs({
        paths,
        daemonDir,
        env,
        readCandidatesFn,
        isPidAliveFn,
        callRpcFn,
      });
      if (trig.some((r) => r.ok)) sawAnyHub = true;
      if (trig.length === 0) {
        return {
          synced: false,
          noLiveHub: true,
          email: '',
          name: '',
          tier: '',
          models: [],
          userStatus: null,
        };
      }
    }

    const hubs = await listLiveHubs({
      paths,
      daemonDir,
      env,
      readCandidatesFn,
      isPidAliveFn,
      callRpcFn,
    });
    if (hubs.length > 0) sawAnyHub = true;

    for (const hub of hubs) {
      try {
        const res = await callRpcFn(hub, 'GetUserStatus', {}, 3000);
        const us = res?.userStatus || null;
        const email = String(us?.email || '').trim();
        const emailLower = email.toLowerCase();
        const models = (us?.cascadeModelConfigData?.clientModelConfigs || [])
          .map((m) => m?.label)
          .filter(Boolean);
        if (email) lastSeenEmail = email;

        const emailMatched = targetLower
          ? emailLower === targetLower
          : Boolean(emailLower && (!prevLower || emailLower !== prevLower));
        if (emailMatched && (models.length > 0 || !targetLower)) {
          return {
            synced: true,
            noLiveHub: false,
            hub,
            userStatus: us,
            email,
            name: String(us?.name || '').trim(),
            tier: String(us?.userTier?.id || '').trim(),
            models,
          };
        }
      } catch {
        // resetCaches may be mid-flight
      }
    }

    await sleepFn(pollMs);
  }

  if (!sawAnyHub) {
    return {
      synced: false,
      noLiveHub: true,
      email: '',
      name: '',
      tier: '',
      models: [],
      userStatus: null,
    };
  }

  throw new Error(
    `热切后等待 Language Server 同步 ${targetEmail || '目标账号'} 超时（当前返回: ${lastSeenEmail || '无'}）`,
  );
}

/**
 * Best-effort CDP Redux sync: dispatches `userStatus/setUserStatus` on all open Antigravity
 * renderer pages so bottom-left avatar, email, tier, and model dropdown refresh instantaneously.
 */
export async function syncFrontendUserStatusViaCdp({
  cdpPort = 9229,
  paths = null,
  targetEmail = '',
  fetchFn = globalThis.fetch,
  WebSocketCtor = globalThis.WebSocket,
  sleepFn = defaultSleep,
} = {}) {
  if (typeof fetchFn !== 'function' || typeof WebSocketCtor !== 'function') {
    return { synced: false, reason: 'cdp_runtime_unavailable', pagesUpdated: 0, storesUpdated: 0 };
  }

  let resolvedPort = Number(cdpPort) || 9229;
  if (paths && !paths.disableLiveCdp) {
    const activePort = await readDevToolsActivePort(paths).catch(() => 0);
    if (activePort >= 1024 && activePort <= 65535) {
      resolvedPort = activePort;
    }
  }

  const runOnePass = async () => {
    const res = await fetchFn(`http://127.0.0.1:${resolvedPort}/json`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      throw new Error(`CDP 端口 ${resolvedPort} 返回 HTTP ${res.status}`);
    }
    const targets = await res.json();
    const pageTargets = (Array.isArray(targets) ? targets : []).filter(
      (t) =>
        t?.webSocketDebuggerUrl &&
        t.type === 'page' &&
        t.url &&
        !t.url.startsWith('data:') &&
        !t.url.startsWith('plugin://'),
    );

    const inPageFn = async () => {
      const stores = [];
      let svc = null;
      for (const el of document.querySelectorAll('*')) {
        const k = Object.keys(el).find(
          (x) => x.startsWith('__reactFiber$') || x.startsWith('__reactContainer$'),
        );
        if (!k) continue;
        let f = el[k];
        const seen = new Set();
        while (f && !seen.has(f)) {
          seen.add(f);
          const mp = f.memoizedProps;
          if (mp?.store?.getState && mp?.store?.dispatch && !stores.includes(mp.store)) {
            stores.push(mp.store);
          }
          if (
            mp?.value?.store?.getState &&
            mp?.value?.store?.dispatch &&
            !stores.includes(mp.value.store)
          ) {
            stores.push(mp.value.store);
          }
          if (!svc && mp?.agentService?.getUserStatus) svc = mp.agentService;
          if (!svc && mp?.value?.agentService?.getUserStatus) svc = mp.value.agentService;
          f = f.return;
        }
      }
      if (
        window.__AGY_REDUX_STORE__?.dispatch &&
        !stores.includes(window.__AGY_REDUX_STORE__)
      ) {
        stores.push(window.__AGY_REDUX_STORE__);
      }
      if (!svc) return { ok: false, skipped: true };

      const beforeEmail = stores[0]?.getState?.()?.userStatus?.email || '';
      const statusRes = await svc.getUserStatus({});
      const us = statusRes?.userStatus;
      if (us) {
        for (const st of stores) {
          st.dispatch({ type: 'userStatus/setUserStatus', payload: us });
        }
      }
      const after = stores[0]?.getState?.()?.userStatus || us || {};
      return {
        ok: true,
        updatedStores: stores.length,
        beforeEmail,
        afterEmail: after?.email || '',
        afterName: after?.name || '',
        afterTier: after?.userTier?.id || '',
        models: (after?.cascadeModelConfigData?.clientModelConfigs || []).map((m) => m.label),
      };
    };

    const results = [];
    for (const target of pageTargets) {
      const ws = new WebSocketCtor(target.webSocketDebuggerUrl);
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('WS timeout')), 2500);
          ws.onopen = () => {
            clearTimeout(timer);
            resolve();
          };
          ws.onerror = (err) => {
            clearTimeout(timer);
            reject(err);
          };
        });
        ws.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: {
              awaitPromise: true,
              returnByValue: true,
              expression: `(${inPageFn.toString()})()`,
            },
          }),
        );
        const msg = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Eval timeout')), 4500);
          ws.onmessage = (ev) => {
            try {
              const parsed = JSON.parse(String(ev.data || '{}'));
              if (parsed.id === 1) {
                clearTimeout(timer);
                resolve(parsed);
              }
            } catch {
              // ignore non-matching ws frame
            }
          };
        });
        const val = msg?.result?.result?.value;
        if (val?.ok) results.push(val);
      } catch {
        // ignore transient page eval failure
      } finally {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    }
    return results;
  };

  try {
    let results = await runOnePass();
    const targetLower = String(targetEmail || '').trim().toLowerCase();
    const firstEmail = String(results[0]?.afterEmail || '').toLowerCase();
    if (results.length > 0 && targetLower && firstEmail !== targetLower) {
      await sleepFn(1200);
      results = await runOnePass();
    }
    if (results.length === 0) {
      return { synced: false, reason: 'no_cdp_pages', cdpPort: resolvedPort, pagesUpdated: 0, storesUpdated: 0 };
    }
    const p = results[0];
    return {
      synced: true,
      cdpPort: resolvedPort,
      pagesUpdated: results.length,
      storesUpdated: results.reduce((sum, r) => sum + Number(r.updatedStores || 0), 0),
      afterEmail: p.afterEmail || '',
      afterName: p.afterName || '',
      afterTier: p.afterTier || '',
      models: Array.isArray(p.models) ? p.models : [],
    };
  } catch (err) {
    return {
      synced: false,
      reason: err?.message || 'cdp_unavailable',
      cdpPort: resolvedPort,
      pagesUpdated: 0,
      storesUpdated: 0,
    };
  }
}

/**
 * Orchestrate Language Server wake + UserStatus verification + best-effort CDP UI sync
 * immediately after live credentials have been written in-place.
 */
export async function completeLiveHotSwapSync({
  targetEmail = '',
  previousEmail = '',
  cdpPort = 9229,
  paths = null,
  env = process.env,
  timeoutMs = 20_000,
  waitForStatusFn = waitForHotSwappedUserStatus,
  syncUiFn = syncFrontendUserStatusViaCdp,
} = {}) {
  const lsRes = await waitForStatusFn({
    targetEmail,
    previousEmail,
    paths,
    env,
    timeoutMs,
  });

  if (lsRes?.noLiveHub) {
    return {
      ok: true,
      noLiveHub: true,
      email: targetEmail || '',
      name: '',
      tier: '',
      models: [],
      modelCount: 0,
      uiSynced: false,
      uiSyncReason: 'no_live_hub',
    };
  }

  const effectiveEmail = lsRes?.email || targetEmail || '';
  const uiRes = await syncUiFn({
    cdpPort,
    paths,
    targetEmail: effectiveEmail,
  }).catch((err) => ({
    synced: false,
    reason: err?.message || 'cdp_unavailable',
    pagesUpdated: 0,
    storesUpdated: 0,
  }));

  const models = Array.isArray(lsRes?.models) && lsRes.models.length > 0
    ? lsRes.models
    : Array.isArray(uiRes?.models)
      ? uiRes.models
      : [];

  return {
    ok: true,
    noLiveHub: false,
    email: effectiveEmail,
    name: lsRes?.name || uiRes?.afterName || '',
    tier: lsRes?.tier || uiRes?.afterTier || '',
    models,
    modelCount: models.length,
    uiSynced: Boolean(uiRes?.synced),
    uiPagesUpdated: Number(uiRes?.pagesUpdated || 0),
    uiStoresUpdated: Number(uiRes?.storesUpdated || 0),
    uiSyncReason: uiRes?.synced ? '' : String(uiRes?.reason || 'cdp_unavailable'),
    userStatus: lsRes?.userStatus || null,
  };
}
