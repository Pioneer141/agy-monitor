/**
 * Background telemetry collector hosted inside the always-on `boost_mcp.mjs` Stdio process.
 *
 * Allows AGY Monitor to capture exact per-step model/token metrics (`conversations/*.db` +
 * `transcript.jsonl`) and safety audit logs (`language_server.log` + CLI logs) continuously
 * even when the user never opens the sidecar UI panel:
 * - Yields immediately whenever the main sidecar UI holds an active `sidecar_leader.json` lease
 *   (zero duplicate scans, zero SQLite lock contention).
 * - Coordinates across multiple Antigravity windows via `mcp_scanner_leader.json` so at most
 *   one MCP process performs background scans.
 * - Uses `unref()`'d timers so clean host shutdown (`stdin` close) is never delayed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './paths.mjs';
import { scanOnce } from './scan_worker.mjs';
import { isPidAlive } from './sidecar_lifecycle.mjs';
import { createStorage } from './storage.mjs';
import { queryTelemetrySnapshot } from './telemetry.mjs';

const DEFAULT_SCAN_INTERVAL_MS = 10_000;
const DEFAULT_INITIAL_DELAY_MS = 2_000;
const DEFAULT_SIDECAR_LEASE_TTL_MS = 18_000;
const DEFAULT_MCP_LEASE_TTL_MS = 28_000;

function readJsonSyncSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomicSyncSafe(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isLiveLeaseFileHeld(
  leaseFile,
  { nowMs = Date.now(), ttlMs = DEFAULT_SIDECAR_LEASE_TTL_MS, isPidAliveFn = isPidAlive, ignorePid = 0 } = {}
) {
  const rec = readJsonSyncSafe(leaseFile);
  if (!rec) return false;
  const holderPid = Number(rec.pid) || 0;
  const updatedAtMs = Number(rec.updatedAtMs) || 0;
  if (holderPid <= 0 || (ignorePid > 0 && holderPid === ignorePid)) return false;
  if (updatedAtMs <= 0 || nowMs - updatedAtMs > ttlMs) return false;
  return Boolean(isPidAliveFn(holderPid));
}

export function isSidecarLeaderAlive(
  pluginDataDir,
  { nowMs = Date.now(), leaseTtlMs = DEFAULT_SIDECAR_LEASE_TTL_MS, isPidAliveFn = isPidAlive } = {}
) {
  if (!pluginDataDir) return false;
  const leaseFile = path.join(pluginDataDir, 'sidecar_leader.json');
  return isLiveLeaseFileHeld(leaseFile, { nowMs, ttlMs: leaseTtlMs, isPidAliveFn });
}

export async function refreshLightweightHudFromCache({ paths, storage = null, nowMs = Date.now() } = {}) {
  if (!paths?.hudTelemetryFile || !paths?.telemetryCacheDb) return false;
  const store = storage || createStorage(paths);
  const prefs = await store.getPrefs().catch(() => null);
  const snap = await queryTelemetrySnapshot(paths.telemetryCacheDb, store, paths, {
    scope: 'current',
    range: 'today',
    lightHudOnly: true,
    nowMs,
  }).catch(() => null);
  if (!snap) return false;

  const existing = readJsonSyncSafe(paths.hudTelemetryFile) || {};
  const pie = snap.contextPie || {};
  const rt = snap.runtimeTelemetry || {};
  const cap = Number(pie.windowCap) || Number(prefs?.windowCap) || Number(existing.windowCap) || 512000;
  const used = Math.max(0, Math.round(Number(pie.totalUsed) || 0));
  const percent = cap > 0 ? Math.max(0, Math.round((used / cap) * 100)) : 0;
  const tokPerSec =
    typeof rt.latestTokPerSec === 'number' && Number.isFinite(rt.latestTokPerSec) && rt.latestTokPerSec > 0
      ? Math.round(rt.latestTokPerSec * 10) / 10
      : null;
  const cacheHitPct =
    used > 0 && typeof rt.cacheHitPct === 'number' && Number.isFinite(rt.cacheHitPct)
      ? Math.max(0, Math.min(100, Math.round(rt.cacheHitPct)))
      : null;

  const payload = {
    ...existing,
    activeConvId: typeof snap.activeConvId === 'string' ? snap.activeConvId : existing.activeConvId || '',
    percent,
    totalUsed: used,
    windowCap: cap,
    tokPerSec,
    latestInputTokens: Math.max(0, Math.round(Number(rt.latestInputTokens) || 0)),
    latestUncachedInputTokens: Math.max(0, Math.round(Number(rt.latestUncachedInputTokens) || 0)),
    latestCacheReadTokens: Math.max(0, Math.round(Number(rt.latestCacheReadTokens) || 0)),
    latestOutputTokens: Math.max(0, Math.round(Number(rt.latestOutputTokens) || 0)),
    latestStepAtMs: Math.max(0, Math.round(Number(rt.latestStepAtMs) || 0)),
    cacheHitPct,
    upstreamModelId: typeof rt.upstreamModelId === 'string' ? rt.upstreamModelId.trim() : '',
    upstreamModelStatus: typeof rt.upstreamModelStatus === 'string' ? rt.upstreamModelStatus : 'unreported',
    updatedAtMs: nowMs,
  };

  await atomicWriteJson(paths.hudTelemetryFile, payload);
  return true;
}

export function createMcpBackgroundScanner({
  paths,
  intervalMs = DEFAULT_SCAN_INTERVAL_MS,
  initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
  sidecarLeaseTtlMs = DEFAULT_SIDECAR_LEASE_TTL_MS,
  mcpLeaseTtlMs = DEFAULT_MCP_LEASE_TTL_MS,
  pid = process.pid,
  isPidAliveFn = isPidAlive,
  now = () => Date.now(),
  discoverCliLogs = undefined,
  discoverExtraRoots = undefined,
  scanFn = scanOnce,
  updateHudFn = refreshLightweightHudFromCache,
} = {}) {
  const isDefaultHostPaths = Boolean(paths?.lsLogPath) && !process.env.AGY_MONITOR_BRAIN_DIR;
  const effectiveDiscoverCliLogs =
    typeof discoverCliLogs === 'boolean' ? discoverCliLogs : isDefaultHostPaths;
  const effectiveDiscoverExtraRoots =
    typeof discoverExtraRoots === 'boolean' ? discoverExtraRoots : isDefaultHostPaths;
  const pluginDataDir = paths?.pluginDataDir || '';
  const mcpLeaseFile = pluginDataDir ? path.join(pluginDataDir, 'mcp_scanner_leader.json') : '';
  const uninstallSentinel = pluginDataDir ? path.join(pluginDataDir, 'uninstalling.lock') : '';
  const myPid = Number(pid) || process.pid;
  const startedAtMs = now();
  const storage = paths ? createStorage(paths) : null;

  let stopped = false;
  let inFlight = false;
  let initialTimer = null;
  let intervalTimer = null;
  let hasSyncedHudOnce = false;

  const releaseOwnLease = () => {
    if (!mcpLeaseFile) return;
    const cur = readJsonSyncSafe(mcpLeaseFile);
    if (cur && Number(cur.pid) === myPid) {
      try {
        fs.rmSync(mcpLeaseFile, { force: true });
      } catch {
        // ignore
      }
    }
  };

  const tickOnce = async () => {
    if (stopped || inFlight || !paths?.telemetryCacheDb) {
      return { skipped: stopped ? 'stopped' : inFlight ? 'busy' : 'no_paths' };
    }
    if (uninstallSentinel && fs.existsSync(uninstallSentinel)) {
      stop();
      return { skipped: 'uninstalling' };
    }

    const currentNow = now();
    if (isSidecarLeaderAlive(pluginDataDir, { nowMs: currentNow, leaseTtlMs: sidecarLeaseTtlMs, isPidAliveFn })) {
      releaseOwnLease();
      return { skipped: 'sidecar_active' };
    }

    if (
      mcpLeaseFile &&
      isLiveLeaseFileHeld(mcpLeaseFile, {
        nowMs: currentNow,
        ttlMs: mcpLeaseTtlMs,
        isPidAliveFn,
        ignorePid: myPid,
      })
    ) {
      return { skipped: 'other_mcp_leader' };
    }

    if (mcpLeaseFile) {
      writeJsonAtomicSyncSafe(mcpLeaseFile, {
        pid: myPid,
        startedAtMs,
        updatedAtMs: currentNow,
      });
    }

    inFlight = true;
    try {
      const scanRes = await scanFn({
        brainDir: paths.brainDir,
        conversationsDir: paths.conversationsDir,
        cacheDbPath: paths.telemetryCacheDb,
        lsLogPath: paths.lsLogPath,
        discoverCliLogs: effectiveDiscoverCliLogs,
        discoverExtraRoots: effectiveDiscoverExtraRoots,
        flushPartial: false,
      });

      const shouldRefreshHud = Boolean(scanRes?.etagChanged) || !hasSyncedHudOnce;
      if (
        shouldRefreshHud &&
        !stopped &&
        typeof updateHudFn === 'function' &&
        !isSidecarLeaderAlive(pluginDataDir, { nowMs: now(), leaseTtlMs: sidecarLeaseTtlMs, isPidAliveFn })
      ) {
        await updateHudFn({ paths, storage, nowMs: now() }).catch(() => false);
        hasSyncedHudOnce = true;
      }

      return { skipped: null, scanRes };
    } catch (err) {
      return { skipped: null, error: err?.message || 'scan_error' };
    } finally {
      inFlight = false;
    }
  };

  const start = () => {
    if (stopped || initialTimer || intervalTimer) return false;
    const safeDelay = Math.max(0, Number(initialDelayMs) || 0);
    const safeInterval = Math.max(1000, Number(intervalMs) || DEFAULT_SCAN_INTERVAL_MS);
    const armInterval = () => {
      if (stopped || intervalTimer) return;
      intervalTimer = setInterval(() => {
        void tickOnce();
      }, safeInterval);
      intervalTimer.unref?.();
    };
    if (safeDelay === 0) {
      void tickOnce();
      armInterval();
    } else {
      initialTimer = setTimeout(() => {
        initialTimer = null;
        if (stopped) return;
        void tickOnce();
        armInterval();
      }, safeDelay);
      initialTimer.unref?.();
    }
    return true;
  };

  const stop = () => {
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    releaseOwnLease();
  };

  return {
    start,
    stop,
    tickOnce,
    isStopped: () => stopped,
  };
}
