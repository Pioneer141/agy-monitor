/**
 * Antigravity Monitor Sidecar entry point.
 *
 * Hosts the AUX_PANE Web UI, serves verified static/image assets, isolates
 * JSONL transcript indexing in a background scan_worker worker thread, and
 * delegates persistence/telemetry/security logic to backend/* modules.
 */

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import {
  applyRulesPreset,
  buildHostThemeSeedsPreview,
  inspectMarkdownSecurity,
  listKnownModels,
  syncBoostHooks,
  syncBoostRules,
  syncMasteryHook,
} from './backend/config_sync.mjs';
import {
  BOOST_KEYS,
  HOST_INJECT_BOOST_KEYS,
  clearCodeDisciplineStateFile,
  clearSandboxMemoryFile,
  inspectAuditTelemetry,
  normalizeBoostConfig,
  readCodeDisciplineStatus,
  readDangerGuardStatus,
  readNestedRulesStatus,
  readOutputSlimStatus,
  readSandboxMemoryStatus,
} from './backend/boost_tools.mjs';
import {
  createAlertNotifier,
  normalizeNotifyConfig,
  validateWebhookUrl,
} from './backend/alert_notifier.mjs';
import {
  clearShellSnapshots,
  diffShellSnapshot,
  listShellSnapshots,
  readShellSnapshotStatus,
  rollbackShellSnapshot,
} from './backend/shell_snapshots.mjs';
import { auditInstalledPlugins } from './backend/plugin_auditor.mjs';
import { getPlatformCapabilities } from './backend/platform_caps.mjs';
import { createQuotaAutoResumeWatcher } from './backend/quota_auto_resume.mjs';
import {
  createFamilyQuotaTracker,
  normalizeAccountId,
  validateBudgetInput,
} from './backend/family_quota_tracker.mjs';
import { readSessionHandoffStatus, searchLocalSessions } from './backend/session_handoff.mjs';
import {
  inspectProxyRuntimeStatus,
  normalizeProxyBypass,
  normalizeProxyConfig,
  normalizeProxyUrl,
  probeProxyConnectivity,
  resolveEffectiveProxySpec,
} from './backend/proxy_manager.mjs';
import {
  benchmarkClashAiGroup,
  buildMihomoSplitOverride,
  compareCheckupWithBaseline,
  createGeminiWarmKeeper,
  inspectClashAiGroups,
  normalizeGeminiNetConfig,
  readSavedBaseline,
  runGeminiNetworkCheckup,
  sanitizePublicGeminiNetConfig,
  switchClashGroupNode,
  writeSavedBaseline,
} from './backend/gemini_net_optimizer.mjs';
import {
  controlBackdropCompanion,
  ensureBackdropAssets,
  getBackdropStatus,
  restoreHostOpacityFallback,
} from './backend/backdrop_manager.mjs';
import * as cdpBridgeMod from './backend/cdp_theme_bridge.mjs';
import { createCdpThemeBridge, ensureCdpLauncher } from './backend/cdp_theme_bridge.mjs';
import * as hudInjectorMod from './backend/hud_injector.mjs';
import {
  inspectNativeHudState,
  installNativeHud,
  readNativeHudHeartbeat,
  restoreStockAsar,
  stageLiveHudAssets,
  stageLiveWallpaperCss,
} from './backend/hud_injector.mjs';
import {
  createOwnerLsWatchdog,
  createSidecarLeaderLease,
  reapOrphanedLegacySidecars,
} from './backend/sidecar_lifecycle.mjs';
import { buildFrontendBundle } from './backend/bundle_builder.mjs';
import {
  buildMasterySnapshot,
  openLocalPathTarget,
  pruneCompactProgressCache,
  queryCompactSessionProgress,
  resolveLocalTargetPath,
} from './backend/mastery.mjs';
import {
  composeOutboundMessage,
  listSlashCommands,
  matchLeadingSlashCommand,
  MAX_COMPOSER_PROMPT_CHARS,
  saveComposerImages,
} from './backend/composer.mjs';
import {
  createMasterySummarizer,
  fetchThirdPartyModels,
  testThirdPartyConnection,
} from './backend/mastery_summarizer.mjs';
import { atomicWriteJson, isSameEntrypoint, resolvePaths } from './backend/paths.mjs';
import { BUILTIN_PRESETS, estimateTokens } from './backend/presets_builtin.mjs';
import { markRead, querySessionsHub, setFavorites } from './backend/sessions.mjs';
import {
  ANTI_BAN_LEVELS,
  BUILTIN_WALLPAPERS,
  createStorage,
  getAntiBanPolicy,
  normalizeAntiBanLevel,
  sanitizePublicMasteryConfig,
} from './backend/storage.mjs';
import {
  buildUsageExportCsv,
  clearTelemetryTransientCaches,
  detectActiveHeavySession,
  queryBatchConvHudMetrics,
  queryContextHotspots,
  queryQuotaPoolBurnStats,
  queryRequestLogs,
  queryTelemetrySnapshot,
  queryUsageHeatmap,
} from './backend/telemetry.mjs';
import { createMemoryManager } from './backend/memory_manager.mjs';
import {
  buildDetailedQuotaPools,
  createQuotaClient,
  inspectOfficialStatusLine,
  installOfficialStatusLineHook,
  parseLsAddress,
  uninstallOfficialStatusLineHook,
} from './backend/quota.mjs';
import { buildCustomComposerStarterPrompt } from './backend/composer_styles.mjs';
import { createAccountManager, ensureAccountTool } from './backend/accounts.mjs';
import {
  applyPluginUpdate,
  checkForUpdates,
  listOfficialReleases,
  openRepoInBrowser,
} from './backend/updater.mjs';
import { repairAndUninstallPlugin } from './backend/uninstaller.mjs';
import { detectWindowsHostEnv, toWindowsPath } from './backend/wsl_bridge.mjs';

// Optional pluggable extensions (absent or disabled -> zero effect on core)
let installedExtensions = [];
try {
  const extLoader = await import('./extensions/loader.mjs');
  installedExtensions = await extLoader.loadInstalledExtensions();
} catch {
  installedExtensions = [];
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_PATH = path.join(__dirname, 'backend', 'scan_worker.mjs');

const SAFE_ASSET_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const BUILTIN_WP_ID_SET = new Set(BUILTIN_WALLPAPERS.map((wp) => wp.id));
const ALLOWED_WINDOW_CAPS = new Set([256000, 512000, 1000000]);
const VALID_SCOPES = new Set(['global', 'current']);
const VALID_RANGES = new Set(['today', '7d', '30d']);
const VALID_LANGUAGES = new Set(['zh-CN', 'en']);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_THUMB_UPLOAD_BYTES = 2 * 1024 * 1024;

const ALLOWED_RASTER_EXT_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
]);

const ALLOWED_UPLOAD_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
]);

const STATIC_ASSETS = new Map([
  ['/', { relPath: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/index.html', { relPath: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/styles.css', { relPath: 'styles.css', contentType: 'text/css; charset=utf-8' }],
  ['/boot_guard.js', { relPath: 'boot_guard.js', contentType: 'application/javascript; charset=utf-8' }],
  ['/app.js', { relPath: 'app.js', contentType: 'application/javascript; charset=utf-8' }],
  ['/i18n.js', { relPath: 'i18n.js', contentType: 'application/javascript; charset=utf-8' }],
  [
    '/components/context_pie.js',
    { relPath: 'components/context_pie.js', contentType: 'application/javascript; charset=utf-8' },
  ],
  [
    '/components/token_usage.js',
    { relPath: 'components/token_usage.js', contentType: 'application/javascript; charset=utf-8' },
  ],
  [
    '/components/quota_cards.js',
    { relPath: 'components/quota_cards.js', contentType: 'application/javascript; charset=utf-8' },
  ],
  [
    '/components/model_and_prompt.js',
    {
      relPath: 'components/model_and_prompt.js',
      contentType: 'application/javascript; charset=utf-8',
    },
  ],
  [
    '/components/sessions_hub.js',
    { relPath: 'components/sessions_hub.js', contentType: 'application/javascript; charset=utf-8' },
  ],
  [
    '/components/runtime_bar.js',
    { relPath: 'components/runtime_bar.js', contentType: 'application/javascript; charset=utf-8' },
  ],
  [
    '/components/mastery_hub.js',
    { relPath: 'components/mastery_hub.js', contentType: 'application/javascript; charset=utf-8' },
  ],
  [
    '/components/accounts_hub.js',
    { relPath: 'components/accounts_hub.js', contentType: 'application/javascript; charset=utf-8' },
  ],
  [
    '/components/other_hub.js',
    { relPath: 'components/other_hub.js', contentType: 'application/javascript; charset=utf-8' },
  ],
  [
    '/components/theme_studio.js',
    { relPath: 'components/theme_studio.js', contentType: 'application/javascript; charset=utf-8' },
  ],
  [
    '/components/changelog_modal.js',
    { relPath: 'components/changelog_modal.js', contentType: 'application/javascript; charset=utf-8' },
  ],
  [
    '/components/memory_modal.js',
    { relPath: 'components/memory_modal.js', contentType: 'application/javascript; charset=utf-8' },
  ],
]);

/**
 * Resolve sidecar_sdk dynamically, falling back to AGY's global config directory
 * when executed outside the AGY host loader hook.
 */
async function loadSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch {
    const sdkUrl = pathToFileURL(
      path.join(os.homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'index.mjs'),
    ).href;
    return await import(sdkUrl);
  }
}

/**
 * Strip Windows/POSIX file paths and avoid leaking stack traces in HTTP errors.
 */
export function sanitizeErrorMessage(err, fallback = '操作失败，请稍后重试') {
  const raw = typeof err === 'string' ? err : err?.message;
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const cleaned = raw
    .replace(/[A-Za-z]:\\[^\s"'`<>]+/g, '[path]')
    .replace(/\/(?:Users|home|var|tmp|opt|etc)\/[^\s"'`<>]+/g, '[path]')
    .split('\n')[0]
    .trim();
  return cleaned ? cleaned.slice(0, 240) : fallback;
}

function makeResponse(ResponseCtor, body, { status = 200, contentType = 'application/json', headers } = {}) {
  const payload =
    typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  if (typeof ResponseCtor === 'function') {
    return new ResponseCtor(payload, { status, contentType, headers });
  }
  return { status, contentType, body: payload, headers };
}

function errorResponse(ResponseCtor, status, error, extra = {}) {
  return makeResponse(
    ResponseCtor,
    { ok: false, error: sanitizeErrorMessage(error), ...extra },
    { status, contentType: 'application/json; charset=utf-8' },
  );
}

/**
 * Ensure relative asset path remains strictly inside rootDir without traversal.
 */
export function resolveSafeAssetPath(rootDir, relativeName) {
  if (!rootDir || typeof relativeName !== 'string' || !relativeName) {
    return null;
  }
  if (relativeName.includes('\x00') || relativeName.includes('..') || path.isAbsolute(relativeName)) {
    return null;
  }
  const base = path.resolve(rootDir);
  const candidate = path.resolve(base, relativeName);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  if (candidate !== base && !candidate.startsWith(prefix)) {
    return null;
  }
  return candidate;
}

/**
 * Sniff image magic bytes to allow only safe raster formats (PNG, JPEG, WEBP, GIF).
 */
export function detectRasterMagic(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const gifSig = buffer.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return 'image/gif';
  }
  return null;
}

/**
 * Validate wallpaper uploads strictly against raster-only rules (block SVG XSS).
 */
export function validateRasterUpload({ name, mime, base64, maxBytes = MAX_UPLOAD_BYTES } = {}) {
  const normalizedMime = String(mime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();

  if (!normalizedMime || normalizedMime.includes('svg') || !ALLOWED_UPLOAD_MIMES.has(normalizedMime)) {
    return {
      ok: false,
      status: 415,
      error: '仅支持 PNG、JPEG、WEBP 或 GIF 位图壁纸，已禁止 SVG 上传',
    };
  }

  let rawPayload = typeof base64 === 'string' ? base64.trim() : '';
  const dataUrlMatch = /^data:([^;,]+);base64,(.+)$/is.exec(rawPayload);
  if (dataUrlMatch) {
    const embeddedMime = dataUrlMatch[1].trim().toLowerCase();
    if (embeddedMime.includes('svg') || !ALLOWED_UPLOAD_MIMES.has(embeddedMime)) {
      return {
        ok: false,
        status: 415,
        error: '仅支持 PNG、JPEG、WEBP 或 GIF 位图壁纸，已禁止 SVG 上传',
      };
    }
    rawPayload = dataUrlMatch[2].trim();
  }

  if (!rawPayload) {
    return { ok: false, status: 400, error: '壁纸图片内容不能为空' };
  }

  const buffer = Buffer.from(rawPayload, 'base64');
  if (buffer.length === 0 || buffer.length > maxBytes) {
    const limitLabel =
      maxBytes >= 1048576
        ? `${Math.round(maxBytes / 1048576)}MB`
        : `${Math.round(maxBytes / 1024)}KB`;
    return {
      ok: false,
      status: 413,
      error: `壁纸文件大小必须在 1B 到 ${limitLabel} 之间`,
    };
  }

  const headText = buffer.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
  if (headText.startsWith('<svg') || headText.startsWith('<?xml') || headText.includes('<script')) {
    return {
      ok: false,
      status: 415,
      error: '检测到 XML/SVG 文本头，出于安全策略已禁止上传',
    };
  }

  const sniffedMime = detectRasterMagic(buffer);
  if (!sniffedMime) {
    return {
      ok: false,
      status: 415,
      error: '文件头校验失败：仅接受真实 PNG、JPEG、WEBP 或 GIF 位图',
    };
  }

  const cleanName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : '自定义壁纸';
  return {
    ok: true,
    name: cleanName,
    mime: sniffedMime,
    base64: rawPayload,
  };
}

function deriveMarkdownTitle(content, filename) {
  const lines = String(content || '').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const h1 = /^#\s+(.+)$/.exec(trimmed);
    if (h1 && h1[1].trim()) {
      return h1[1].trim().slice(0, 80);
    }
    break;
  }
  const base = path.basename(String(filename || 'custom.md'));
  return base.replace(/\.(md|markdown)$/i, '').trim().slice(0, 80) || '自定义规则';
}

function buildCombinedEtag(telemetryEtag, sessionsHub, activeConvId = '', sessionProgress = null) {
  const spSig = Array.isArray(sessionProgress)
    ? sessionProgress.map((s) => `${s.id}:${s.status}:${s.progress}:${s.content}`).join('|')
    : '';
  const digestSeed = JSON.stringify({
    c: activeConvId || '',
    t: telemetryEtag || 'empty',
    a: (sessionsHub?.active || []).map((s) => `${s.id}:${s.status}:${s.modifiedMs}`),
    w: (sessionsHub?.waiting || []).map((s) => `${s.id}:${s.status}:${s.modifiedMs}`),
    u: (sessionsHub?.unread || []).map((s) => `${s.id}:${s.modifiedMs}`),
    r: (sessionsHub?.recent || []).slice(0, 8).map((s) => `${s.id}:${s.status}:${s.modifiedMs}`),
    f: (sessionsHub?.favorites || []).map((s) => `${s.id}:${s.title}`),
    sp: spSig,
  });
  return crypto.createHash('sha1').update(digestSeed).digest('hex').slice(0, 14);
}

function extractCreatedConvId(resp) {
  if (!resp || typeof resp !== 'object') return null;
  return (
    resp.conversationId ||
    resp.conversation_id ||
    resp.response?.conversationId ||
    resp.response?.conversation_id ||
    resp.conversation?.conversationId ||
    resp.conversation?.id ||
    null
  );
}

function mapStorageErrorStatus(err) {
  const code = err?.code;
  if (code === 'UNSUPPORTED_MEDIA_TYPE' || code === 'INVALID_IMAGE_MAGIC') return 415;
  if (code === 'PAYLOAD_TOO_LARGE') return 413;
  if (code === 'NOT_FOUND') return 404;
  if (
    code === 'INVALID_NAME' ||
    code === 'INVALID_ID' ||
    code === 'INVALID_COLOR' ||
    code === 'EMPTY_PAYLOAD' ||
    code === 'BUILTIN_PALETTE'
  ) {
    return 400;
  }
  return 500;
}

function normalizeViewTitle(raw) {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function resolveViewedConvInfo(paths, sessionsHub) {
  const viewFile = paths?.hudActiveViewFile;
  if (!viewFile) return { convId: '', isNewConversation: false, source: '', updatedAtMs: 0, ageMs: Infinity };

  let doc = null;
  try {
    const text = await fs.readFile(viewFile, 'utf8');
    doc = JSON.parse(text);
  } catch {
    return { convId: '', isNewConversation: false, source: '', updatedAtMs: 0, ageMs: Infinity };
  }
  if (!doc || typeof doc !== 'object') return { convId: '', isNewConversation: false, source: '', updatedAtMs: 0, ageMs: Infinity };

  const updatedAtMs = Number(doc.updatedAtMs || 0);
  const ageMs = updatedAtMs > 0 ? Math.max(0, Date.now() - updatedAtMs) : Infinity;
  if (updatedAtMs > 0 && ageMs > 12 * 3600 * 1000) {
    return { convId: '', isNewConversation: false, source: '', updatedAtMs: 0, ageMs };
  }

  const source = typeof doc.source === 'string' ? doc.source : '';
  if (doc.isNewConversation === true) {
    return { convId: '', isNewConversation: true, source, updatedAtMs, ageMs };
  }
  const exactConvId =
    typeof doc.conversationId === 'string' && doc.conversationId.trim()
      ? doc.conversationId.trim()
      : typeof doc.convId === 'string'
        ? doc.convId.trim()
        : '';
  if (exactConvId) {
    return { convId: exactConvId, isNewConversation: false, source, updatedAtMs, ageMs };
  }

  const all = Array.isArray(sessionsHub?.allSelectable) ? sessionsHub.allSelectable : [];
  if (all.length === 0) return { convId: '', isNewConversation: false, source, updatedAtMs, ageMs };

  const rawTitle = normalizeViewTitle(doc.title);
  const rawWorkspace = normalizeViewTitle(doc.workspace).toLowerCase();
  if (!rawTitle || rawTitle.length < 2) return { convId: '', isNewConversation: false, source, updatedAtMs, ageMs };

  const targetLow = rawTitle.toLowerCase();
  if (targetLow === 'new conversation' || targetLow === '新建对话') {
    return { convId: '', isNewConversation: true, source, updatedAtMs, ageMs };
  }

  const isEllipsized = /(?:\.{2,}|…)$/.test(rawTitle);
  const stripped = rawTitle.replace(/(?:\.{2,}|…)+$/, '').trim();
  const strippedLow = stripped.toLowerCase();

  const workspaceMatches = (s) => {
    if (!rawWorkspace) return false;
    const ws = normalizeViewTitle(s?.workspace).toLowerCase();
    return Boolean(ws && (ws === rawWorkspace || ws.startsWith(rawWorkspace) || rawWorkspace.startsWith(ws)));
  };

  // 1. Exact title match (prefer matching workspace, then latest modifiedMs)
  const exact = all
    .filter((s) => normalizeViewTitle(s?.title).toLowerCase() === targetLow)
    .sort((a, b) => {
      const wm = Number(workspaceMatches(b)) - Number(workspaceMatches(a));
      if (wm !== 0) return wm;
      return (b.modifiedMs || 0) - (a.modifiedMs || 0);
    });
  if (exact.length > 0 && exact[0]?.id) {
    return { convId: String(exact[0].id), isNewConversation: false, source, updatedAtMs, ageMs };
  }

  // 2. Ellipsized prefix match (e.g. "Antigravity Tool Improve..." -> "Antigravity Tool Improvement Ideas")
  if (strippedLow.length >= 4) {
    const prefix = all
      .filter((s) => {
        const st = normalizeViewTitle(s?.title).toLowerCase();
        if (!st) return false;
        return st.startsWith(strippedLow) || (isEllipsized && strippedLow.startsWith(st));
      })
      .sort((a, b) => {
        const wm = Number(workspaceMatches(b)) - Number(workspaceMatches(a));
        if (wm !== 0) return wm;
        return (b.modifiedMs || 0) - (a.modifiedMs || 0);
      });
    if (prefix.length > 0 && prefix[0]?.id) {
      return { convId: String(prefix[0].id), isNewConversation: false, source, updatedAtMs, ageMs };
    }
  }

  return { convId: '', isNewConversation: false, source, updatedAtMs: 0, ageMs };
}

async function resolveViewedConvId(paths, sessionsHub) {
  const info = await resolveViewedConvInfo(paths, sessionsHub);
  return info.convId;
}

function pickFollowLatestTopLevelConvId(sessionsHub, viewedConvId = '') {
  if (viewedConvId === '__new_conversation__') {
    return '';
  }
  if (viewedConvId) {
    return String(viewedConvId);
  }
  const buckets = [
    sessionsHub?.active,
    sessionsHub?.waiting,
    sessionsHub?.unread,
    sessionsHub?.recent,
    sessionsHub?.allSelectable,
  ];
  for (const list of buckets) {
    if (Array.isArray(list) && list.length > 0 && list[0]?.id) {
      return String(list[0].id);
    }
  }
  return '';
}

async function readSafeCustomAssetFile(customWallpapersDir, filename) {
  const cleanName = path.basename(String(filename || ''));
  if (!cleanName) return null;
  const ext = path.extname(cleanName).toLowerCase();
  const mime = ALLOWED_RASTER_EXT_MIME.get(ext);
  if (!mime) return { forbidden: true };
  const resolved = resolveSafeAssetPath(customWallpapersDir, cleanName);
  if (!resolved) return { forbidden: true };
  try {
    const buf = await fs.readFile(resolved);
    return { buf, mime };
  } catch {
    return null;
  }
}

function extractCompactQuota(summary) {
  if (!summary || !summary.ok || !Array.isArray(summary.groups) || summary.groups.length === 0) {
    return null;
  }
  const pickPct = (bucket) =>
    bucket && !bucket.disabled && Number.isFinite(Number(bucket.remainingPct))
      ? Math.max(0, Math.min(100, Math.round(Number(bucket.remainingPct))))
      : null;
  const pickResetMs = (bucket) => {
    if (!bucket || bucket.disabled) return null;
    const ms = Number(bucket.resetTimeMs);
    return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
  };
  const gem = summary.groups.find((g) => g?.key === 'gemini') || null;
  const claude = summary.groups.find((g) => g?.key === 'gpt_claude') || null;
  const out = {
    gemini5h: pickPct(gem?.fiveHour),
    gemini5hResetMs: pickResetMs(gem?.fiveHour),
    gemini5hFull: Boolean(gem?.fiveHour?.isFull),
    geminiWeekly: pickPct(gem?.weekly),
    geminiWeeklyResetMs: pickResetMs(gem?.weekly),
    geminiWeeklyFull: Boolean(gem?.weekly?.isFull),
    claude5h: pickPct(claude?.fiveHour),
    claude5hResetMs: pickResetMs(claude?.fiveHour),
    claude5hFull: Boolean(claude?.fiveHour?.isFull),
    claudeWeekly: pickPct(claude?.weekly),
    claudeWeeklyResetMs: pickResetMs(claude?.weekly),
    claudeWeeklyFull: Boolean(claude?.weekly?.isFull),
  };
  if (
    out.gemini5h === null &&
    out.geminiWeekly === null &&
    out.claude5h === null &&
    out.claudeWeekly === null
  ) {
    return null;
  }
  return out;
}

const pinnedBubbleSessionCache = new Map();

async function readPinnedBubbleSessionIds(paths) {
  if (!paths?.pluginDataDir) return [];
  const cfgPath = path.join(paths.pluginDataDir, 'pet_config.json');
  const now = Date.now();
  const cached = pinnedBubbleSessionCache.get(cfgPath);
  if (cached && cached.missing && now - cached.checkedAtMs < 5000) {
    return [];
  }
  try {
    const st = await fs.stat(cfgPath, { bigint: true });
    const stamp = `${st.ino}:${st.mtimeNs}:${st.size}`;
    if (cached && !cached.missing && cached.stamp === stamp) {
      return cached.ids;
    }
    const raw = (await fs.readFile(cfgPath, 'utf8')).replace(/^\uFEFF/, '');
    const doc = JSON.parse(raw);
    const tpl = typeof doc?.bubbleTemplate === 'string' ? doc.bubbleTemplate : '';
    const ids = [];
    if (tpl) {
      const seen = new Set();
      for (const m of tpl.matchAll(/\{(?:schedule|content):([a-zA-Z0-9_-]{6,64})\}/gi)) {
        if (m[1] && !seen.has(m[1])) {
          seen.add(m[1]);
          ids.push(m[1]);
          if (ids.length >= 8) break;
        }
      }
    }
    if (pinnedBubbleSessionCache.size > 16) pinnedBubbleSessionCache.clear();
    pinnedBubbleSessionCache.set(cfgPath, { missing: false, stamp, ids, checkedAtMs: now });
    return ids;
  } catch {
    if (pinnedBubbleSessionCache.size > 16) pinnedBubbleSessionCache.clear();
    pinnedBubbleSessionCache.set(cfgPath, { missing: true, stamp: '', ids: [], checkedAtMs: now });
    return [];
  }
}

export function createHudTelemetryPublisher(
  paths,
  store,
  cdpBridge = null,
  quotaClient = null,
  { isLeader = null, familyQuotaTracker = null } = {},
) {
  let lastSig = '';
  let inFlight = false;
  let queued = false;
  let lastHostConvId = '';
  let lastHostConvAtMs = 0;
  let lastQuotaSnapshot = null;
  let lastQuotaFetchedAtMs = 0;
  let lastSessionProgress = [];
  const progressCacheByConvId = new Map();
  let lastProgressCandidateIds = new Set();
  let lastWrittenTelemetry = null;
  let lastWrittenOpts = null;
  let lastAlertBubble = null;

  const setActiveHostConv = (convId) => {
    const id = typeof convId === 'string' ? convId.trim() : '';
    if (!id) return;
    lastHostConvId = id;
    lastHostConvAtMs = Date.now();
  };

  const isActiveHostConv = (convId) => {
    const id = typeof convId === 'string' ? convId.trim() : '';
    return Boolean(id && lastHostConvId && id === lastHostConvId);
  };

  const getQuotaSnapshot = () =>
    lastQuotaSnapshot
      ? {
          gemini5h: lastQuotaSnapshot.gemini5h,
          geminiWeekly: lastQuotaSnapshot.geminiWeekly,
          claude5h: lastQuotaSnapshot.claude5h,
          claudeWeekly: lastQuotaSnapshot.claudeWeekly,
        }
      : null;
  const getSessionProgressSnapshot = () => lastSessionProgress.map((s) => ({ ...s }));

  const resolveSessionProgress = async (sessionsHub) => {
    const extraIds = await readPinnedBubbleSessionIds(paths);
    const candidateIds = new Set();
    for (const list of [sessionsHub?.active, sessionsHub?.waiting, sessionsHub?.unread]) {
      if (!Array.isArray(list)) continue;
      for (const s of list) {
        if (s?.id) candidateIds.add(String(s.id));
      }
    }
    for (const id of extraIds) {
      if (id) candidateIds.add(String(id));
    }
    lastProgressCandidateIds = candidateIds;

    const now = Date.now();
    const next = await queryCompactSessionProgress(paths, sessionsHub, {
      extraIds,
      maxItems: 16,
      nowMs: now,
      cache: progressCacheByConvId,
      maxCacheEntries: 64,
    }).catch(() => lastSessionProgress);
    lastSessionProgress = Array.isArray(next) ? next : [];
    return lastSessionProgress;
  };

  const pruneProgressCache = ({ clearAll = false, nowMs = Date.now() } = {}) => {
    if (clearAll) {
      const removed = progressCacheByConvId.size;
      progressCacheByConvId.clear();
      return removed;
    }
    return pruneCompactProgressCache(progressCacheByConvId, {
      keepIds: lastProgressCandidateIds,
      maxEntries: 64,
      maxAgeMs: 5 * 60_000,
      nowMs,
    });
  };

  let writeChain = Promise.resolve();
  let lastSessionsSnapshot = [];
  let lastActiveSessionCount = 0;
  let lastUnreadSessionCount = 0;
  let lastProjectLastActive = {};
  const writePayload = (
    telemetry,
    {
      sessionsHudList = null,
      sessionProgress = null,
      projectLastActive = null,
      forceEmpty = false,
      activeSessionCount = null,
      unreadSessionCount = null,
      forceWrite = false,
    } = {},
  ) => {
    if (!paths?.hudTelemetryFile || (!telemetry && !forceEmpty)) return Promise.resolve();
    if (typeof isLeader === 'function' && !forceWrite && !isLeader()) {
      return Promise.resolve();
    }
    if (Array.isArray(sessionProgress)) {
      lastSessionProgress = sessionProgress;
    }
    if (projectLastActive && typeof projectLastActive === 'object' && !Array.isArray(projectLastActive)) {
      lastProjectLastActive = projectLastActive;
    }
    lastWrittenTelemetry = telemetry;
    lastWrittenOpts = {
      sessionsHudList,
      sessionProgress: lastSessionProgress,
      projectLastActive: lastProjectLastActive,
      forceEmpty,
      activeSessionCount,
      unreadSessionCount,
    };
    writeChain = writeChain.then(async () => {
      const pie = forceEmpty ? {} : (telemetry?.contextPie || {});
      const rt = forceEmpty ? {} : (telemetry?.runtimeTelemetry || {});
      const prefsForHud = await store?.getPrefs?.().catch(() => null);
      const abPolicyForHud = getAntiBanPolicy(prefsForHud);
      const quotaQueryEnabled = prefsForHud?.quotaQueryEnabled !== false;
      const liteMode = Boolean(prefsForHud?.liteMode);
      const chatUxBoost = !abPolicyForHud.blockHostInject && prefsForHud?.boost?.chatUxBoost === true;
      const rawIdleGuard = !forceEmpty && rt.idleCacheGuard && typeof rt.idleCacheGuard === 'object' ? rt.idleCacheGuard : null;
      const cap = Number(pie.windowCap) || Number(prefsForHud?.windowCap) || 512000;
      const used = forceEmpty ? 0 : Math.max(0, Math.round(Number(pie.totalUsed) || 0));
      const percent = cap > 0 ? Math.max(0, Math.round((used / cap) * 100)) : 0;
      const tokPerSec =
        !forceEmpty &&
        typeof rt.latestTokPerSec === 'number' &&
        Number.isFinite(rt.latestTokPerSec) &&
        rt.latestTokPerSec > 0
          ? Math.round(rt.latestTokPerSec * 10) / 10
          : null;
      const cacheHitPct =
        !forceEmpty &&
        used > 0 &&
        typeof rt.cacheHitPct === 'number' &&
        Number.isFinite(rt.cacheHitPct)
          ? Math.max(0, Math.min(100, Math.round(rt.cacheHitPct)))
          : null;
      const upstreamModelId = !forceEmpty && typeof rt.upstreamModelId === 'string' ? rt.upstreamModelId.trim() : '';
      const upstreamModelStatus = !forceEmpty && typeof rt.upstreamModelStatus === 'string' ? rt.upstreamModelStatus : 'unreported';
      const latestInputTokens = !forceEmpty ? Math.max(0, Math.round(Number(rt.latestInputTokens) || 0)) : 0;
      const latestUncachedInputTokens = !forceEmpty ? Math.max(0, Math.round(Number(rt.latestUncachedInputTokens) || 0)) : 0;
      const latestCacheReadTokens = !forceEmpty ? Math.max(0, Math.round(Number(rt.latestCacheReadTokens) || 0)) : 0;
      const latestOutputTokens = !forceEmpty ? Math.max(0, Math.round(Number(rt.latestOutputTokens) || 0)) : 0;
      const latestStepAtMs = !forceEmpty ? Math.max(0, Math.round(Number(rt.latestStepAtMs) || 0)) : 0;
      const activeConvId = forceEmpty ? '' : (typeof telemetry?.activeConvId === 'string' ? telemetry.activeConvId : '');

      if (Array.isArray(sessionsHudList)) {
        lastSessionsSnapshot = sessionsHudList;
      }
      if (typeof activeSessionCount === 'number' && Number.isFinite(activeSessionCount)) {
        lastActiveSessionCount = Math.max(0, Math.round(activeSessionCount));
      }
      if (typeof unreadSessionCount === 'number' && Number.isFinite(unreadSessionCount)) {
        lastUnreadSessionCount = Math.max(0, Math.round(unreadSessionCount));
      }
      const agentState =
        lastActiveSessionCount > 0 ? 'running' : lastUnreadSessionCount > 0 ? 'unread' : 'idle';
      const idleCacheGuard = rawIdleGuard
        ? {
            ...rawIdleGuard,
            atRisk: Boolean(
              rawIdleGuard.atRisk &&
                lastActiveSessionCount === 0 &&
                prefsForHud?.boost?.contextOpt !== false,
            ),
          }
        : null;
      const q = quotaQueryEnabled ? lastQuotaSnapshot : null;
      const quotaGemini5h = q ? q.gemini5h : null;
      const quotaGeminiWeekly = q ? q.geminiWeekly : null;
      const quotaClaude5h = q ? q.claude5h : null;
      const quotaClaudeWeekly = q ? q.claudeWeekly : null;
      const quotaDetail = q
        ? {
            gemini: {
              fiveHour: { pct: q.gemini5h, resetTimeMs: q.gemini5hResetMs || null, isFull: Boolean(q.gemini5hFull) },
              weekly: { pct: q.geminiWeekly, resetTimeMs: q.geminiWeeklyResetMs || null, isFull: Boolean(q.geminiWeeklyFull) },
            },
            gpt_claude: {
              fiveHour: { pct: q.claude5h, resetTimeMs: q.claude5hResetMs || null, isFull: Boolean(q.claude5hFull) },
              weekly: { pct: q.claudeWeekly, resetTimeMs: q.claudeWeeklyResetMs || null, isFull: Boolean(q.claudeWeeklyFull) },
            },
          }
        : null;

      const payload = {
        activeConvId,
        percent,
        totalUsed: used,
        windowCap: cap,
        tokPerSec,
        latestInputTokens,
        latestUncachedInputTokens,
        latestCacheReadTokens,
        latestOutputTokens,
        latestStepAtMs,
        cacheHitPct,
        upstreamModelId,
        upstreamModelStatus,
        activeSessionCount: lastActiveSessionCount,
        unreadSessionCount: lastUnreadSessionCount,
        agentState,
        chatUxBoost,
        idleCacheGuard,
        quotaQueryEnabled,
        liteMode,
        quotaGemini5h,
        quotaGeminiWeekly,
        quotaClaude5h,
        quotaClaudeWeekly,
        quota: quotaDetail,
        alertBubble:
          lastAlertBubble && Date.now() - Number(lastAlertBubble.ts || 0) <= 60_000
            ? lastAlertBubble
            : null,
        sessionProgress: lastSessionProgress,
        projectLastActive: lastProjectLastActive,
        cdpHudActive: false,
        sessions: lastSessionsSnapshot,
        updatedAtMs: Date.now(),
      };

      const nativeHeartbeatAlive = readNativeHudHeartbeat(paths).alive;
      if (cdpBridge && typeof cdpBridge.updateHudData === 'function') {
        const injected = await cdpBridge.updateHudData(payload).catch(() => false);
        payload.cdpHudActive = Boolean(injected || cdpBridge.isHudInjected?.() || nativeHeartbeatAlive);
      } else {
        payload.cdpHudActive = Boolean(nativeHeartbeatAlive);
      }

      const sessionsSig = lastSessionsSnapshot
        .map((s) => `${s.id}:${s.percent}:${s.tokPerSec ?? ''}:${s.cacheHitPct ?? ''}:${s.upstreamModelId}`)
        .join(',');
      const spSig = lastSessionProgress
        .map((s) => `${s.id}:${s.status}:${s.progress}:${s.content}`)
        .join(',');
      const projSig = Object.keys(lastProjectLastActive)
        .sort()
        .map((k) => `${k}:${Math.floor((Number(lastProjectLastActive[k]) || 0) / 60_000)}`)
        .join(',');
      const quotaSig = `${quotaQueryEnabled ? 1 : 0}:${quotaGemini5h ?? ''}:${q?.gemini5hResetMs ?? ''}:${quotaGeminiWeekly ?? ''}:${q?.geminiWeeklyResetMs ?? ''}:${quotaClaude5h ?? ''}:${q?.claude5hResetMs ?? ''}:${quotaClaudeWeekly ?? ''}:${q?.claudeWeeklyResetMs ?? ''}`;
      const idleGuardSig = idleCacheGuard?.atRisk ? `1:${idleCacheGuard.idleMin || 0}` : '0';
      const alertBubbleSig = payload.alertBubble ? `${payload.alertBubble.ts}:${payload.alertBubble.id || ''}` : '';
      const sig = `${activeConvId}|${percent}|${used}|${cap}|${tokPerSec ?? ''}|${latestInputTokens}|${latestOutputTokens}|${latestStepAtMs}|${cacheHitPct ?? ''}|${upstreamModelId}|${upstreamModelStatus}|${lastActiveSessionCount}|${lastUnreadSessionCount}|${quotaSig}|${liteMode ? 1 : 0}|${chatUxBoost ? 1 : 0}|${idleGuardSig}|${alertBubbleSig}|${spSig}|${projSig}|${payload.cdpHudActive ? 1 : 0}|${sessionsSig}`;
      if (sig === lastSig) return;

      try {
        await atomicWriteJson(paths.hudTelemetryFile, payload);
        lastSig = sig;
      } catch {
        // Retry next tick without advancing lastSig
      }
    });
    return writeChain;
  };

  const clearQuotaSummary = () => {
    lastQuotaSnapshot = null;
    lastQuotaFetchedAtMs = 0;
    if (lastWrittenTelemetry) {
      return writePayload(lastWrittenTelemetry, lastWrittenOpts || {});
    }
    return refreshFromDb();
  };

  const setQuotaSummary = (summary) => {
    const compact = extractCompactQuota(summary);
    if (!compact) return;
    const changed =
      !lastQuotaSnapshot ||
      lastQuotaSnapshot.gemini5h !== compact.gemini5h ||
      lastQuotaSnapshot.gemini5hResetMs !== compact.gemini5hResetMs ||
      lastQuotaSnapshot.geminiWeekly !== compact.geminiWeekly ||
      lastQuotaSnapshot.geminiWeeklyResetMs !== compact.geminiWeeklyResetMs ||
      lastQuotaSnapshot.claude5h !== compact.claude5h ||
      lastQuotaSnapshot.claude5hResetMs !== compact.claude5hResetMs ||
      lastQuotaSnapshot.claudeWeekly !== compact.claudeWeekly ||
      lastQuotaSnapshot.claudeWeeklyResetMs !== compact.claudeWeeklyResetMs;
    lastQuotaSnapshot = compact;
    lastQuotaFetchedAtMs = Number(summary?.fetchedAtMs) || Date.now();
    if (changed && lastWrittenTelemetry) {
      void writePayload(lastWrittenTelemetry, lastWrittenOpts || {});
    }
  };

  const resolveActiveConv = (topLevelIdSet, viewedInfo) => {
    // Explicit blank New Conversation detected in foreground header -> immediately reset HUD to 0%
    if (viewedInfo?.isNewConversation && (viewedInfo.updatedAtMs || 0) >= lastHostConvAtMs) {
      return '__new_conversation__';
    }
    // Arbitrate by latest foreground timestamp: sidebar UIA header / sidecar_focus vs foreground hostConvId
    if (viewedInfo?.convId && (viewedInfo.updatedAtMs || 0) > lastHostConvAtMs) {
      return viewedInfo.convId;
    }
    if (lastHostConvId && topLevelIdSet.has(lastHostConvId)) {
      return lastHostConvId;
    }
    if (viewedInfo?.convId) {
      return viewedInfo.convId;
    }
    return '';
  };

  const refreshFromDb = async ({ forceWrite = false } = {}) => {
    if (!paths?.hudTelemetryFile) return;
    if (typeof isLeader === 'function' && !forceWrite && !isLeader()) return;
    if (inFlight) {
      queued = true;
      return;
    }
    inFlight = true;
    try {
      const [sessionsHub, prefs] = await Promise.all([
        querySessionsHub(paths.summariesDbPath, store, {}),
        store.getPrefs(),
      ]);
      const hasRunningSession =
        Array.isArray(sessionsHub?.active) &&
        sessionsHub.active.some((s) => s && s.status === 'running');
      if (hasRunningSession) {
        quotaClient?.notifyActivity?.();
      }
      const quotaEnabled = prefs?.quotaQueryEnabled !== false;
      const liveQuota =
        quotaEnabled && quotaClient && typeof quotaClient.getQuotaSummary === 'function'
          ? await quotaClient.getQuotaSummary({ force: false }).catch(() => null)
          : null;
      if (!quotaEnabled || liveQuota?.passiveOnly || liveQuota?.disabled) {
        lastQuotaSnapshot = null;
        lastQuotaFetchedAtMs = 0;
      } else {
        const compactQuota = extractCompactQuota(liveQuota);
        if (compactQuota) {
          lastQuotaSnapshot = compactQuota;
          lastQuotaFetchedAtMs = Number(liveQuota?.fetchedAtMs) || Date.now();
          if (
            familyQuotaTracker &&
            typeof familyQuotaTracker.observeAndEnrich === 'function' &&
            (!familyQuotaTracker.isOnlyTrackWhenEnabled?.() || familyQuotaTracker.hasAnyEnabledBudget?.()) &&
            liveQuota?.ok &&
            !liveQuota.disabled &&
            !liveQuota.stale &&
            Array.isArray(liveQuota.groups) &&
            liveQuota.groups.length > 0
          ) {
            try {
              const cachedEmail =
                liveQuota.source === 'official_local_ls' && typeof quotaClient?.getCachedUserEmail === 'function'
                  ? String(quotaClient.getCachedUserEmail() || '').trim()
                  : '';
              const summaryForTracker =
                !liveQuota.userEmail && !liveQuota.email && cachedEmail
                  ? { ...liveQuota, userEmail: cachedEmail }
                  : liveQuota;
              const quickPools = buildDetailedQuotaPools(summaryForTracker, null);
              familyQuotaTracker.observeAndEnrich(summaryForTracker, quickPools.detailedPools, null, {
                observeOnly: true,
              });
            } catch {
              // Non-fatal family quota background tracking error
            }
          }
        } else if (liveQuota && liveQuota.ok === false && lastQuotaSnapshot) {
          const nowMs = Date.now();
          const resetExpired =
            (lastQuotaSnapshot.gemini5hResetMs && lastQuotaSnapshot.gemini5hResetMs <= nowMs - 120_000) ||
            (lastQuotaSnapshot.claude5hResetMs && lastQuotaSnapshot.claude5hResetMs <= nowMs - 120_000);
          const tooOld = lastQuotaFetchedAtMs > 0 && nowMs - lastQuotaFetchedAtMs > 10 * 60_000;
          if (resetExpired || tooOld) {
            lastQuotaSnapshot = null;
            lastQuotaFetchedAtMs = 0;
          }
        }
      }
      const allSelectable = Array.isArray(sessionsHub?.allSelectable) ? sessionsHub.allSelectable : [];
      const topLevelConvIds = allSelectable.map((s) => s.id).filter(Boolean);
      const topLevelIdSet = new Set(topLevelConvIds);
      const windowCap = Number(prefs?.windowCap) || 512000;
      const sessionsHudList = queryBatchConvHudMetrics(paths.cacheDbPath, allSelectable, windowCap);

      const activeSessionCount = Array.isArray(sessionsHub?.active) ? sessionsHub.active.length : 0;
      const unreadSessionCount = Array.isArray(sessionsHub?.unread) ? sessionsHub.unread.length : 0;
      const projectLastActive =
        sessionsHub?.projectLastActive && typeof sessionsHub.projectLastActive === 'object'
          ? sessionsHub.projectLastActive
          : null;
      const sessionProgress = await resolveSessionProgress(sessionsHub);

      const viewedInfo = await resolveViewedConvInfo(paths, sessionsHub);
      const viewedConvId = resolveActiveConv(topLevelIdSet, viewedInfo);
      if (viewedConvId === '__new_conversation__') {
        await writePayload(
          { contextPie: { windowCap, totalUsed: 0 }, runtimeTelemetry: {} },
          {
            sessionsHudList,
            sessionProgress,
            projectLastActive,
            forceEmpty: true,
            activeSessionCount,
            unreadSessionCount,
          },
        );
        return;
      }

      const followConvId = pickFollowLatestTopLevelConvId(sessionsHub, viewedConvId);
      const telemetry = await queryTelemetrySnapshot(paths.cacheDbPath, store, paths, {
        convId: followConvId || '',
        isExplicitConvId: Boolean(viewedConvId),
        followLatest: !viewedConvId,
        topLevelConvIds: topLevelConvIds.length > 0 ? topLevelConvIds : undefined,
        scope: 'current',
        range: '30d',
        lightHudOnly: true,
      });
      await writePayload(telemetry, {
        sessionsHudList,
        sessionProgress,
        projectLastActive,
        activeSessionCount,
        unreadSessionCount,
      });
    } catch {
      // Non-fatal HUD publish failure
    } finally {
      inFlight = false;
      if (queued) {
        queued = false;
        void refreshFromDb();
      }
    }
  };

  const setAlertBubble = (bubble) => {
    lastAlertBubble = bubble && typeof bubble === 'object' ? { ...bubble } : null;
    if (lastWrittenTelemetry) {
      return writePayload(lastWrittenTelemetry, lastWrittenOpts || {});
    }
    return refreshFromDb();
  };

  return {
    writePayload,
    refreshFromDb,
    setActiveHostConv,
    isActiveHostConv,
    resolveActiveConv,
    setQuotaSummary,
    clearQuotaSummary,
    getQuotaSnapshot,
    setAlertBubble,
    resolveSessionProgress,
    getSessionProgressSnapshot,
    pruneProgressCache,
    getProgressCacheSize: () => progressCacheByConvId.size,
  };
}

async function collectKnownBrainConvIds(brainDir) {
  if (!brainDir) return null;
  try {
    const entries = await fs.readdir(brainDir, { withFileTypes: true });
    const ids = new Set();
    for (const ent of entries) {
      if (ent.isDirectory() && !ent.name.startsWith('.')) {
        ids.add(ent.name);
      }
    }
    return ids.size > 0 ? ids : null;
  } catch {
    return null;
  }
}

function createInternalShrinkHandler({
  paths,
  store,
  hud,
  cdp,
  accounts,
  shrinkWorkerMemory,
  hudInjectorModule = hudInjectorMod,
  cdpBridgeModule = cdpBridgeMod,
} = {}) {
  return async () => {
    clearTelemetryTransientCaches();
    try {
      hudInjectorModule?.clearHudInjectorCaches?.();
    } catch {
      // Ignore optional HUD injector cache-clear error
    }
    try {
      cdpBridgeModule?.clearCdpBridgeCaches?.();
      cdp?.clearCaches?.();
    } catch {
      // Ignore optional CDP bridge cache-clear error
    }
    try {
      hud?.pruneProgressCache?.();
    } catch {
      // Ignore progress cache prune error
    }
    try {
      accounts?.pruneTransientCaches?.();
    } catch {
      // Ignore accounts cache prune error
    }
    try {
      shrinkWorkerMemory?.();
    } catch {
      // Ignore worker shrink error
    }
    if (typeof store?.pruneSessionsMeta === 'function') {
      try {
        const knownConvIds = await collectKnownBrainConvIds(paths?.brainDir);
        await store.pruneSessionsMeta({ knownConvIds });
      } catch {
        // Non-fatal sessions_meta maintenance error
      }
    }
  };
}

/**
 * Create all sidecar HTTP route handlers with injected dependencies so both
 * SidecarApp runtime and isolated unit tests can invoke them safely.
 */
export function createMonitorHandlers({
  paths,
  storage,
  ResponseCtor = null,
  sidecarBridge = null,
  triggerRescan = null,
  hudPublisher = null,
  cdpBridge = null,
  quotaClient = null,
  familyQuotaTracker = null,
  quotaAutoResumeWatcher = null,
  geminiWarmKeeper = null,
  geminiCheckupRunner = runGeminiNetworkCheckup,
  clashGroupInspector = inspectClashAiGroups,
  clashGroupBenchmarker = benchmarkClashAiGroup,
  clashNodeSwitcher = switchClashGroupNode,
  accountManager = null,
  accountDriver = null,
  memoryManager = null,
  memoryDriver = null,
  getWorkerPid = null,
  shrinkWorkerMemory = null,
  hudInjectorModule = hudInjectorMod,
  cdpBridgeModule = cdpBridgeMod,
  onUninstallPrepare = null,
  onUninstallExit = null,
  uninstallerFn = repairAndUninstallPlugin,
  createEmptyConversationFn = null,
  alertNotifier = null,
} = {}) {
  const resolvedPaths = paths || resolvePaths();
  const store = storage || createStorage(resolvedPaths);
  const cdp = cdpBridge || createCdpThemeBridge(resolvedPaths);
  const isQuotaEnabledFn = async () => {
    try {
      const prefs = await store.getPrefs();
      return prefs?.quotaQueryEnabled !== false;
    } catch {
      return true;
    }
  };
  const getAntiBanPolicyFn = async () => {
    try {
      const p = await store.getPrefs();
      return getAntiBanPolicy(p);
    } catch {
      return getAntiBanPolicy('off');
    }
  };
  const quota =
    quotaClient ||
    createQuotaClient({
      paths: resolvedPaths,
      isEnabled: isQuotaEnabledFn,
      isPassiveOnly: async () => (await getAntiBanPolicyFn()).blockActiveQuotaRpc,
    });
  const familyTracker =
    familyQuotaTracker ||
    createFamilyQuotaTracker({
      trackerFile: resolvedPaths.familyQuotaTrackerFile,
      cacheDbPath: resolvedPaths.cacheDbPath,
    });
  const quotaAutoResume =
    quotaAutoResumeWatcher ||
    createQuotaAutoResumeWatcher({
      paths: resolvedPaths,
      storage: store,
      quotaClient: quota,
      sidecarBridge,
      getAntiBanPolicy: (p) => getAntiBanPolicy(p),
    });
  const hud =
    hudPublisher ||
    createHudTelemetryPublisher(resolvedPaths, store, cdp, quota, {
      familyQuotaTracker: familyTracker,
    });
  const accounts =
    accountManager ||
    createAccountManager({
      paths: resolvedPaths,
      storage: store,
      quotaClient: quota,
      isQuotaQueryEnabled: isQuotaEnabledFn,
      isAntiBanEnabled: async () => (await getAntiBanPolicyFn()).blockAccounts,
      sidecarBridge,
      getRunningConversations: async () => {
        const hub = await querySessionsHub(resolvedPaths.summariesDbPath, store, {});
        return Array.isArray(hub?.active)
          ? hub.active.filter((s) => s && s.id && s.status === 'running')
          : [];
      },
      driver: accountDriver,
    });
  const memory =
    memoryManager ||
    createMemoryManager({
      paths: resolvedPaths,
      storage: store,
      getExtraPids: () => {
        const wPid = typeof getWorkerPid === 'function' ? getWorkerPid() : 0;
        return wPid > 0 ? [process.pid, wPid] : [process.pid];
      },
      onShrinkInternal: createInternalShrinkHandler({
        paths: resolvedPaths,
        store,
        hud,
        cdp,
        accounts,
        shrinkWorkerMemory,
        hudInjectorModule,
        cdpBridgeModule,
      }),
      driver: memoryDriver,
    });
  const masterySummarizer = createMasterySummarizer(resolvedPaths, store);
  const consoleViewports = new Map();
  let lastViewportDiskSig = '';
  let lastViewportDiskWriteMs = 0;
  const routes = new Map();

  const flushConsoleViewportFile = async (force = false) => {
    if (!resolvedPaths.consoleViewportFile) return;
    const now = Date.now();
    let bestPhysW = 0;
    let bestPhysH = 0;
    let bestOuterW = 0;
    let anyVisible = false;
    for (const [id, entry] of consoleViewports.entries()) {
      if (!entry || now - (entry.updatedAtMs || 0) > 8000) {
        consoleViewports.delete(id);
        continue;
      }
      if (entry.visible && entry.physW > 0) {
        anyVisible = true;
        if (entry.physW > bestPhysW) {
          bestPhysW = entry.physW;
          bestPhysH = entry.physH || 0;
          bestOuterW = entry.outerW || 0;
        }
      }
    }
    const sig = `${anyVisible ? 1 : 0}|${Math.round(bestPhysW / 4)}|${Math.round(bestOuterW / 8)}`;
    if (!force && sig === lastViewportDiskSig && (!anyVisible || now - lastViewportDiskWriteMs < 3000)) {
      return;
    }
    lastViewportDiskSig = sig;
    lastViewportDiskWriteMs = now;
    await atomicWriteJson(resolvedPaths.consoleViewportFile, {
      visible: anyVisible,
      physW: bestPhysW,
      physH: bestPhysH,
      outerW: bestOuterW,
      updatedAtMs: now,
    }).catch(() => {});
  };

  const register = (method, routePath, handler) => {
    routes.set(`${method.toUpperCase()} ${routePath}`, handler);
  };

  for (const [routePath, meta] of STATIC_ASSETS.entries()) {
    register('GET', routePath, async () => {
      const target = resolveSafeAssetPath(resolvedPaths.frontendDir, meta.relPath);
      if (!target) {
        return makeResponse(ResponseCtor, 'Forbidden', { status: 403, contentType: 'text/plain' });
      }
      try {
        const content = await fs.readFile(target);
        return makeResponse(ResponseCtor, content, {
          status: 200,
          contentType: meta.contentType,
          headers: { 'Cache-Control': 'no-cache' },
        });
      } catch {
        return makeResponse(ResponseCtor, 'Not found', { status: 404, contentType: 'text/plain' });
      }
    });
  }

  register('GET', '/bundle.js', async () => {
    try {
      const bundle = await buildFrontendBundle(resolvedPaths.frontendDir);
      return makeResponse(ResponseCtor, bundle, {
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        headers: { 'Cache-Control': 'no-cache' },
      });
    } catch (err) {
      return errorResponse(ResponseCtor, 500, sanitizeErrorMessage(err, '无法构建前端脚本'));
    }
  });

  register('GET', '/api/asset', async (data = {}) => {
    const kind = String(data.kind || '').trim();
    const id = String(data.id || '').trim();
    const isThumb = data.thumb === '1' || data.thumb === 'true' || data.thumb === true;

    if (kind === 'logo') {
      const logoPath = resolveSafeAssetPath(resolvedPaths.assetsDir, 'logo.svg');
      if (!logoPath) {
        return errorResponse(ResponseCtor, 403, '非法资源路径');
      }
      try {
        const buf = await fs.readFile(logoPath);
        return makeResponse(ResponseCtor, buf, {
          status: 200,
          contentType: 'image/svg+xml; charset=utf-8',
          headers: {
            'Cache-Control': 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      } catch {
        return errorResponse(ResponseCtor, 404, '未找到图标资源');
      }
    }

    if (kind === 'boost') {
      const BOOST_ASSET_ALLOWLIST = {
        'ttft-benchmark': { file: 'boost_ttft_benchmark.jpg', mime: 'image/jpeg' },
        'handoff-benchmark': { file: 'boost_handoff_benchmark.jpg', mime: 'image/jpeg' },
        'context-benchmark': { file: 'boost_context_benchmark.jpg', mime: 'image/jpeg' },
      };
      const spec = BOOST_ASSET_ALLOWLIST[id];
      if (!spec) {
        return errorResponse(ResponseCtor, 404, '未找到增强说明图片');
      }
      const boostAssetPath = resolveSafeAssetPath(resolvedPaths.assetsDir, spec.file);
      if (!boostAssetPath) {
        return errorResponse(ResponseCtor, 403, '非法资源路径');
      }
      try {
        const buf = await fs.readFile(boostAssetPath);
        return makeResponse(ResponseCtor, buf, {
          status: 200,
          contentType: spec.mime,
          headers: {
            'Cache-Control': 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      } catch {
        return errorResponse(ResponseCtor, 404, '未找到增强说明图片');
      }
    }

    if (!SAFE_ASSET_ID_RE.test(id)) {
      return errorResponse(ResponseCtor, 400, '非法资源 ID');
    }

    if (kind === 'builtin_wp') {
      if (!BUILTIN_WP_ID_SET.has(id)) {
        return errorResponse(ResponseCtor, 404, '未知内置壁纸 ID');
      }
      const fileName = isThumb ? `${id}-thumb.webp` : `${id}.webp`;
      const wpPath = resolveSafeAssetPath(resolvedPaths.wallpapersDir, fileName);
      if (!wpPath) {
        return errorResponse(ResponseCtor, 403, '非法壁纸路径');
      }
      try {
        const buf = await fs.readFile(wpPath);
        return makeResponse(ResponseCtor, buf, {
          status: 200,
          contentType: 'image/webp',
          headers: {
            'Cache-Control': 'public, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      } catch {
        return errorResponse(ResponseCtor, 404, '壁纸文件不存在');
      }
    }

    if (kind === 'custom_wp') {
      const themes = await store.getThemes();
      const entry = themes.customWallpapers.find((w) => w.id === id);
      if (!entry) {
        return errorResponse(ResponseCtor, 404, '未找到自定义壁纸');
      }

      if (isThumb && entry.thumbFilename) {
        const thumbRes = await readSafeCustomAssetFile(
          resolvedPaths.customWallpapersDir,
          entry.thumbFilename,
        );
        if (thumbRes?.forbidden) {
          return errorResponse(ResponseCtor, 403, '不支持的非位图缩略图扩展名');
        }
        if (thumbRes?.buf) {
          return makeResponse(ResponseCtor, thumbRes.buf, {
            status: 200,
            contentType: thumbRes.mime,
            headers: {
              'Cache-Control': 'private, max-age=3600',
              'X-Content-Type-Options': 'nosniff',
            },
          });
        }
      }

      const fullRes = await readSafeCustomAssetFile(resolvedPaths.customWallpapersDir, entry.filename);
      if (fullRes?.forbidden) {
        return errorResponse(ResponseCtor, 403, '不支持的非位图壁纸扩展名');
      }
      if (!fullRes?.buf) {
        return errorResponse(ResponseCtor, 404, '自定义壁纸文件已丢失');
      }
      return makeResponse(ResponseCtor, fullRes.buf, {
        status: 200,
        contentType: fullRes.mime,
        headers: {
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    return errorResponse(ResponseCtor, 400, '不支持的资源类型');
  });

  const sanitizePublicNotifyConfig = (rawNotify) => {
    const cfg = normalizeNotifyConfig(rawNotify);
    return {
      burnAlertEnabled: cfg.burnAlertEnabled,
      desktopNotifyEnabled: cfg.desktopNotifyEnabled,
      petBubbleAlertEnabled: cfg.petBubbleAlertEnabled,
      webhookEnabled: cfg.webhookEnabled,
      webhookChannel: cfg.webhookChannel,
      webhookUrl: cfg.webhookUrl,
      hasWebhookSecret: Boolean(cfg.webhookSecret),
      burnThresholdK: cfg.burnThresholdK,
      events: { ...cfg.events },
    };
  };

  const resolvedAlertNotifier =
    alertNotifier ||
    createAlertNotifier({
      cacheDbPath: resolvedPaths.cacheDbPath,
      getPrefs: () => store.getPrefs(),
      stateFile: resolvedPaths.pluginDataDir
        ? path.join(resolvedPaths.pluginDataDir, 'alert_dismiss_state.json')
        : '',
    });

  register('GET', '/api/snapshot', async (data = {}) => {
    if (data.force === '1' || data.force === 'true') {
      triggerRescan?.();
    }

    const scope = VALID_SCOPES.has(data.scope) ? data.scope : 'global';
    const range = VALID_RANGES.has(data.range) ? data.range : '30d';
    const requestedCap = Number(data.windowCap);
    const windowCap = ALLOWED_WINDOW_CAPS.has(requestedCap) ? requestedCap : undefined;

    const explicitConvId =
      typeof data.convId === 'string' && data.convId.trim() ? data.convId.trim() : '';
    const rawHostConvId =
      typeof data.hostConvId === 'string' && data.hostConvId.trim() ? data.hostConvId.trim() : '';
    const syncHud = data.syncHud === '1' || data.syncHud === 'true' || data.syncHud === true;

    // Query top-level sessions first so Follow Latest never gets hijacked by subagent/swarm sessions
    const sessionsHub = await querySessionsHub(resolvedPaths.summariesDbPath, store, {});
    const hasTopLevelCatalog =
      Array.isArray(sessionsHub?.allSelectable) && sessionsHub.allSelectable.length > 0;
    const topLevelConvIds = (sessionsHub?.allSelectable || []).map((s) => s.id).filter(Boolean);
    const topLevelIdSet = new Set(topLevelConvIds);

    let viewedConvId = '';
    if (!explicitConvId) {
      if (rawHostConvId && topLevelIdSet.has(rawHostConvId)) {
        // Visible sidecar webview's own host conversation UUID is real-time ground truth for this pane;
        // ONLY foreground events (syncHud=1 on mount/focus/hover) update the shared composer HUD,
        // preventing hidden per-conversation background iframes from fighting over hud_telemetry.json!
        viewedConvId = rawHostConvId;
        if (syncHud) {
          hud.setActiveHostConv?.(rawHostConvId);
        }
      } else {
        const viewedInfo = await resolveViewedConvInfo(resolvedPaths, sessionsHub);
        viewedConvId =
          typeof hud.resolveActiveConv === 'function'
            ? hud.resolveActiveConv(topLevelIdSet, viewedInfo)
            : viewedInfo.convId || '';
      }
    }
    const isNewConv = viewedConvId === '__new_conversation__';
    const followConvId = pickFollowLatestTopLevelConvId(sessionsHub, viewedConvId);

    const targetConvId = explicitConvId || followConvId || '';
    const isExplicitConvId = Boolean(explicitConvId);

    const telemetry = await queryTelemetrySnapshot(resolvedPaths.cacheDbPath, store, resolvedPaths, {
      convId: isNewConv ? '__new_conversation__' : targetConvId,
      isExplicitConvId: isExplicitConvId || Boolean(viewedConvId),
      followLatest: !isExplicitConvId && !viewedConvId,
      topLevelConvIds: hasTopLevelCatalog ? topLevelConvIds : undefined,
      appDataDir: resolvedPaths.appDataDir,
      scope,
      range,
      windowCap,
    });

    const sessionProgress =
      typeof hud.resolveSessionProgress === 'function'
        ? await hud.resolveSessionProgress(sessionsHub)
        : [];

    if (
      !isExplicitConvId &&
      (syncHud || !rawHostConvId || Boolean(rawHostConvId && hud.isActiveHostConv?.(rawHostConvId)))
    ) {
      void hud.writePayload(telemetry, {
        forceEmpty: isNewConv,
        sessionProgress,
        activeSessionCount: Array.isArray(sessionsHub?.active) ? sessionsHub.active.length : 0,
        unreadSessionCount: Array.isArray(sessionsHub?.unread) ? sessionsHub.unread.length : 0,
      });
    }

    const observedModels =
      Array.isArray(telemetry.availableModelsFromLogs) && telemetry.availableModelsFromLogs.length > 0
        ? telemetry.availableModelsFromLogs
        : telemetry.tokenUsage?.models || [];
    const availableModels = await listKnownModels(resolvedPaths, observedModels);

    const activeAlerts = resolvedAlertNotifier.getActiveAlerts();
    const alertSig = activeAlerts.map((a) => a.id).join(',');
    const etag = buildCombinedEtag(
      `${telemetry.etag}|${alertSig}`,
      sessionsHub,
      telemetry.activeConvId,
      sessionProgress,
    );

    if (data.etag && String(data.etag) === etag) {
      return { unchanged: true, etag };
    }

    const snapPrefs = await store.getPrefs().catch(() => null);
    const quotaQueryEnabled = snapPrefs ? snapPrefs.quotaQueryEnabled !== false : await isQuotaEnabledFn();
    const liteMode = Boolean(snapPrefs?.liteMode);

    return {
      unchanged: false,
      etag,
      followLatest: !isExplicitConvId,
      activeConvId: telemetry.activeConvId,
      contextPie: telemetry.contextPie,
      tokenUsage: telemetry.tokenUsage,
      sessionsHub,
      sessionProgress,
      runtimeTelemetry: telemetry.runtimeTelemetry,
      activeAlerts,
      quotaQueryEnabled,
      liteMode,
      quota: quotaQueryEnabled ? (hud.getQuotaSnapshot?.() || null) : null,
      availableModels,
    };
  });

  register('GET', '/api/telemetry/requests', async (data = {}) => {
    const scope = VALID_SCOPES.has(data.scope) ? data.scope : 'current';
    const range = VALID_RANGES.has(data.range) ? data.range : 'today';
    const model = typeof data.model === 'string' ? data.model.trim().slice(0, 128) : '';
    const status = ['all', 'ok', 'error', 'cache_drop'].includes(data.status) ? data.status : 'all';
    const limit = Number(data.limit) || 80;
    const offset = Number(data.offset) || 0;

    const explicitConvId =
      typeof data.convId === 'string' && data.convId.trim() ? data.convId.trim() : '';
    const rawHostConvId =
      typeof data.hostConvId === 'string' && data.hostConvId.trim() ? data.hostConvId.trim() : '';

    const sessionsHub = await querySessionsHub(resolvedPaths.summariesDbPath, store, {});
    const convTitleMap = new Map();
    const indexSessions = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const s of arr) {
        if (!s?.id) continue;
        const prev = convTitleMap.get(s.id);
        convTitleMap.set(s.id, {
          title: s.title || prev?.title || '',
          workspace: s.workspace || prev?.workspace || '',
        });
      }
    };
    indexSessions(sessionsHub?.allSelectable);
    indexSessions(sessionsHub?.recent);
    indexSessions(sessionsHub?.favorites);
    indexSessions(sessionsHub?.unread);
    indexSessions(sessionsHub?.active);

    let resolvedConvId = explicitConvId;
    if (scope === 'current' && !resolvedConvId) {
      const topLevelConvIds = (sessionsHub?.allSelectable || []).map((s) => s.id).filter(Boolean);
      const topLevelIdSet = new Set(topLevelConvIds);
      let viewedConvId = '';
      if (rawHostConvId && topLevelIdSet.has(rawHostConvId)) {
        viewedConvId = rawHostConvId;
      } else {
        const viewedInfo = await resolveViewedConvInfo(resolvedPaths, sessionsHub);
        viewedConvId =
          typeof hud.resolveActiveConv === 'function'
            ? hud.resolveActiveConv(topLevelIdSet, viewedInfo)
            : viewedInfo.convId || '';
      }
      resolvedConvId =
        viewedConvId === '__new_conversation__'
          ? '__new_conversation__'
          : pickFollowLatestTopLevelConvId(sessionsHub, viewedConvId) || '';
    }

    return queryRequestLogs(resolvedPaths.cacheDbPath, {
      scope,
      range,
      convId: resolvedConvId,
      model,
      status,
      limit,
      offset,
      convTitleMap,
    });
  });

  register('GET', '/api/telemetry/heatmap', async (data = {}) => {
    const weeks = Math.max(4, Math.min(53, Math.trunc(Number(data.weeks) || 53)));
    const model = typeof data.model === 'string' ? data.model.trim().slice(0, 128) : '';
    return queryUsageHeatmap(resolvedPaths.cacheDbPath, { weeks, model });
  });

  register('GET', '/api/telemetry/hotspots', async (data = {}) => {
    const convId = typeof data.convId === 'string' ? data.convId.trim() : '';
    const limit = Math.max(1, Math.min(10, Math.trunc(Number(data.limit) || 5)));
    return queryContextHotspots(resolvedPaths.cacheDbPath, {
      convId,
      appDataDir: resolvedPaths.appDataDir,
      limit,
    });
  });

  register('GET', '/api/usage/export', async (data = {}) => {
    const mode = data.mode === 'summary' ? 'summary' : 'requests';
    const scope = VALID_SCOPES.has(data.scope) ? data.scope : 'current';
    const range = VALID_RANGES.has(data.range) ? data.range : 'today';
    const model = typeof data.model === 'string' ? data.model.trim().slice(0, 128) : '';
    const status = ['all', 'ok', 'error', 'cache_drop'].includes(data.status) ? data.status : 'all';
    const convId = typeof data.convId === 'string' ? data.convId.trim() : '';
    const sessionsHub = await querySessionsHub(resolvedPaths.summariesDbPath, store, {});
    const convTitleMap = new Map();
    for (const arr of [sessionsHub?.allSelectable, sessionsHub?.recent, sessionsHub?.favorites, sessionsHub?.unread, sessionsHub?.active]) {
      if (!Array.isArray(arr)) continue;
      for (const s of arr) {
        if (!s?.id) continue;
        convTitleMap.set(s.id, { title: s.title || '', workspace: s.workspace || '' });
      }
    }
    const result = await buildUsageExportCsv(resolvedPaths.cacheDbPath, {
      mode,
      scope,
      range,
      convId,
      model,
      status,
      convTitleMap,
    });
    return { ok: true, ...result };
  });

  register('GET', '/api/sessions/search', async (data = {}) => {
    const query = typeof data.q === 'string' ? data.q.trim().slice(0, 256) : typeof data.query === 'string' ? data.query.trim().slice(0, 256) : '';
    const scope = ['all', 'commands', 'code', 'qa', 'tools'].includes(data.scope) ? data.scope : 'all';
    const regex = data.regex === '1' || data.regex === 'true' || data.regex === true;
    const caseSensitive = data.caseSensitive === '1' || data.caseSensitive === 'true' || data.caseSensitive === true;
    const convId = typeof data.convId === 'string' ? data.convId.trim().slice(0, 128) : '';
    const limit = Math.max(5, Math.min(80, Math.trunc(Number(data.limit) || 40)));
    const maxPerConv = Math.max(1, Math.min(12, Math.trunc(Number(data.maxPerConv) || 6)));

    const sessionsHub = await querySessionsHub(resolvedPaths.summariesDbPath, store, {});
    const convMetaMap = new Map();
    const indexSessions = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const s of arr) {
        if (!s?.id) continue;
        const prev = convMetaMap.get(s.id);
        convMetaMap.set(s.id, {
          title: s.title || prev?.title || '',
          workspace: s.workspace || prev?.workspace || '',
        });
      }
    };
    indexSessions(sessionsHub?.allSelectable);
    indexSessions(sessionsHub?.recent);
    indexSessions(sessionsHub?.favorites);
    indexSessions(sessionsHub?.unread);
    indexSessions(sessionsHub?.active);

    return searchLocalSessions({
      appDataDir: resolvedPaths.appDataDir,
      summariesDbPath: resolvedPaths.summariesDbPath,
      query,
      target: convId,
      scope,
      regex,
      caseSensitive,
      limit,
      maxPerConv,
      maxTotalHits: 120,
      convMetaMap,
    });
  });

  const lastLiveQuotaByAccount = new Map();

  register('GET', '/api/quota', async (data = {}) => {
    const prefs = await store.getPrefs().catch(() => ({}));
    const enabled = await isQuotaEnabledFn();
    if (!enabled) {
      return {
        ok: false,
        disabled: true,
        available: false,
        stale: false,
        source: 'disabled',
        code: 'quota_disabled',
        error: '已在「其他」页关闭额度查看与查询',
        fetchedAtMs: Date.now(),
        groups: [],
      };
    }
    const force = data.force === '1' || data.force === 'true' || data.force === true;
    const refreshTier =
      data.refreshTier === '1' || data.refreshTier === 'true' || data.refreshTier === true;
    const summary = await quota.getQuotaSummary({ force, refreshTier });
    if (
      summary?.ok &&
      !summary.disabled &&
      Array.isArray(summary.groups) &&
      summary.groups.length > 0
    ) {
      hud.setQuotaSummary?.(summary);
      if (!getAntiBanPolicy(prefs).blockAccounts) {
        void accounts.syncActiveAccountQuotaFromLive(summary).catch(() => {});
      }
      const burnNowMs = Math.max(Date.now(), Number(summary.fetchedAtMs) || 0);
      const burnStats = queryQuotaPoolBurnStats(resolvedPaths.cacheDbPath, burnNowMs, { includeStepRows: true });
      const enriched = buildDetailedQuotaPools(summary, burnStats);
      const cachedEmail =
        summary.source === 'official_local_ls' && typeof quota.getCachedUserEmail === 'function'
          ? String(quota.getCachedUserEmail() || '').trim()
          : '';
      const effectiveSummary =
        !summary.userEmail && !summary.email && cachedEmail
          ? { ...summary, userEmail: cachedEmail }
          : summary;
      const acctId = normalizeAccountId(effectiveSummary.userEmail || effectiveSummary.email || '');
      if (acctId) {
        const prevCached = lastLiveQuotaByAccount.get(acctId);
        const prevTs = Number(prevCached?.summary?.fetchedAtMs || 0);
        const nextTs = Number(effectiveSummary.fetchedAtMs || 0);
        if (!prevCached || nextTs >= prevTs) {
          lastLiveQuotaByAccount.set(acctId, {
            summary: effectiveSummary,
            detailedPools: enriched.detailedPools,
          });
        }
        if (lastLiveQuotaByAccount.size > 16) {
          const oldest = lastLiveQuotaByAccount.keys().next().value;
          if (oldest) lastLiveQuotaByAccount.delete(oldest);
        }
      }
      const tracked = familyTracker.observeAndEnrich(effectiveSummary, enriched.detailedPools, null, {
        prefetchedWork: burnStats,
      });
      return {
        ...summary,
        groups: enriched.groups,
        detailedPools: tracked.detailedPools,
        familyQuota: tracked.familyQuota,
      };
    }
    return summary;
  });

  const ANTI_BAN_LEVEL_LABELS = {
    off: '关闭',
    high: '仅禁高危',
    medium: '禁中高危',
    strict: '极致防封',
  };

  const antiBanBlock = (featureLabel, policy = null) => {
    const level = policy?.level || 'strict';
    const levelLabel = ANTI_BAN_LEVEL_LABELS[level] || '防护中';
    return errorResponse(
      ResponseCtor,
      403,
      `防封模式（${levelLabel}）已禁止${featureLabel}（可在「其他」页调低风险级别或关闭）`,
      { blockedByAntiBan: true, antiBanLevel: level },
    );
  };

  register('POST', '/api/preferences/anti-ban', async (data = {}) => {
    let nextLevel = 'off';
    const rawLevel = data.level !== undefined ? data.level : data.antiBanLevel;
    if (typeof rawLevel === 'string' && rawLevel.trim()) {
      const cleaned = rawLevel.trim().toLowerCase();
      if (!ANTI_BAN_LEVELS.includes(cleaned)) {
        return errorResponse(ResponseCtor, 400, '不支持的防封风险级别，仅支持 off / high / medium / strict');
      }
      nextLevel = cleaned;
    } else {
      const rawEnabled = data.enabled !== undefined ? data.enabled : data.antiBanMode;
      const enabled = rawEnabled === true || rawEnabled === 'true' || rawEnabled === 1;
      nextLevel = enabled ? 'strict' : 'off';
    }

    const policy = getAntiBanPolicy(nextLevel);
    const curPrefs = await store.getPrefs();
    const prevLevel = normalizeAntiBanLevel(
      curPrefs.antiBanLevel,
      typeof curPrefs.antiBanMode === 'boolean' ? curPrefs.antiBanMode : undefined,
    );
    const curProxy = normalizeProxyConfig(curPrefs.proxy);
    const curThemes = await store.getThemes();
    const curAccountsInfo = await accounts.listAccounts?.().catch(() => null);
    const curAutoSwitchEnabled = Boolean(curAccountsInfo?.settings?.autoSwitchEnabled);

    const nextProfiles = { ...(curPrefs.antiBanProfiles || {}) };
    if (prevLevel !== policy.level) {
      nextProfiles[prevLevel] = {
        proxyEnabled: Boolean(curProxy.enabled),
        hostThemeMode: curThemes.hostThemeMode,
        hudInjectionMode: curThemes.hudInjectionMode,
        hudAutoReinject: Boolean(curThemes.hudAutoReinject),
        backdropEnabled: Boolean(curThemes.backdropEnabled),
        hudEnabled: curThemes.hudEnabled !== false,
        quotaQueryEnabled: curPrefs.quotaQueryEnabled !== false,
        language: curPrefs.language,
        accountsAutoSwitchEnabled: curAutoSwitchEnabled,
        chatUxBoost: Boolean(curPrefs.boost?.chatUxBoost === true),
        savedAtMs: Date.now(),
      };
    }
    const savedTargetProfile =
      prevLevel !== policy.level && nextProfiles[policy.level] && typeof nextProfiles[policy.level] === 'object'
        ? nextProfiles[policy.level]
        : null;

    const prefsPatch = {
      antiBanLevel: policy.level,
      antiBanMode: policy.enabled,
      antiBanProfiles: nextProfiles,
    };
    if (policy.blockProxy) {
      prefsPatch.proxy = { ...curProxy, enabled: false };
    } else if (typeof savedTargetProfile?.proxyEnabled === 'boolean') {
      prefsPatch.proxy = { ...curProxy, enabled: savedTargetProfile.proxyEnabled };
    }
    if (typeof savedTargetProfile?.quotaQueryEnabled === 'boolean') {
      prefsPatch.quotaQueryEnabled = savedTargetProfile.quotaQueryEnabled;
    }
    if (!policy.blockHostInject && (savedTargetProfile?.language === 'zh-CN' || savedTargetProfile?.language === 'en')) {
      prefsPatch.language = savedTargetProfile.language;
    }
    const curBoostNorm = normalizeBoostConfig(curPrefs.boost);
    if (policy.blockHostInject && curBoostNorm.chatUxBoost) {
      prefsPatch.boost = { ...curBoostNorm, chatUxBoost: false };
    } else if (!policy.blockHostInject && typeof savedTargetProfile?.chatUxBoost === 'boolean') {
      prefsPatch.boost = { ...curBoostNorm, chatUxBoost: savedTargetProfile.chatUxBoost };
    }
    const updatedPrefs = await store.updatePrefs(prefsPatch);

    let themes = curThemes;
    const themePatch = {};
    if (savedTargetProfile) {
      if (typeof savedTargetProfile.backdropEnabled === 'boolean') {
        themePatch.backdropEnabled = savedTargetProfile.backdropEnabled;
      }
      if (typeof savedTargetProfile.hudEnabled === 'boolean') {
        themePatch.hudEnabled = savedTargetProfile.hudEnabled;
      }
      if (!policy.blockHostInject) {
        if (
          savedTargetProfile.hostThemeMode === 'inject' ||
          savedTargetProfile.hostThemeMode === 'cdp' ||
          savedTargetProfile.hostThemeMode === 'backdrop'
        ) {
          themePatch.hostThemeMode = savedTargetProfile.hostThemeMode;
        }
        if (
          savedTargetProfile.hudInjectionMode === 'asar' ||
          savedTargetProfile.hudInjectionMode === 'cdp' ||
          savedTargetProfile.hudInjectionMode === 'uia'
        ) {
          themePatch.hudInjectionMode = savedTargetProfile.hudInjectionMode;
        }
        if (typeof savedTargetProfile.hudAutoReinject === 'boolean') {
          themePatch.hudAutoReinject = savedTargetProfile.hudAutoReinject;
        }
      }
    }
    if (policy.blockHostInject) {
      const candidateHostMode = themePatch.hostThemeMode ?? themes.hostThemeMode;
      const candidateHudMode = themePatch.hudInjectionMode ?? themes.hudInjectionMode;
      themePatch.hudAutoReinject = false;
      if (candidateHostMode === 'inject' || candidateHostMode === 'cdp' || !candidateHostMode) {
        themePatch.hostThemeMode = 'backdrop';
      }
      if (candidateHudMode === 'asar' || candidateHudMode === 'cdp' || !candidateHudMode) {
        themePatch.hudInjectionMode = 'uia';
      }
    }
    if (Object.keys(themePatch).length > 0) {
      themes = await store.saveThemes(themePatch);
    }

    let asarRestore = null;
    let asarInstall = null;
    if (policy.blockActiveQuotaRpc || updatedPrefs.quotaQueryEnabled === false) {
      quota.clearCache?.();
      await hud.clearQuotaSummary?.();
    }
    if (policy.blockAccounts) {
      await accounts.updateAccountSettings?.({ autoSwitchEnabled: false }).catch(() => {});
      await accounts.stopOauthWatch?.().catch(() => {});
      await accounts.cancelDirectBrowserOauth?.().catch(() => {});
    } else if (typeof savedTargetProfile?.accountsAutoSwitchEnabled === 'boolean') {
      await accounts
        .updateAccountSettings?.({ autoSwitchEnabled: savedTargetProfile.accountsAutoSwitchEnabled })
        .catch(() => {});
    }

    const liteMode = Boolean(updatedPrefs.liteMode);
    const themesWithLite = { ...themes, liteMode };
    if (policy.blockHostInject) {
      await stageLiveWallpaperCss(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});
      await cdp
        .sync(themesWithLite, { hostLanguage: 'en', liteMode, antiBanBlockHostInject: true })
        .catch(() => {});
      asarRestore = await restoreStockAsar(resolvedPaths).catch((err) => ({
        ok: false,
        error: err?.message || '还原 app.asar 失败',
      }));
      await hud.refreshFromDb?.({ forceWrite: true }).catch(() => {});
      const bdStatus = await getBackdropStatus(resolvedPaths, themes).catch(() => null);
      if (bdStatus?.canAutoLaunch && bdStatus?.compiled) {
        await controlBackdropCompanion(resolvedPaths, themes, 'sync').catch(() => null);
      }
    } else {
      const restoredProxy = normalizeProxyConfig(updatedPrefs.proxy);
      const wantsNativeAsar = Boolean(
        savedTargetProfile &&
          (themes.hostThemeMode === 'inject' ||
            themes.hudInjectionMode === 'asar' ||
            restoredProxy.enabled),
      );
      const wantsCdpOrNative = Boolean(
        savedTargetProfile &&
          (themes.hostThemeMode === 'inject' ||
            themes.hostThemeMode === 'cdp' ||
            themes.hudInjectionMode === 'asar' ||
            themes.hudInjectionMode === 'cdp'),
      );
      if (savedTargetProfile) {
        const stageFn = hudInjectorModule?.stageLiveHudAssets || stageLiveHudAssets;
        await stageFn(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});
      }
      if (wantsNativeAsar) {
        asarInstall = await installNativeHud(resolvedPaths, { liteMode, themes: themesWithLite }).catch((err) => ({
          ok: false,
          error: err?.message || '恢复 app.asar 补丁失败',
        }));
      }
      if (wantsCdpOrNative) {
        await cdp
          .sync(themesWithLite, { hostLanguage: updatedPrefs.language, liteMode })
          .catch(() => {});
      }
      if (savedTargetProfile || policy.blockActiveQuotaRpc) {
        await hud.refreshFromDb?.({ forceWrite: true }).catch(() => {});
      }
      if (savedTargetProfile) {
        const bdStatus = await getBackdropStatus(resolvedPaths, themes).catch(() => null);
        if (bdStatus?.canAutoLaunch && bdStatus?.compiled) {
          await controlBackdropCompanion(resolvedPaths, themes, 'sync').catch(() => null);
        }
      }
    }

    const nativeHud =
      asarRestore?.status ||
      asarInstall?.status ||
      (await inspectNativeHudState(resolvedPaths).catch(() => null));
    const quotaQueryEnabled = updatedPrefs.quotaQueryEnabled !== false;
    const quotaCompliance =
      typeof quota.getComplianceStatus === 'function'
        ? quota.getComplianceStatus({
            enabled: quotaQueryEnabled,
            antiBanMode: policy.enabled,
            antiBanLevel: policy.level,
            passiveOnly: policy.blockActiveQuotaRpc,
          })
        : {
            quotaQueryEnabled,
            antiBanMode: policy.enabled,
            antiBanLevel: policy.level,
            passiveOnly: policy.blockActiveQuotaRpc,
            activeSource: policy.blockActiveQuotaRpc
              ? 'anti_ban_passive'
              : quotaQueryEnabled
                ? 'official_local_ls'
                : 'disabled',
            directCloudCodeBlocked: true,
            statusLine: inspectOfficialStatusLine(resolvedPaths),
          };
    const proxy = normalizeProxyConfig(updatedPrefs.proxy);
    const proxyStatus = inspectProxyRuntimeStatus(
      proxy,
      nativeHud?.heartbeat || readNativeHudHeartbeat(resolvedPaths),
      { fresh: true, asarState: nativeHud?.state || '' },
    );

    return {
      ok: true,
      antiBanMode: policy.enabled,
      antiBanLevel: policy.level,
      antiBanPolicy: policy,
      restoredProfile: Boolean(savedTargetProfile),
      boost: {
        ...normalizeBoostConfig(updatedPrefs.boost),
        ...(policy.blockHostInject ? { chatUxBoost: false } : {}),
      },
      language: updatedPrefs.language,
      quotaQueryEnabled,
      quotaCompliance,
      proxy,
      proxyStatus,
      themeState: {
        ...themes,
        hostThemeSynced: false,
      },
      nativeHud,
      asarRestore,
      asarInstall,
    };
  });

  register('POST', '/api/preferences/quota-query', async (data = {}) => {
    const enabled = data.enabled !== false;
    const policy = await getAntiBanPolicyFn();
    if (enabled && policy.blockActiveQuotaRpc) {
      return antiBanBlock('主动额度 RPC 查询', policy);
    }
    const updatedPrefs = await store.updatePrefs({ quotaQueryEnabled: enabled });
    if (!enabled) {
      quota.clearCache?.();
      await hud.clearQuotaSummary?.();
    } else {
      await hud.refreshFromDb?.();
    }
    const quotaCompliance =
      typeof quota.getComplianceStatus === 'function'
        ? quota.getComplianceStatus({ enabled: updatedPrefs.quotaQueryEnabled !== false })
        : {
            quotaQueryEnabled: updatedPrefs.quotaQueryEnabled !== false,
            activeSource: updatedPrefs.quotaQueryEnabled !== false ? 'official_local_ls' : 'disabled',
            directCloudCodeBlocked: true,
            statusLine: inspectOfficialStatusLine(resolvedPaths),
          };
    return {
      ok: true,
      quotaQueryEnabled: updatedPrefs.quotaQueryEnabled !== false,
      quotaCompliance,
    };
  });

  register('POST', '/api/preferences/lite-mode', async (data = {}) => {
    const rawEnabled = data.enabled !== undefined ? data.enabled : data.liteMode;
    const enabled = rawEnabled === true || rawEnabled === 'true' || rawEnabled === 1;
    const updatedPrefs = await store.updatePrefs({ liteMode: enabled });
    const liteMode = Boolean(updatedPrefs.liteMode);
    const themes = await store.getThemes();
    const themesWithLite = { ...themes, liteMode };
    const stageFn = hudInjectorModule?.stageLiveHudAssets || stageLiveHudAssets;
    await stageFn(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});
    const cdpStatus = await cdp
      .sync(themesWithLite, { hostLanguage: updatedPrefs.language, liteMode })
      .catch(() => cdp.getStatus(themesWithLite));
    void hud.refreshFromDb?.();
    return {
      ok: true,
      liteMode,
      cdp: cdpStatus,
    };
  });

  let pendingDeferredBoost = null;
  let deferredBoostTimer = null;

  async function commitBoostConfig(nextBoost) {
    const curForPolicy = await store.getPrefs();
    const policy = getAntiBanPolicy(curForPolicy);
    const sanitizedBoost = normalizeBoostConfig(nextBoost);
    if (policy.blockHostInject) {
      for (const k of HOST_INJECT_BOOST_KEYS) {
        sanitizedBoost[k] = false;
      }
    }
    const updatedPrefs = await store.updatePrefs({ boost: sanitizedBoost });
    const [rulesRes, hooksRes] = await Promise.all([
      syncBoostRules(resolvedPaths, updatedPrefs.boost).catch(() => ({
        ok: false,
        tokens: 0,
      })),
      syncBoostHooks(resolvedPaths, updatedPrefs.boost).catch(() => ({
        ok: false,
        enabled: false,
      })),
    ]);
    quotaAutoResume?.onConfigChanged?.(updatedPrefs.boost);
    void hud.refreshFromDb?.({ forceWrite: true }).catch(() => {});
    return {
      ok: true,
      boost: updatedPrefs.boost,
      rulesSynced: Boolean(rulesRes?.ok),
      rulesUnchanged: Boolean(rulesRes?.unchanged),
      rulesTokens: Number(rulesRes?.tokens || 0),
      hooksSynced: Boolean(hooksRes?.ok),
      pendingBoost: null,
    };
  }

  function clearDeferredBoostTimer() {
    if (deferredBoostTimer) {
      clearInterval(deferredBoostTimer);
      deferredBoostTimer = null;
    }
  }

  function ensureDeferredBoostTimer() {
    if (deferredBoostTimer) return;
    deferredBoostTimer = setInterval(async () => {
      if (!pendingDeferredBoost) {
        clearDeferredBoostTimer();
        return;
      }
      const heavy = detectActiveHeavySession(resolvedPaths.cacheDbPath);
      if (heavy.active) return;
      const toApply = pendingDeferredBoost.boost;
      pendingDeferredBoost = null;
      clearDeferredBoostTimer();
      try {
        await commitBoostConfig(toApply);
      } catch {
        // Non-fatal deferred commit error
      }
    }, 25_000);
    deferredBoostTimer.unref?.();
  }

  register('GET', '/api/boost/cache-guard', async () => {
    const activeHeavySession = detectActiveHeavySession(resolvedPaths.cacheDbPath);
    if (pendingDeferredBoost && !activeHeavySession.active) {
      const toApply = pendingDeferredBoost.boost;
      pendingDeferredBoost = null;
      clearDeferredBoostTimer();
      await commitBoostConfig(toApply).catch(() => {});
    }
    return {
      ok: true,
      activeHeavySession,
      pendingBoost: pendingDeferredBoost,
    };
  });

  register('POST', '/api/preferences/boost', async (data = {}) => {
    const current = await store.getPrefs();
    if (data.cancelDeferred === true) {
      pendingDeferredBoost = null;
      clearDeferredBoostTimer();
      return {
        ok: true,
        deferred: false,
        cancelled: true,
        boost: normalizeBoostConfig(current.boost),
        pendingBoost: null,
      };
    }
    if (data.flushDeferred === true) {
      const queued = pendingDeferredBoost?.boost || null;
      pendingDeferredBoost = null;
      clearDeferredBoostTimer();
      if (!queued) {
        return {
          ok: true,
          flushed: false,
          boost: normalizeBoostConfig(current.boost),
          pendingBoost: null,
        };
      }
      const committed = await commitBoostConfig(queued);
      return { ...committed, flushed: true };
    }

    const boostPolicy = getAntiBanPolicy(current);
    const baseBoost =
      data.defer === true && pendingDeferredBoost?.boost
        ? normalizeBoostConfig(pendingDeferredBoost.boost)
        : normalizeBoostConfig(current.boost);
    let patch;
    if (typeof data.all === 'boolean') {
      patch = {};
      for (const k of BOOST_KEYS) {
        patch[k] = boostPolicy.blockHostInject && HOST_INJECT_BOOST_KEYS.includes(k) ? false : data.all;
      }
    } else {
      const src = data.boost && typeof data.boost === 'object' ? data.boost : data;
      if (boostPolicy.blockHostInject && HOST_INJECT_BOOST_KEYS.some((k) => src[k] === true)) {
        return antiBanBlock('对话快捷交互（宿主 DOM 注入）', boostPolicy);
      }
      patch = { ...baseBoost };
      for (const k of BOOST_KEYS) {
        if (typeof src[k] === 'boolean') {
          patch[k] = src[k];
        }
      }
    }

    if (data.defer === true) {
      const activeHeavySession = detectActiveHeavySession(resolvedPaths.cacheDbPath);
      pendingDeferredBoost = {
        boost: patch,
        queuedAtMs: Date.now(),
        convId: activeHeavySession.convId || '',
        contextTokens: activeHeavySession.contextTokens || 0,
      };
      ensureDeferredBoostTimer();
      return {
        ok: true,
        deferred: true,
        boost: normalizeBoostConfig(current.boost),
        pendingBoost: pendingDeferredBoost,
        activeHeavySession,
      };
    }

    pendingDeferredBoost = null;
    clearDeferredBoostTimer();
    return commitBoostConfig(patch);
  });

  register('GET', '/api/boost/audit-status', async () => {
    const pluginsRoot = resolvedPaths.geminiConfigDir
      ? path.join(resolvedPaths.geminiConfigDir, 'plugins')
      : undefined;
    return inspectAuditTelemetry({
      lsLogPath: resolvedPaths.lsLogPath,
      pluginsRoot,
    });
  });

  register('GET', '/api/boost/quota-resume-status', async () => {
    const prefs = await store.getPrefs();
    const st = quotaAutoResume?.getStatus?.() || {
      ok: true,
      pendingCount: 0,
      nextWakeAtMs: 0,
      nextWakeInMs: 0,
      pending: [],
      resumedTotal: 0,
      supersededTotal: 0,
      lastResumed: null,
    };
    return {
      ...st,
      enabled: Boolean(prefs?.boost?.quotaAutoResume),
    };
  });

  register('GET', '/api/boost/danger-guard-status', async () => {
    const prefs = await store.getPrefs();
    return readDangerGuardStatus({
      eventsFile: resolvedPaths.dangerGuardEventsFile,
      hooksFile: resolvedPaths.hooksFile,
      enabled: Boolean(prefs?.boost?.dangerGuard),
    });
  });

  register('GET', '/api/boost/session-handoff-status', async () => {
    const prefs = await store.getPrefs();
    return readSessionHandoffStatus({
      eventsFile: resolvedPaths.sessionHandoffEventsFile,
      hooksFile: resolvedPaths.hooksFile,
      enabled: Boolean(prefs?.boost?.sessionHandoff),
    });
  });

  register('GET', '/api/boost/sandbox-memory-status', async () => {
    const prefs = await store.getPrefs();
    return readSandboxMemoryStatus({
      memoryFile: resolvedPaths.sandboxMemoryFile,
      hooksFile: resolvedPaths.hooksFile,
      enabled: Boolean(prefs?.boost?.sandboxMemory),
    });
  });

  register('POST', '/api/boost/sandbox-memory-clear', async () => {
    return clearSandboxMemoryFile(resolvedPaths.sandboxMemoryFile);
  });

  register('GET', '/api/boost/nested-rules-status', async () => {
    const prefs = await store.getPrefs();
    return readNestedRulesStatus({
      stateFile: resolvedPaths.nestedRulesStateFile,
      hooksFile: resolvedPaths.hooksFile,
      enabled: Boolean(prefs?.boost?.nestedRules),
    });
  });

  register('GET', '/api/boost/shell-snapshot-status', async () => {
    const prefs = await store.getPrefs();
    let hookEnabledInFile = false;
    try {
      if (resolvedPaths.hooksFile && fsSync.existsSync(resolvedPaths.hooksFile)) {
        const parsed = JSON.parse(fsSync.readFileSync(resolvedPaths.hooksFile, 'utf8'));
        hookEnabledInFile = Boolean(parsed?.['agy-shell-snapshot'] && parsed['agy-shell-snapshot'].enabled !== false);
      }
    } catch {
      hookEnabledInFile = false;
    }
    return readShellSnapshotStatus(resolvedPaths, {
      enabled: Boolean(prefs?.boost?.shellSnapshot),
      hookEnabledInFile,
    });
  });

  register('POST', '/api/boost/shell-snapshot-clear', async () => {
    return clearShellSnapshots(resolvedPaths);
  });

  register('GET', '/api/boost/output-slim-status', async () => {
    const prefs = await store.getPrefs();
    return readOutputSlimStatus({
      statsFile: resolvedPaths.outputSlimStatsFile,
      hooksFile: resolvedPaths.hooksFile,
      enabled: Boolean(prefs?.boost?.contextOpt),
    });
  });

  register('GET', '/api/boost/code-discipline-status', async () => {
    const prefs = await store.getPrefs();
    return readCodeDisciplineStatus({
      stateFile: resolvedPaths.codeDisciplineStateFile,
      hooksFile: resolvedPaths.hooksFile,
      enabled: Boolean(prefs?.boost?.codeDiscipline),
    });
  });

  register('POST', '/api/boost/code-discipline-clear', async () => {
    return clearCodeDisciplineStateFile(resolvedPaths.codeDisciplineStateFile);
  });

  register('GET', '/api/shell-snapshots', async (data = {}) => {
    const convId = typeof data.convId === 'string' ? data.convId.trim() : '';
    const limit = Math.max(1, Math.min(80, Math.trunc(Number(data.limit) || 40)));
    return {
      ok: true,
      items: listShellSnapshots(resolvedPaths, { convId, limit }),
    };
  });

  register('GET', '/api/shell-snapshots/diff', async (data = {}) => {
    const id = typeof data.id === 'string' ? data.id.trim() : '';
    if (!id) return errorResponse(ResponseCtor, 400, '缺少快照 ID');
    return diffShellSnapshot(resolvedPaths, id);
  });

  register('POST', '/api/shell-snapshots/rollback', async (data = {}) => {
    const id = typeof data.id === 'string' ? data.id.trim() : '';
    if (!id) return errorResponse(ResponseCtor, 400, '缺少快照 ID');
    return rollbackShellSnapshot(resolvedPaths, id);
  });

  register('GET', '/api/alerts/active', async () => {
    return {
      ok: true,
      alerts: resolvedAlertNotifier.getActiveAlerts(),
      lastWebhookStatus: resolvedAlertNotifier.getLastWebhookStatus(),
    };
  });

  register('POST', '/api/alerts/dismiss', async (data = {}) => {
    const id = typeof data.id === 'string' ? data.id.trim() : '';
    const dedupeKey = typeof data.dedupeKey === 'string' ? data.dedupeKey.trim() : '';
    return resolvedAlertNotifier.dismissAlert(id, { dedupeKey });
  });

  register('GET', '/api/preferences/notify', async () => {
    const prefs = await store.getPrefs();
    return {
      ok: true,
      notify: sanitizePublicNotifyConfig(prefs.notify),
      lastWebhookStatus: resolvedAlertNotifier.getLastWebhookStatus(),
    };
  });

  register('POST', '/api/preferences/notify', async (data = {}) => {
    const src = data.notify && typeof data.notify === 'object' ? data.notify : data;
    if (src.webhookEnabled === true || (typeof src.webhookUrl === 'string' && src.webhookUrl.trim())) {
      const candidateUrl =
        typeof src.webhookUrl === 'string'
          ? src.webhookUrl.trim()
          : (await store.getPrefs())?.notify?.webhookUrl || '';
      if (src.webhookEnabled === true || candidateUrl) {
        const check = validateWebhookUrl(candidateUrl);
        if (!check.ok) {
          return errorResponse(ResponseCtor, 400, check.error);
        }
      }
    }
    const updated = await store.updatePrefs({ notify: src });
    if (updated?.notify?.burnAlertEnabled === false) {
      resolvedAlertNotifier.dismissAlert('');
    }
    return {
      ok: true,
      notify: sanitizePublicNotifyConfig(updated.notify),
    };
  });

  register('POST', '/api/notify/test', async (data = {}) => {
    const src = data.notify && typeof data.notify === 'object' ? data.notify : data;
    const override =
      src && (src.webhookUrl || src.webhookChannel || src.webhookSecret)
        ? {
            ...(typeof src.webhookChannel === 'string' ? { webhookChannel: src.webhookChannel } : {}),
            ...(typeof src.webhookUrl === 'string' ? { webhookUrl: src.webhookUrl } : {}),
            ...(typeof src.webhookSecret === 'string' && src.webhookSecret.trim()
              ? { webhookSecret: src.webhookSecret.trim() }
              : {}),
          }
        : null;
    try {
      const res = await resolvedAlertNotifier.sendTestWebhook(override);
      return res;
    } catch (err) {
      return errorResponse(ResponseCtor, 400, String(err?.message || err || '发送测试推送失败'));
    }
  });

  register('GET', '/api/plugins/audit', async () => {
    const pluginsDir = resolvedPaths.geminiConfigDir
      ? path.join(resolvedPaths.geminiConfigDir, 'plugins')
      : undefined;
    return auditInstalledPlugins({
      pluginsDir,
      appDataDir: resolvedPaths.appDataDir,
    });
  });

  register('POST', '/api/preferences/proxy', async (data = {}) => {
    const current = await store.getPrefs();
    const curProxy = normalizeProxyConfig(current.proxy);
    const src = data.proxy && typeof data.proxy === 'object' ? data.proxy : data;
    const requestedEnabled = typeof src.enabled === 'boolean' ? src.enabled : curProxy.enabled;
    const proxyPolicy = getAntiBanPolicy(current);
    if (proxyPolicy.blockProxy && requestedEnabled !== false) {
      return antiBanBlock('免 TUN 独立代理注入', proxyPolicy);
    }

    let nextUrl = curProxy.url;
    if (src.url !== undefined) {
      const check = normalizeProxyUrl(src.url);
      if (!check.ok) {
        return errorResponse(ResponseCtor, 400, check.error || '代理地址格式无效');
      }
      nextUrl = check.url;
    }

    const nextEnabled = typeof src.enabled === 'boolean' ? src.enabled : curProxy.enabled;
    const nextForceHttp1 = typeof src.forceHttp1 === 'boolean' ? src.forceHttp1 : curProxy.forceHttp1;
    const nextBypass = src.bypass !== undefined ? normalizeProxyBypass(src.bypass) : curProxy.bypass;

    const updatedPrefs = await store.updatePrefs({
      proxy: {
        enabled: nextEnabled,
        mode: nextUrl ? 'custom' : 'auto',
        url: nextUrl,
        bypass: nextBypass,
        forceHttp1: nextForceHttp1,
      },
    });

    let nativeHud = await inspectNativeHudState(resolvedPaths).catch(() => null);
    if (
      updatedPrefs.proxy?.enabled &&
      nativeHud &&
      nativeHud.supported &&
      nativeHud.asarExists &&
      (nativeHud.state === 'stock' || nativeHud.state === 'outdated')
    ) {
      const themes = await store.getThemes().catch(() => ({}));
      if (themes.hudAutoReinject !== false) {
        const liteMode = Boolean(updatedPrefs.liteMode);
        const inst = await installNativeHud(resolvedPaths, {
          liteMode,
          themes: { ...themes, liteMode },
        }).catch(() => null);
        if (inst?.status) {
          nativeHud = inst.status;
        }
      }
    }

    const proxyStatus = inspectProxyRuntimeStatus(
      updatedPrefs.proxy,
      nativeHud?.heartbeat || readNativeHudHeartbeat(resolvedPaths),
      { fresh: true, asarState: nativeHud?.state || '' },
    );

    return {
      ok: true,
      proxy: updatedPrefs.proxy,
      proxyStatus,
    };
  });

  register('POST', '/api/proxy/test', async (data = {}) => {
    const proxyPolicy = await getAntiBanPolicyFn();
    if (proxyPolicy.blockProxy) {
      return antiBanBlock('独立代理测速', proxyPolicy);
    }
    const rawUrl = typeof data.url === 'string' ? data.url.trim() : '';
    let targetUrl = '';
    if (rawUrl) {
      const check = normalizeProxyUrl(rawUrl);
      if (!check.ok) {
        return errorResponse(ResponseCtor, 400, check.error || '代理地址格式无效');
      }
      targetUrl = check.url;
    } else {
      const prefs = await store.getPrefs();
      const effective = resolveEffectiveProxySpec(
        { ...normalizeProxyConfig(prefs.proxy), enabled: true },
        { fresh: true },
      );
      targetUrl = effective.url;
    }

    if (!targetUrl) {
      return {
        ok: false,
        reachable: false,
        tunnelOk: false,
        latencyMs: 0,
        url: '',
        error: '未填自定义地址且未检测到已开启的系统代理（当前为直连）',
      };
    }

    const timeoutMs = Number.isFinite(Number(data.timeoutMs)) ? Number(data.timeoutMs) : 4500;
    const targetHost =
      typeof data.targetHost === 'string' && data.targetHost.trim()
        ? data.targetHost.trim().slice(0, 160)
        : undefined;
    const targetPort =
      Number.isInteger(Number(data.targetPort)) && Number(data.targetPort) >= 1 && Number(data.targetPort) <= 65535
        ? Number(data.targetPort)
        : undefined;

    return probeProxyConnectivity(targetUrl, {
      timeoutMs,
      ...(targetHost ? { targetHost } : {}),
      ...(targetPort ? { targetPort } : {}),
    });
  });

  // =========================================================================
  // Gemini Network Optimizer & 3-Round Diagnostics (follow / auto node mode)
  // =========================================================================
  const geminiBaselineFile = resolvedPaths.pluginDataDir
    ? path.join(resolvedPaths.pluginDataDir, 'gemini_net_baseline.json')
    : '';
  let lastGeminiCheckup = null;
  let lastPinnedSwitchAtMs = 0;
  let lastPinnedNode = '';
  let lastPinnedGroup = '';

  register('GET', '/api/network/gemini/status', async () => {
    const prefs = await store.getPrefs();
    const netCfg = normalizeGeminiNetConfig(prefs.geminiNet);
    const baseline = await readSavedBaseline(geminiBaselineFile);
    const comparison = compareCheckupWithBaseline(lastGeminiCheckup, baseline);
    return {
      ok: true,
      config: sanitizePublicGeminiNetConfig(netCfg),
      warmStatus: geminiWarmKeeper?.getStatus?.() || { active: false, connected: false, lastPingMs: null, pingCount: 0 },
      lastCheckup: lastGeminiCheckup,
      baseline,
      comparison,
      pinState: {
        lastPinnedAtMs: lastPinnedSwitchAtMs,
        lastPinnedNode,
        lastPinnedGroup,
      },
      mihomoOverride: buildMihomoSplitOverride({ groupName: netCfg.clashGroupName || 'AGY-Gemini' }),
    };
  });

  register('POST', '/api/network/gemini/config', async (data = {}) => {
    const src = data && typeof data === 'object' ? data : {};
    const patch = {};
    if (src.nodeMode === 'follow' || src.nodeMode === 'auto') patch.nodeMode = src.nodeMode;
    if (typeof src.disableQuic === 'boolean') patch.disableQuic = src.disableQuic;
    if (typeof src.warmKeepAlive === 'boolean') patch.warmKeepAlive = src.warmKeepAlive;
    if (src.warmIntervalSec !== undefined) patch.warmIntervalSec = Number(src.warmIntervalSec);
    if (typeof src.clashControllerUrl === 'string') patch.clashControllerUrl = src.clashControllerUrl;
    if (src.clearClashSecret === true) {
      patch.clearClashSecret = true;
    } else if (typeof src.clashSecret === 'string' && src.clashSecret.trim()) {
      patch.clashSecret = src.clashSecret.trim();
    }
    if (typeof src.clashGroupName === 'string') patch.clashGroupName = src.clashGroupName;
    if (src.pinCooldownMin !== undefined) patch.pinCooldownMin = Number(src.pinCooldownMin);

    const updatedPrefs = await store.updatePrefs({ geminiNet: patch });
    const netCfg = normalizeGeminiNetConfig(updatedPrefs.geminiNet);

    if (geminiWarmKeeper) {
      if (netCfg.warmKeepAlive) {
        geminiWarmKeeper.start({ intervalSec: netCfg.warmIntervalSec });
      } else {
        geminiWarmKeeper.stop();
      }
    }

    return {
      ok: true,
      config: sanitizePublicGeminiNetConfig(netCfg),
      warmStatus: geminiWarmKeeper?.getStatus?.() || { active: false, connected: false, lastPingMs: null, pingCount: 0 },
      mihomoOverride: buildMihomoSplitOverride({ groupName: netCfg.clashGroupName || 'AGY-Gemini' }),
    };
  });

  register('POST', '/api/network/gemini/checkup', async (data = {}) => {
    const prefs = await store.getPrefs();
    const netCfg = normalizeGeminiNetConfig(prefs.geminiNet);
    const proxyCfg = normalizeProxyConfig(prefs.proxy);
    const rounds = Number.isInteger(Number(data?.rounds))
      ? Math.max(2, Math.min(5, Number(data.rounds)))
      : 3;

    const checkup = await geminiCheckupRunner({
      proxyConfig: { ...proxyCfg, enabled: true },
      geminiNetConfig: netCfg,
      cacheDbPath: resolvedPaths.cacheDbPath,
      warmKeeper: geminiWarmKeeper,
      rounds,
    });
    lastGeminiCheckup = checkup;

    let baseline = await readSavedBaseline(geminiBaselineFile);
    const shouldSaveBaseline = Boolean(data?.saveAsBaseline) || (!baseline && checkup.ok);
    if (shouldSaveBaseline && checkup.ok) {
      await writeSavedBaseline(geminiBaselineFile, checkup);
      baseline = checkup;
    }
    const comparison = compareCheckupWithBaseline(checkup, baseline);

    return {
      ok: true,
      checkup,
      baseline,
      baselineSaved: shouldSaveBaseline && checkup.ok,
      comparison,
      warmStatus: geminiWarmKeeper?.getStatus?.() || null,
    };
  });

  register('POST', '/api/network/gemini/clash/nodes', async (data = {}) => {
    const prefs = await store.getPrefs();
    const netCfg = normalizeGeminiNetConfig(prefs.geminiNet);
    const inspect = await clashGroupInspector({
      controllerUrl: typeof data?.controllerUrl === 'string' && data.controllerUrl.trim() ? data.controllerUrl.trim() : netCfg.clashControllerUrl,
      secret: typeof data?.secret === 'string' && data.secret.trim() ? data.secret.trim() : netCfg.clashSecret,
      preferredGroup: typeof data?.groupName === 'string' && data.groupName.trim() ? data.groupName.trim() : netCfg.clashGroupName,
    });

    if (!inspect.detected) {
      return {
        ok: false,
        detected: false,
        error: '未检测到本机 Clash / Mihomo 控制端口（9090/9097），可手填控制地址或使用下方分流覆写。',
        mihomoOverride: buildMihomoSplitOverride({ groupName: netCfg.clashGroupName || 'AGY-Gemini' }),
      };
    }
    if (!inspect.authorized) {
      return {
        ok: false,
        detected: true,
        authorized: false,
        needsSecret: true,
        url: inspect.url,
        error: `已检测到 ${inspect.url}，但需要填写 Clash/Mihomo 外部控制密钥（Secret）才能读取独立 AI 策略组。`,
      };
    }
    if (!inspect.selectedGroup) {
      return {
        ok: true,
        detected: true,
        authorized: true,
        url: inspect.url,
        mode: inspect.mode,
        isGlobalMode: inspect.isGlobalMode,
        isolatedGroups: [],
        selectedGroup: null,
        switched: false,
        blockedReason: 'no_isolated_ai_group',
        message: '未找到独立的 AI/Gemini 策略组；为保护你原来的前台节点，已跳过切换。可复制下方 Mihomo 专属分流覆写。',
        mihomoOverride: buildMihomoSplitOverride({ groupName: 'AGY-Gemini' }),
      };
    }

    const secretUsed = typeof data?.secret === 'string' && data.secret.trim() ? data.secret.trim() : netCfg.clashSecret;
    const bench = await clashGroupBenchmarker({
      controllerUrl: inspect.url,
      secret: secretUsed,
      groupName: inspect.selectedGroup.name,
      nodes: inspect.selectedGroup.nodes,
      rounds: 3,
      maxNodes: 10,
    });

    const wantApply = Boolean(data?.applyBest);
    let switched = false;
    let blockedReason = '';
    let switchedTo = '';

    if (wantApply) {
      if (netCfg.nodeMode !== 'auto') {
        blockedReason = 'follow_mode';
      } else if (inspect.isGlobalMode) {
        blockedReason = 'global_mode_protected';
      } else if (!bench.bestNode) {
        blockedReason = 'no_reachable_node';
      } else if (bench.bestNode.name === inspect.selectedGroup.now) {
        blockedReason = 'already_best';
      } else {
        const nowMs = Date.now();
        const cooldownMs = netCfg.pinCooldownMin * 60_000;
        if (!data?.forceSwitch && lastPinnedSwitchAtMs > 0 && nowMs - lastPinnedSwitchAtMs < cooldownMs) {
          blockedReason = 'pin_cooldown';
        } else {
          const sw = await clashNodeSwitcher({
            controllerUrl: inspect.url,
            secret: secretUsed,
            groupName: inspect.selectedGroup.name,
            nodeName: bench.bestNode.name,
          });
          if (sw.ok) {
            switched = true;
            switchedTo = bench.bestNode.name;
            lastPinnedSwitchAtMs = nowMs;
            lastPinnedNode = bench.bestNode.name;
            lastPinnedGroup = inspect.selectedGroup.name;
          } else {
            blockedReason = sw.error || 'switch_failed';
          }
        }
      }
    }

    return {
      ok: true,
      detected: true,
      authorized: true,
      url: inspect.url,
      mode: inspect.mode,
      isGlobalMode: inspect.isGlobalMode,
      nodeMode: netCfg.nodeMode,
      isolatedGroups: inspect.isolatedGroups.map((g) => ({ name: g.name, now: g.now, nodeCount: g.nodeCount })),
      selectedGroup: {
        name: inspect.selectedGroup.name,
        now: switched ? switchedTo : inspect.selectedGroup.now,
        nodeCount: inspect.selectedGroup.nodeCount,
      },
      benchmark: bench,
      switched,
      switchedTo,
      blockedReason,
    };
  });

  register('POST', '/api/quota/statusline/install', async () => {
    const res = await installOfficialStatusLineHook(resolvedPaths);
    if (!res.ok) {
      return errorResponse(ResponseCtor, 500, res.error || '配置官方 CLI statusLine 失败');
    }
    const enabled = await isQuotaEnabledFn();
    const quotaCompliance =
      typeof quota.getComplianceStatus === 'function'
        ? quota.getComplianceStatus({ enabled })
        : {
            quotaQueryEnabled: enabled,
            activeSource: enabled ? 'official_local_ls' : 'disabled',
            directCloudCodeBlocked: true,
            statusLine: res.statusLine,
          };
    return { ok: true, statusLine: res.statusLine, quotaCompliance };
  });

  register('POST', '/api/quota/statusline/uninstall', async () => {
    const res = await uninstallOfficialStatusLineHook(resolvedPaths);
    if (!res.ok) {
      return errorResponse(ResponseCtor, 500, res.error || '移除官方 CLI statusLine 失败');
    }
    const enabled = await isQuotaEnabledFn();
    const quotaCompliance =
      typeof quota.getComplianceStatus === 'function'
        ? quota.getComplianceStatus({ enabled })
        : {
            quotaQueryEnabled: enabled,
            activeSource: enabled ? 'official_local_ls' : 'disabled',
            directCloudCodeBlocked: true,
            statusLine: res.statusLine,
          };
    return { ok: true, statusLine: res.statusLine, quotaCompliance };
  });

  const FAMILY_ERR_STATUS = {
    missing_account: [400, '尚未识别当前账号'],
    account_changed: [409, '当前账号已切换，请刷新配额后再操作'],
    unsupported_state_version: [409, null],
    lock_lost: [409, null],
    lock_timeout: [503, null],
    corrupt_state_file: [500, null],
  };

  const resolveAuthoritativeAccountKey = (clientAccountKey = '') => {
    const auth = typeof familyTracker.getAuthoritativeIdentity === 'function'
      ? familyTracker.getAuthoritativeIdentity()
      : { accountKey: familyTracker.getActiveAccountKey() || '', identityEpoch: null, observedLive: Boolean(familyTracker.hasObservedLiveSnapshot?.() || familyTracker.getActiveAccountKey()) };
    const activeKey = auth.accountKey || '';
    const cachedEmail = !activeKey && !auth.observedLive && typeof quota.getCachedUserEmail === 'function'
      ? String(quota.getCachedUserEmail() || '').trim()
      : '';
    const serverKey = activeKey || normalizeAccountId(cachedEmail) || '';
    const clientKey = normalizeAccountId(clientAccountKey);
    if (!serverKey) return { ok: false, status: 400, errorCode: 'missing_account', error: '尚未识别当前账号' };
    if (clientKey && clientKey !== serverKey) return { ok: false, status: 409, errorCode: 'account_changed', error: '当前账号已切换，请刷新配额后再操作' };
    return { ok: true, accountKey: serverKey, expectedIdentityEpoch: auth.identityEpoch, requireActiveMatch: Boolean(activeKey) };
  };

  const reEnrichReadOnlyForAccount = (accountKey) => {
    const cached = lastLiveQuotaByAccount.get(accountKey);
    if (!cached?.summary?.ok || cached.summary.disabled || !cached.summary.groups?.length || !Array.isArray(cached.detailedPools)) return null;
    return familyTracker.observeAndEnrich(cached.summary, cached.detailedPools, null, { readOnlyView: true });
  };

  const mapFamilyMutationError = (err, fallbackMsg) => {
    const code = String(err?.code || '').trim();
    const hit = FAMILY_ERR_STATUS[code];
    return errorResponse(ResponseCtor, hit ? hit[0] : 500, sanitizeErrorMessage(err, hit?.[1] || fallbackMsg), {
      errorCode: hit ? code : 'persist_failed',
    });
  };

  const runFamilyRoute = async (accountKey, execMutation, fallbackMsg, { seedBaselineOnEnable = false } = {}) => {
    const bound = resolveAuthoritativeAccountKey(accountKey);
    if (!bound.ok) return errorResponse(ResponseCtor, bound.status, bound.error, { errorCode: bound.errorCode });
    try {
      const res = await execMutation({ accountKey: bound.accountKey, expectedIdentityEpoch: bound.expectedIdentityEpoch, requireActiveMatch: bound.requireActiveMatch });
      if (seedBaselineOnEnable && res?.budget?.enabled && !familyTracker.hasTrackedGroups?.(res.accountKey)) {
        const cached = lastLiveQuotaByAccount.get(res.accountKey);
        if (cached?.summary?.ok && !cached.summary.disabled && cached.summary.groups?.length && Array.isArray(cached.detailedPools)) {
          familyTracker.observeAndEnrich(cached.summary, cached.detailedPools, null, { observeOnly: true });
        }
      }
      const refreshed = reEnrichReadOnlyForAccount(res.accountKey);
      return { ok: true, accountKey: res.accountKey, budget: res.budget, ...(refreshed ? { detailedPools: refreshed.detailedPools, familyQuota: refreshed.familyQuota } : {}) };
    } catch (err) {
      return mapFamilyMutationError(err, fallbackMsg);
    }
  };

  register('POST', '/api/quota/family-budget', async (data = {}) => {
    const validated = validateBudgetInput(data);
    if (!validated.ok) return errorResponse(ResponseCtor, 400, validated.error || '预算参数无效', { errorCode: validated.errorCode || 'invalid_payload' });
    return runFamilyRoute(data.accountKey, (opts) => familyTracker.updateBudget(validated.value, opts), '保存共享预算失败，请检查本地数据目录权限', { seedBaselineOnEnable: true });
  });

  register('POST', '/api/quota/family-reset', async (data = {}) =>
    runFamilyRoute(data.accountKey, (opts) => familyTracker.resetCurrentTracking(opts), '重置本机配额统计失败'));

  register('POST', '/api/rescan', async () => {
    triggerRescan?.();
    return { ok: true };
  });

  register('GET', '/api/platform', async () => {
    return {
      ok: true,
      ...getPlatformCapabilities(),
    };
  });

  register('GET', '/api/preferences', async () => {
    const [prefs, themes, customPresets] = await Promise.all([
      store.getPrefs(),
      store.getThemes(),
      store.getCustomPresets(),
    ]);

    let observedModels = [];
    try {
      const snap = await queryTelemetrySnapshot(resolvedPaths.cacheDbPath, store, resolvedPaths, {
        scope: 'global',
        range: '30d',
      });
      observedModels = snap.availableModelsFromLogs || [];
    } catch {
      observedModels = [];
    }

    const [availableModels, rawBackdropStatus, nativeHud] = await Promise.all([
      listKnownModels(resolvedPaths, observedModels),
      getBackdropStatus(resolvedPaths, themes),
      inspectNativeHudState(resolvedPaths).catch(() => null),
    ]);
    const backdropStatus = {
      ...rawBackdropStatus,
      cdp: cdp.getStatus(themes),
      ...(nativeHud ? { nativeHud } : {}),
    };
    const seedsPreview = buildHostThemeSeedsPreview(themes.colors);

    const quotaQueryEnabled = prefs.quotaQueryEnabled !== false;
    const antiBanPolicy = getAntiBanPolicy(prefs);
    const antiBanMode = antiBanPolicy.enabled;
    const antiBanLevel = antiBanPolicy.level;
    const quotaCompliance =
      typeof quota.getComplianceStatus === 'function'
        ? quota.getComplianceStatus({
            enabled: quotaQueryEnabled,
            antiBanMode,
            antiBanLevel,
            passiveOnly: antiBanPolicy.blockActiveQuotaRpc,
          })
        : {
            quotaQueryEnabled,
            antiBanMode,
            antiBanLevel,
            passiveOnly: antiBanPolicy.blockActiveQuotaRpc,
            activeSource: antiBanPolicy.blockActiveQuotaRpc
              ? 'anti_ban_passive'
              : quotaQueryEnabled
                ? 'official_local_ls'
                : 'disabled',
            directCloudCodeBlocked: true,
            statusLine: inspectOfficialStatusLine(resolvedPaths),
          };

    const proxy = normalizeProxyConfig(prefs.proxy);
    const proxyStatus = inspectProxyRuntimeStatus(
      proxy,
      nativeHud?.heartbeat || readNativeHudHeartbeat(resolvedPaths),
      { asarState: nativeHud?.state || '' },
    );

    return {
      language: prefs.language,
      windowCap: prefs.windowCap,
      activePromptId: prefs.activePromptId,
      quotaQueryEnabled,
      antiBanMode,
      antiBanLevel,
      antiBanPolicy,
      liteMode: Boolean(prefs.liteMode),
      boost: {
        ...normalizeBoostConfig(prefs.boost),
        ...(antiBanPolicy.blockHostInject ? { chatUxBoost: false } : {}),
      },
      proxy,
      proxyStatus,
      geminiNet: sanitizePublicGeminiNetConfig(prefs.geminiNet),
      geminiWarmStatus: geminiWarmKeeper?.getStatus?.() || null,
      notify: sanitizePublicNotifyConfig(prefs.notify),
      notifyStatus: resolvedAlertNotifier.getLastWebhookStatus(),
      quotaCompliance,
      prompts: [...BUILTIN_PRESETS, ...customPresets],
      themeState: {
        ...themes,
        hostThemeSynced: false,
      },
      backdropStatus,
      platformCapabilities: getPlatformCapabilities(),
      ...(seedsPreview.ok ? { seedsPreview } : {}),
      availableModels,
    };
  });

  register('POST', '/api/prompts/select', async (data = {}) => {
    const presetId = typeof data.presetId === 'string' ? data.presetId.trim() : '';
    if (!presetId) {
      return errorResponse(ResponseCtor, 400, 'presetId 不能为空');
    }

    const customPresets = await store.getCustomPresets();
    const allPresets = [...BUILTIN_PRESETS, ...customPresets];
    const target = allPresets.find((p) => p.id === presetId);
    if (!target) {
      return errorResponse(ResponseCtor, 404, '未找到指定的系统规则预设');
    }

    const currentPrefs = await store.getPrefs();
    const applied = await applyRulesPreset(resolvedPaths, target, { boost: currentPrefs.boost });
    if (!applied.ok || applied.blocked) {
      return {
        ok: false,
        blocked: true,
        reason: applied.reason || '规则安全校验未通过',
        warnings: applied.warnings || [],
      };
    }

    await store.updatePrefs({ activePromptId: target.id });
    return {
      ok: true,
      activePromptId: target.id,
      rulesTokens: applied.tokens,
      warnings: applied.warnings || [],
    };
  });

  register('POST', '/api/prompts/import', async (data = {}) => {
    const rawFilename = typeof data.filename === 'string' ? data.filename.trim() : 'custom.md';
    const cleanFilename = path.basename(rawFilename) || 'custom.md';
    if (!/\.(md|markdown)$/i.test(cleanFilename)) {
      return {
        ok: false,
        blocked: true,
        reason: '仅支持导入 .md 或 .markdown 纯文本文件。',
        warnings: [],
      };
    }

    const inspection = inspectMarkdownSecurity(data.content);
    if (!inspection.safe || inspection.blocked) {
      return {
        ok: false,
        blocked: true,
        reason: inspection.reason || '检测到不安全指令或风控敏感特征，已拦截导入。',
        reasons: inspection.reasons || [],
        warnings: inspection.warnings || [],
      };
    }

    const displayName =
      typeof data.name === 'string' && data.name.trim()
        ? data.name.trim().slice(0, 80)
        : deriveMarkdownTitle(inspection.sanitized, cleanFilename);
    const tokens = estimateTokens(inspection.sanitized);

    const saved = await store.addCustomPreset({
      name: displayName,
      filename: cleanFilename,
      sanitizedContent: inspection.sanitized,
      tokens,
    });

    const currentPrefs = await store.getPrefs();
    const applied = await applyRulesPreset(resolvedPaths, saved, { boost: currentPrefs.boost });
    if (!applied.ok || applied.blocked) {
      return {
        ok: false,
        blocked: true,
        reason: applied.reason || '规则写入受限',
        warnings: applied.warnings || [],
      };
    }

    await store.updatePrefs({ activePromptId: saved.id });
    return {
      ok: true,
      preset: saved,
      rulesTokens: applied.tokens,
      warnings: [...(inspection.warnings || []), ...(applied.warnings || [])],
    };
  });

  register('POST', '/api/sessions/focus', async (data = {}) => {
    const conversationId = typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
    if (!conversationId || conversationId.length > 128) {
      return errorResponse(ResponseCtor, 400, 'conversationId 不能为空');
    }
    const title = typeof data.title === 'string' ? data.title.trim().slice(0, 160) : '';
    const workspace = typeof data.workspace === 'string' ? data.workspace.trim().slice(0, 160) : '';
    if (resolvedPaths.hudActiveViewFile) {
      await atomicWriteJson(resolvedPaths.hudActiveViewFile, {
        conversationId,
        workspace,
        title,
        source: 'sidecar_focus',
        updatedAtMs: Date.now(),
      }).catch(() => {});
    }
    hud.setActiveHostConv?.(conversationId);
    await hud.refreshFromDb();
    return { ok: true, conversationId };
  });

  register('POST', '/api/hud/console-viewport', async (data = {}) => {
    const paneId =
      typeof data.paneId === 'string' && data.paneId.trim()
        ? data.paneId.trim().slice(0, 40)
        : 'default';
    const visible = Boolean(data.visible);
    const physW = visible ? Math.max(0, Math.min(16384, Math.round(Number(data.physW) || 0))) : 0;
    const physH = visible ? Math.max(0, Math.min(16384, Math.round(Number(data.physH) || 0))) : 0;
    const outerW = visible ? Math.max(0, Math.min(16384, Math.round(Number(data.outerW) || 0))) : 0;
    if (visible && physW > 0) {
      consoleViewports.set(paneId, {
        visible: true,
        physW,
        physH,
        outerW,
        updatedAtMs: Date.now(),
      });
    } else {
      consoleViewports.delete(paneId);
    }
    await flushConsoleViewportFile(false);
    return { ok: true, visible: Boolean(visible && physW > 0), physW };
  });

  register('POST', '/api/sessions/mark-read', async (data = {}) => {
    const conversationId = typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
    if (!conversationId) {
      return errorResponse(ResponseCtor, 400, 'conversationId 不能为空');
    }
    const res = await markRead(store, {
      conversationId,
      modifiedMs: data.modifiedMs,
    });
    return { ok: true, conversationId: res.conversationId, modifiedMs: res.modifiedMs };
  });

  register('POST', '/api/sessions/favorites', async (data = {}) => {
    if (!Array.isArray(data.favoriteIds)) {
      return errorResponse(ResponseCtor, 400, 'favoriteIds 必须为数组');
    }
    const favoriteTitles =
      data.favoriteTitles && typeof data.favoriteTitles === 'object' && !Array.isArray(data.favoriteTitles)
        ? data.favoriteTitles
        : undefined;
    const res = await setFavorites(store, {
      favoriteIds: data.favoriteIds,
      favoriteTitles,
    });
    return { ok: true, favoriteIds: res.favoriteIds };
  });

  register('POST', '/api/preferences/window-cap', async (data = {}) => {
    const cap = Number(data.windowCap);
    if (!ALLOWED_WINDOW_CAPS.has(cap)) {
      return errorResponse(ResponseCtor, 400, '仅支持 256k / 512k / 1M 上下文窗口上限');
    }
    await store.updatePrefs({ windowCap: cap });
    void hud.refreshFromDb();
    return { ok: true, windowCap: cap };
  });

  register('GET', '/api/mastery', async (data = {}) => {
    const requestedSessionId =
      typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
    const [sessionsHub, sessionsMeta, summariesCache, publicCfg] = await Promise.all([
      querySessionsHub(resolvedPaths.summariesDbPath, store, {}),
      store.getSessionsMeta(),
      masterySummarizer.getCache(),
      store.getPublicMasteryConfig(),
    ]);
    const snapshot = await buildMasterySnapshot(resolvedPaths, sessionsHub, {
      selectedSessionId: requestedSessionId,
      sessionsMeta,
      summariesCache: publicCfg.enabled && publicCfg.source === 'thirdparty' ? summariesCache : {},
    });
    if (snapshot.detailSession && publicCfg.enabled && publicCfg.source === 'thirdparty') {
      void masterySummarizer.maybeSchedule(snapshot.detailSession);
    }
    return {
      ok: true,
      ...snapshot,
      config: publicCfg,
    };
  });

  register('POST', '/api/mastery/mark-read', async (data = {}) => {
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
    const agentConvId = typeof data.agentConvId === 'string' ? data.agentConvId.trim() : '';
    const markSessionRead = Boolean(data.markSessionRead);
    const ts = Math.max(Date.now(), Number(data.modifiedMs) || 0);
    if (!sessionId && !agentConvId) {
      return errorResponse(ResponseCtor, 400, 'sessionId 或 agentConvId 不能为空');
    }

    await store.updateSessionsMeta((current) => {
      const nextAgents = { ...(current.lastSeenByAgent || {}) };
      if (agentConvId) {
        nextAgents[agentConvId] = Math.max(nextAgents[agentConvId] || 0, ts);
      }
      const nextConvs = { ...(current.lastSeenModifiedMs || {}) };
      if (markSessionRead && sessionId) {
        nextConvs[sessionId] = Math.max(nextConvs[sessionId] || 0, ts);
      }
      return {
        ...current,
        lastSeenByAgent: nextAgents,
        lastSeenModifiedMs: nextConvs,
        lastSeenByConv: nextConvs,
      };
    });
    return { ok: true, sessionId, agentConvId, markSessionRead };
  });

  register('POST', '/api/mastery/open-path', async (data = {}) => {
    const rawTarget =
      typeof data.targetPath === 'string'
        ? data.targetPath
        : typeof data.path === 'string'
          ? data.path
          : '';
    const mode = data.mode === 'file' ? 'file' : 'folder';
    const result = await openLocalPathTarget(rawTarget, { mode });
    if (!result.ok) {
      return errorResponse(ResponseCtor, result.status || 400, result.error || '打开路径失败');
    }
    return result;
  });

  register('GET', '/api/mastery/local-image', async (data = {}) => {
    const rawTarget = typeof data.path === 'string' ? data.path : '';
    const format = typeof data.format === 'string' ? data.format.trim().toLowerCase() : '';
    const resolved = resolveLocalTargetPath(rawTarget);
    if (!resolved) {
      return errorResponse(ResponseCtor, 400, '无效的图片路径');
    }
    const ext = path.extname(resolved).toLowerCase();
    const isBmp = ext === '.bmp';
    if (!ALLOWED_RASTER_EXT_MIME.has(ext) && !isBmp) {
      return errorResponse(ResponseCtor, 403, '仅允许预览常见位图图片格式');
    }
    try {
      const st = await fs.stat(resolved);
      if (!st.isFile() || st.size <= 0 || st.size > 15 * 1024 * 1024) {
        return errorResponse(ResponseCtor, 404, '图片文件不存在或超出预览大小限制');
      }
      const buf = await fs.readFile(resolved);
      let mime = detectRasterMagic(buf);
      if (!mime && isBmp && buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
        mime = 'image/bmp';
      }
      if (!mime) {
        return errorResponse(ResponseCtor, 415, '文件内容不是有效的位图图片');
      }
      if (format === 'json') {
        return {
          ok: true,
          mime,
          size: buf.length,
          dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        };
      }
      return makeResponse(ResponseCtor, buf, {
        status: 200,
        contentType: mime,
        headers: {
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=60',
        },
      });
    } catch {
      return errorResponse(ResponseCtor, 404, '图片文件不存在或无法读取');
    }
  });

  register('POST', '/api/mastery/lightbox-preview', async (data = {}) => {
    const rawTarget =
      typeof data.targetPath === 'string'
        ? data.targetPath
        : typeof data.path === 'string'
          ? data.path
          : '';
    const rawLabel = typeof data.label === 'string' ? data.label.trim().slice(0, 180) : '';
    const resolved = resolveLocalTargetPath(rawTarget);
    if (!resolved) {
      return errorResponse(ResponseCtor, 400, '无效的图片路径');
    }
    const ext = path.extname(resolved).toLowerCase();
    const isBmp = ext === '.bmp';
    if (!ALLOWED_RASTER_EXT_MIME.has(ext) && !isBmp) {
      return errorResponse(ResponseCtor, 403, '仅允许预览常见位图图片格式');
    }
    try {
      const st = await fs.stat(resolved);
      if (!st.isFile() || st.size <= 0 || st.size > 15 * 1024 * 1024) {
        return errorResponse(ResponseCtor, 404, '图片文件不存在或超出预览大小限制');
      }
    } catch {
      return errorResponse(ResponseCtor, 404, '图片文件不存在或无法读取');
    }

    const hostEnv = detectWindowsHostEnv();
    if (hostEnv.hasWindowsHost && resolvedPaths.lightboxCmdFile) {
      try {
        const themes = await store.getThemes();
        const status = await getBackdropStatus(resolvedPaths, themes);
        if (status.running && status.supportsLightbox && status.trackedCount > 0) {
          const winImagePath = hostEnv.isWsl ? await toWindowsPath(resolved, hostEnv) : resolved;
          const cmd = {
            id: `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
            ts: Date.now(),
            path: winImagePath || resolved,
            label: rawLabel || path.basename(resolved),
          };
          await atomicWriteJson(resolvedPaths.lightboxCmdFile, cmd);
          return { ok: true, mode: 'native', path: resolved, id: cmd.id };
        }
      } catch {
        // Fall through cleanly to in-sidecar webview lightbox
      }
    }

    return { ok: true, mode: 'webview', path: resolved };
  });

  register('GET', '/api/mastery/composer/commands', async () => {
    const commands = await listSlashCommands(resolvedPaths);
    return { ok: true, commands };
  });

  register('POST', '/api/mastery/composer/send', async (data = {}) => {
    const conversationId =
      typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
    if (!conversationId || !/^[a-zA-Z0-9_-]{4,128}$/.test(conversationId)) {
      return errorResponse(ResponseCtor, 400, '目标会话 ID 无效');
    }

    const rawPrompt = typeof data.prompt === 'string' ? data.prompt : '';
    const prompt = rawPrompt.replace(/\r\n?/g, '\n').trim();
    if (prompt.length > MAX_COMPOSER_PROMPT_CHARS) {
      return errorResponse(ResponseCtor, 400, `提示词过长，请控制在 ${MAX_COMPOSER_PROMPT_CHARS} 字符以内`);
    }

    const rawImages = Array.isArray(data.images) ? data.images : [];
    if (!prompt && rawImages.length === 0) {
      return errorResponse(ResponseCtor, 400, '请输入提示词或粘贴至少一张图片');
    }

    if (typeof sidecarBridge?.sendMessage !== 'function') {
      return errorResponse(ResponseCtor, 503, '当前运行环境不支持通过 agentapi 向会话发送消息');
    }

    const savedImgRes = await saveComposerImages(resolvedPaths, rawImages);
    if (!savedImgRes.ok) {
      return errorResponse(ResponseCtor, savedImgRes.status || 400, savedImgRes.error || '保存粘贴图片失败');
    }

    const commands = await listSlashCommands(resolvedPaths);
    const slashCommand = matchLeadingSlashCommand(prompt, commands);
    const outboundMessage = composeOutboundMessage({
      prompt,
      savedImages: savedImgRes.saved,
      slashCommand,
    });

    let projectId =
      typeof data.projectId === 'string' && data.projectId.trim()
        ? data.projectId.trim()
        : sidecarBridge?.getConfig?.()?.projectId || '';
    if (!projectId && typeof sidecarBridge?.getConversationMetadata === 'function') {
      try {
        const metaResp = await sidecarBridge.getConversationMetadata(conversationId);
        const metaEvent =
          metaResp?.response?.conversationMetadata || metaResp?.response?.conversation_metadata;
        const resolvedProj =
          metaEvent?.metadata?.projectId || metaEvent?.metadata?.project_id || '';
        if (resolvedProj) projectId = resolvedProj;
      } catch {
        // Non-fatal: proceed without explicit projectId override
      }
    }

    try {
      const resp = await sidecarBridge.sendMessage(conversationId, outboundMessage, {
        title: 'AGY 控制台',
        ...(projectId ? { projectId } : {}),
      });
      triggerRescan?.();
      return {
        ok: true,
        conversationId,
        savedImages: savedImgRes.saved,
        matchedCommand: slashCommand?.name || null,
        response: resp && typeof resp === 'object' ? resp : {},
      };
    } catch (err) {
      return errorResponse(
        ResponseCtor,
        502,
        `发送消息失败：${sanitizeErrorMessage(err, 'agentapi send-message 调用失败')}`,
      );
    }
  });

  register('POST', '/api/mastery/config', async (data = {}) => {
    try {
      const updated = await store.updateMasteryConfig(data);
      await syncMasteryHook(resolvedPaths, updated).catch(() => {});
      return {
        ok: true,
        config: sanitizePublicMasteryConfig(updated),
      };
    } catch (err) {
      return errorResponse(ResponseCtor, 400, sanitizeErrorMessage(err, '保存掌握页配置失败'));
    }
  });

  const resolveSameOriginSavedKey = (saved, rawBaseUrl, rawApiKey) => {
    if (typeof rawApiKey === 'string' && rawApiKey.trim()) {
      return rawApiKey.trim();
    }
    const candidate = typeof rawBaseUrl === 'string' && rawBaseUrl.trim() ? rawBaseUrl.trim() : '';
    if (!candidate) return saved.thirdParty.apiKey;
    try {
      const a = new URL(candidate);
      const b = new URL(saved.thirdParty.baseUrl);
      if (a.origin.toLowerCase() === b.origin.toLowerCase()) {
        return saved.thirdParty.apiKey;
      }
    } catch {
      // Malformed URL: never attach saved API key
    }
    return '';
  };

  register('POST', '/api/mastery/thirdparty/models', async (data = {}) => {
    try {
      const saved = await store.getMasteryConfig();
      const protocol =
        data.protocol === 'anthropic' || data.protocol === 'openai'
          ? data.protocol
          : saved.thirdParty.protocol;
      const baseUrl =
        typeof data.baseUrl === 'string' && data.baseUrl.trim()
          ? data.baseUrl.trim()
          : saved.thirdParty.baseUrl;
      const apiKey = resolveSameOriginSavedKey(saved, data.baseUrl, data.apiKey);
      const result = await fetchThirdPartyModels({ protocol, baseUrl, apiKey });
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, 400, sanitizeErrorMessage(err, '拉取模型列表失败'));
    }
  });

  register('POST', '/api/mastery/thirdparty/test', async (data = {}) => {
    try {
      const saved = await store.getMasteryConfig();
      const protocol =
        data.protocol === 'anthropic' || data.protocol === 'openai'
          ? data.protocol
          : saved.thirdParty.protocol;
      const baseUrl =
        typeof data.baseUrl === 'string' && data.baseUrl.trim()
          ? data.baseUrl.trim()
          : saved.thirdParty.baseUrl;
      const apiKey = resolveSameOriginSavedKey(saved, data.baseUrl, data.apiKey);
      const model =
        typeof data.model === 'string' && data.model.trim()
          ? data.model.trim()
          : saved.thirdParty.selectedModel;
      const thinking =
        typeof data.thinking === 'string' && data.thinking.trim()
          ? data.thinking.trim()
          : saved.thinking;
      const result = await testThirdPartyConnection({
        protocol,
        baseUrl,
        apiKey,
        model,
        thinking,
      });
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, 400, sanitizeErrorMessage(err, '连通测试失败'));
    }
  });

  register('GET', '/api/theme/backdrop/status', async () => {
    const [themes, prefs] = await Promise.all([store.getThemes(), store.getPrefs()]);
    const [rawStatus, nativeHud] = await Promise.all([
      getBackdropStatus(resolvedPaths, themes),
      inspectNativeHudState(resolvedPaths),
    ]);
    const liteMode = Boolean(prefs.liteMode);
    const themesWithLite = { ...themes, liteMode };
    const wantCdp =
      !getAntiBanPolicy(prefs).blockHostInject &&
      (themes.hostThemeMode === 'cdp' ||
        ((themes.hostThemeMode === 'inject' || !themes.hostThemeMode) &&
          Boolean(themes.backdropEnabled && themes.activeWallpaperId) &&
          !nativeHud.heartbeat?.wallpaperAlive) ||
        (themes.hudEnabled !== false && themes.hudInjectionMode !== 'uia'));
    const cdpStatus = wantCdp
      ? await cdp.sync(themesWithLite, { hostLanguage: prefs.language, liteMode })
      : cdp.getStatus(themesWithLite);
    return {
      ok: true,
      status: {
        ...rawStatus,
        cdp: cdpStatus,
        nativeHud,
      },
      composerSync: {
        composerStyle: themes.composerStyle || 'default',
        composerTweaks: themes.composerTweaks || null,
        customComposerStyles: Array.isArray(themes.customComposerStyles) ? themes.customComposerStyles : [],
      },
    };
  });

  register('GET', '/api/hud/native/status', async () => {
    const [themes, nativeHud] = await Promise.all([
      store.getThemes(),
      inspectNativeHudState(resolvedPaths),
    ]);
    return {
      ok: true,
      nativeHud,
      cdp: cdp.getStatus(themes),
      config: {
        hudEnabled: themes.hudEnabled !== false,
        hudInjectionMode: themes.hudInjectionMode || 'asar',
        hudAutoReinject: themes.hudAutoReinject !== false,
      },
    };
  });

  register('POST', '/api/hud/native/action', async (data = {}) => {
    const action = typeof data.action === 'string' ? data.action.trim() : 'status';
    const patch = {};
    if (typeof data.hudEnabled === 'boolean') {
      patch.hudEnabled = data.hudEnabled;
    }
    if (data.hudInjectionMode === 'asar' || data.hudInjectionMode === 'cdp' || data.hudInjectionMode === 'uia') {
      patch.hudInjectionMode = data.hudInjectionMode;
    }
    if (typeof data.hudAutoReinject === 'boolean') {
      patch.hudAutoReinject = data.hudAutoReinject;
    }
    const hostPolicy = await getAntiBanPolicyFn();
    if (
      action !== 'restore' &&
      action !== 'status' &&
      hostPolicy.blockHostInject &&
      (action === 'install' ||
        patch.hudInjectionMode === 'asar' ||
        patch.hudInjectionMode === 'cdp' ||
        patch.hudAutoReinject === true)
    ) {
      return antiBanBlock('app.asar / CDP 状态栏宿主注入', hostPolicy);
    }
    if (action === 'install') {
      patch.hudEnabled = true;
      if (!patch.hudInjectionMode) patch.hudInjectionMode = 'asar';
    } else if (action === 'restore') {
      const curThemes = await store.getThemes();
      patch.hudEnabled = false;
      if (!patch.hudInjectionMode) patch.hudInjectionMode = 'uia';
      patch.hudAutoReinject = false;
      if (curThemes.hostThemeMode === 'inject') {
        patch.hostThemeMode = 'backdrop';
      }
    }

    const [themes, prefs] = await Promise.all([
      Object.keys(patch).length > 0 ? store.saveThemes(patch) : store.getThemes(),
      store.getPrefs(),
    ]);
    const liteMode = Boolean(prefs.liteMode);
    const themesWithLite = { ...themes, liteMode };
    await stageLiveWallpaperCss(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});

    let actionResult = { ok: true };
    if (action === 'install' || (action === 'config' && themes.hudEnabled !== false && themes.hudInjectionMode === 'asar')) {
      actionResult = await installNativeHud(resolvedPaths, {
        force: action === 'install',
        liteMode,
        themes: themesWithLite,
      });
      const cdpStatus = await cdp
        .sync(themesWithLite, { hostLanguage: prefs.language, liteMode })
        .catch(() => cdp.getStatus(themesWithLite));
      void hud.refreshFromDb();
      const nativeHud = actionResult.status || (await inspectNativeHudState(resolvedPaths));
      return {
        ok: Boolean(actionResult.ok || cdpStatus?.hudInjected),
        diskWritten: Boolean(actionResult.diskWritten),
        queuedForExit: Boolean(actionResult.queuedForExit),
        pendingRestart: Boolean(actionResult.pendingRestart),
        hotInjected: Boolean(cdpStatus?.hudInjected),
        alreadyUpToDate: Boolean(actionResult.alreadyUpToDate),
        error: actionResult.error || '',
        nativeHud,
        cdp: cdpStatus,
        themeState: themes,
      };
    }

    if (action === 'restore') {
      actionResult = await restoreStockAsar(resolvedPaths);
      const cdpStatus = await cdp
        .sync(themesWithLite, { hostLanguage: prefs.language, liteMode })
        .catch(() => cdp.getStatus(themesWithLite));
      void hud.refreshFromDb();
      const nativeHud = actionResult.status || (await inspectNativeHudState(resolvedPaths));
      return {
        ok: Boolean(actionResult.ok),
        diskWritten: Boolean(actionResult.diskWritten),
        queuedForExit: Boolean(actionResult.queuedForExit),
        pendingRestart: Boolean(actionResult.pendingRestart),
        error: actionResult.error || '',
        nativeHud,
        cdp: cdpStatus,
        themeState: themes,
      };
    }

    if (action === 'hot_inject' || action === 'config') {
      if (themes.hudEnabled !== false && themes.hudInjectionMode !== 'uia') {
        await stageLiveHudAssets(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});
      }
      const cdpStatus = await cdp
        .sync(themesWithLite, { hostLanguage: prefs.language, liteMode })
        .catch(() => cdp.getStatus(themesWithLite));
      const nativeHud = await inspectNativeHudState(resolvedPaths);
      void hud.refreshFromDb();
      return {
        ok: true,
        hotInjected: Boolean(cdpStatus?.hudInjected),
        nativeHud,
        cdp: cdpStatus,
        themeState: themes,
      };
    }

    const nativeHud = await inspectNativeHudState(resolvedPaths);
    return {
      ok: true,
      nativeHud,
      cdp: cdp.getStatus(themes),
      themeState: themes,
    };
  });

  register('POST', '/api/theme/backdrop/action', async (data = {}) => {
    const action = typeof data.action === 'string' ? data.action.trim() : 'prepare';
    const patch = {};
    if (typeof data.backdropEnabled === 'boolean') {
      patch.backdropEnabled = data.backdropEnabled;
    } else if (action === 'start') {
      patch.backdropEnabled = true;
    } else if (action === 'stop') {
      patch.backdropEnabled = false;
    }
    if (typeof data.hudEnabled === 'boolean') {
      patch.hudEnabled = data.hudEnabled;
    }
    if (data.hudInjectionMode === 'asar' || data.hudInjectionMode === 'cdp' || data.hudInjectionMode === 'uia') {
      patch.hudInjectionMode = data.hudInjectionMode;
    }
    if (typeof data.hudAutoReinject === 'boolean') {
      patch.hudAutoReinject = data.hudAutoReinject;
    }
    if (typeof data.zeroUiaMode === 'boolean') {
      patch.zeroUiaMode = data.zeroUiaMode;
    }
    if (data.hostThemeMode === 'inject' || data.hostThemeMode === 'cdp' || data.hostThemeMode === 'backdrop') {
      patch.hostThemeMode = data.hostThemeMode;
    }
    if (typeof data.cdpPort === 'number' && Number.isFinite(data.cdpPort)) {
      patch.cdpPort = data.cdpPort;
    }
    if (typeof data.hostBlendPct === 'number' && Number.isFinite(data.hostBlendPct)) {
      patch.hostBlendPct = data.hostBlendPct;
    }

    const hostPolicy = await getAntiBanPolicyFn();
    if (
      hostPolicy.blockHostInject &&
      (action === 'inject_sync' ||
        action === 'cdp_sync' ||
        patch.hostThemeMode === 'inject' ||
        patch.hostThemeMode === 'cdp' ||
        patch.hudInjectionMode === 'asar' ||
        patch.hudInjectionMode === 'cdp' ||
        patch.hudAutoReinject === true)
    ) {
      return antiBanBlock('原生 / CDP 整机宿主注入', hostPolicy);
    }

    const [themes, prefs] = await Promise.all([
      Object.keys(patch).length > 0 ? store.saveThemes(patch) : store.getThemes(),
      store.getPrefs(),
    ]);
    const liteMode = Boolean(prefs.liteMode);
    const themesWithLite = { ...themes, liteMode };
    await stageLiveWallpaperCss(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});

    let nativeHudResult = null;
    const isInjectMode = themes.hostThemeMode === 'inject' || !themes.hostThemeMode;
    if ((action === 'inject_sync' || isInjectMode) && themes.backdropEnabled) {
      const st = await inspectNativeHudState(resolvedPaths).catch(() => null);
      if (st && st.supported && st.asarExists && (st.state === 'stock' || st.state === 'outdated')) {
        nativeHudResult = await installNativeHud(resolvedPaths, { liteMode, themes: themesWithLite }).catch(() => null);
      }
    }

    const isCssHostMode = themes.hostThemeMode === 'cdp' || isInjectMode;
    const handleCompanion = async () => {
      if (action === 'cdp_sync' || action === 'inject_sync' || (isCssHostMode && (action === 'start' || action === 'stop'))) {
        const curStatus = await getBackdropStatus(resolvedPaths, themes);
        if (curStatus.canAutoLaunch && curStatus.compiled && curStatus.running) {
          return await controlBackdropCompanion(resolvedPaths, themes, 'sync');
        }
        return { ok: true, status: curStatus };
      }
      const effectiveCompanionAction =
        action === 'stop' && themes.hudEnabled !== false && themes.hudInjectionMode === 'uia' && !themes.zeroUiaMode
          ? 'sync'
          : action;
      return await controlBackdropCompanion(resolvedPaths, themes, effectiveCompanionAction);
    };

    const [result, cdpStatus, nativeHud] = await Promise.all([
      handleCompanion(),
      cdp.sync(themesWithLite, { hostLanguage: prefs.language, liteMode }),
      nativeHudResult?.status ? Promise.resolve(nativeHudResult.status) : inspectNativeHudState(resolvedPaths),
    ]);
    void hud.refreshFromDb();
    return {
      ...result,
      status: {
        ...(result.status || {}),
        cdp: cdpStatus,
        nativeHud,
      },
      themeState: {
        ...themes,
        hostThemeSynced: false,
      },
    };
  });

  register('POST', '/api/theme/save', async (data = {}) => {
    const rawIncoming = data.themeState && typeof data.themeState === 'object' ? data.themeState : {};
    const incomingState = { ...rawIncoming };
    if ((await getAntiBanPolicyFn()).blockHostInject) {
      if (incomingState.hostThemeMode === 'inject' || incomingState.hostThemeMode === 'cdp') {
        incomingState.hostThemeMode = 'backdrop';
      }
      if (incomingState.hudInjectionMode === 'asar' || incomingState.hudInjectionMode === 'cdp') {
        incomingState.hudInjectionMode = 'uia';
      }
      if (incomingState.hudAutoReinject === true) {
        incomingState.hudAutoReinject = false;
      }
    }
    const saveAsName =
      typeof data.saveAsNewPaletteName === 'string' ? data.saveAsNewPaletteName.trim() : '';

    try {
      let themes = await store.saveThemes(incomingState);
      if (saveAsName) {
        const created = await store.addCustomPalette({
          name: saveAsName,
          colors: incomingState.colors || themes.colors,
        });
        themes = created.themes;
      }

      const [prefs, initialBdStatus] = await Promise.all([
        store.getPrefs(),
        getBackdropStatus(resolvedPaths, themes),
      ]);
      const liteMode = Boolean(prefs.liteMode);
      const themesWithLite = { ...themes, liteMode };
      await stageLiveHudAssets(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});

      let backdropStatus = initialBdStatus;
      const wantRunning = Boolean(
        (themes.backdropEnabled && themes.activeWallpaperId && themes.hostThemeMode === 'backdrop') ||
          (themes.hudEnabled !== false && themes.hudInjectionMode === 'uia' && !themes.zeroUiaMode),
      );
      if (backdropStatus.canAutoLaunch && backdropStatus.compiled && wantRunning !== backdropStatus.running) {
        const ctrl = await controlBackdropCompanion(resolvedPaths, themes, 'sync').catch(() => null);
        if (ctrl?.status) {
          backdropStatus = ctrl.status;
        }
      }

      const [cdpStatus, nativeHud] = await Promise.all([
        cdp
          .sync(themesWithLite, { hostLanguage: prefs.language, liteMode })
          .catch(() => cdp.getStatus(themesWithLite)),
        inspectNativeHudState(resolvedPaths).catch(() => null),
      ]);
      const seedsPreview = buildHostThemeSeedsPreview(themes.colors);
      return {
        ok: true,
        themeState: themes,
        hostThemeSynced: false,
        backdropStatus: {
          ...backdropStatus,
          cdp: cdpStatus,
          ...(nativeHud ? { nativeHud } : {}),
        },
        ...(seedsPreview.ok ? { seedsPreview } : {}),
      };
    } catch (err) {
      return errorResponse(ResponseCtor, mapStorageErrorStatus(err), err);
    }
  });

  register('POST', '/api/theme/palette/delete', async (data = {}) => {
    const paletteId = typeof data.paletteId === 'string' ? data.paletteId.trim() : '';
    if (!paletteId) {
      return errorResponse(ResponseCtor, 400, 'paletteId 不能为空');
    }
    try {
      const res = await store.deleteCustomPalette(paletteId);
      return { ok: true, themeState: res.themes, hostThemeSynced: false };
    } catch (err) {
      return errorResponse(ResponseCtor, mapStorageErrorStatus(err), err);
    }
  });

  register('POST', '/api/theme/composer/custom/save', async (data = {}) => {
    try {
      const activate = data.activate !== false;
      const saved = await store.saveCustomComposerStyle(
        {
          id: data.id,
          name: data.name,
          description: data.description,
          css: data.css,
          lightCss: data.lightCss || '',
          preview: data.preview,
        },
        {
          activate,
          composerTweaks: data.composerTweaks && typeof data.composerTweaks === 'object' ? data.composerTweaks : undefined,
        },
      );
      const prefs = await store.getPrefs().catch(() => ({}));
      const liteMode = Boolean(prefs?.liteMode);
      const themesWithLite = { ...saved.themes, liteMode };
      await stageLiveHudAssets(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});
      void cdp.sync(themesWithLite, { hostLanguage: prefs?.language, liteMode }).catch(() => {});
      return { ok: true, style: saved.style, created: saved.created, themeState: saved.themes };
    } catch (err) {
      return errorResponse(ResponseCtor, mapStorageErrorStatus(err), err);
    }
  });

  register('POST', '/api/theme/composer/custom/delete', async (data = {}) => {
    const styleId = typeof data.styleId === 'string' ? data.styleId.trim() : '';
    if (!styleId) {
      return errorResponse(ResponseCtor, 400, 'styleId 不能为空');
    }
    try {
      const res = await store.deleteCustomComposerStyle(styleId);
      const prefs = await store.getPrefs().catch(() => ({}));
      const liteMode = Boolean(prefs?.liteMode);
      const themesWithLite = { ...res.themes, liteMode };
      await stageLiveHudAssets(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});
      void cdp.sync(themesWithLite, { hostLanguage: prefs?.language, liteMode }).catch(() => {});
      return { ok: true, id: res.id, themeState: res.themes };
    } catch (err) {
      return errorResponse(ResponseCtor, mapStorageErrorStatus(err), err);
    }
  });

  register('POST', '/api/theme/composer/launch-custom', async (data = {}) => {
    const lang = data.lang === 'en' ? 'en' : 'zh-CN';
    const candidateSkillPaths = [
      resolvedPaths?.pluginRoot
        ? path.join(resolvedPaths.pluginRoot, 'skills', 'composer-style-creator', 'SKILL.md')
        : '',
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'composer-style-creator', 'SKILL.md'),
    ].filter(Boolean);
    const skillPath = candidateSkillPaths.find((p) => fsSync.existsSync(p)) || candidateSkillPaths[0] || '';
    const prompt = buildCustomComposerStarterPrompt({ skillPath, lang });
    const title = lang === 'en' ? 'Custom Composer Style Studio' : '自定义输入框样式工坊';
    const projectId =
      (typeof data.projectId === 'string' && data.projectId.trim()) ||
      sidecarBridge?.getConfig?.()?.projectId ||
      process.env.ANTIGRAVITY_PROJECT_ID ||
      '';

    let conversationId = '';
    let createReason = '';
    try {
      if (typeof createEmptyConversationFn === 'function') {
        const res = await createEmptyConversationFn({
          title,
          tags: ['agy-composer-style'],
          projectId,
        });
        conversationId = typeof res?.conversationId === 'string' ? res.conversationId.trim() : '';
        createReason = typeof res?.reason === 'string' ? res.reason : '';
      } else {
        const lsAddr = parseLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS || '');
        const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
        if (lsAddr && csrfToken) {
          const hostFmt = lsAddr.hostname.includes(':') ? `[${lsAddr.hostname}]` : lsAddr.hostname;
          const url = `${lsAddr.protocol}://${hostFmt}:${lsAddr.port}/product.v1.ConversationService/CreateConversation`;
          const bodyObj = {
            title,
            tags: ['agy-composer-style'],
            ...(projectId ? { projectId } : {}),
          };
          const resp = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              'x-antigravity-csrf-token': csrfToken,
            },
            body: JSON.stringify(bodyObj),
            signal: AbortSignal.timeout(4500),
          });
          if (resp.ok) {
            const parsed = await resp.json().catch(() => ({}));
            conversationId = String(parsed?.conversation?.id || parsed?.id || '').trim();
          } else {
            createReason = `http_${resp.status}`;
          }
        } else {
          createReason = 'missing_ls_env';
        }
      }
    } catch (err) {
      createReason = sanitizeErrorMessage(err, 'create_conversation_failed');
    }

    const draftId = crypto.randomUUID();
    const draftPayload = {
      id: draftId,
      conversationId,
      text: prompt,
      createdAtMs: Date.now(),
    };
    const draftFile =
      resolvedPaths?.pendingComposerDraftFile ||
      (resolvedPaths?.pluginDataDir ? path.join(resolvedPaths.pluginDataDir, 'pending_composer_draft.json') : '');
    if (draftFile) {
      await atomicWriteJson(draftFile, draftPayload).catch(() => {});
    }

    const [themes, prefs, nativeHud] = await Promise.all([
      store.getThemes().catch(() => null),
      store.getPrefs().catch(() => ({})),
      inspectNativeHudState(resolvedPaths).catch(() => null),
    ]);
    if (themes) {
      const liteMode = Boolean(prefs?.liteMode);
      const themesWithLite = { ...themes, liteMode };
      void cdp.sync(themesWithLite, { hostLanguage: prefs?.language, liteMode }).catch(() => {});
    }
    const cdpStatus = themes ? cdp.getStatus(themes) : null;
    const autoFillReady = Boolean(
      nativeHud?.heartbeat?.alive || cdpStatus?.hudInjected || cdpStatus?.connected,
    );
    return {
      ok: true,
      created: Boolean(conversationId),
      conversationId,
      draftId,
      prompt,
      skillPath: skillPath.replace(/\\/g, '/'),
      autoFillReady,
      ...(createReason ? { createReason } : {}),
    };
  });

  register('POST', '/api/theme/wallpaper/upload', async (data = {}) => {
    const check = validateRasterUpload({
      name: data.name,
      mime: data.mime,
      base64: data.base64,
    });
    if (!check.ok) {
      return errorResponse(ResponseCtor, check.status, check.error);
    }

    let thumbPayload = null;
    if (typeof data.thumbBase64 === 'string' && data.thumbBase64.trim()) {
      const thumbCheck = validateRasterUpload({
        name: 'thumb',
        mime: data.thumbMime || check.mime,
        base64: data.thumbBase64,
        maxBytes: MAX_THUMB_UPLOAD_BYTES,
      });
      if (!thumbCheck.ok) {
        return errorResponse(ResponseCtor, thumbCheck.status, thumbCheck.error);
      }
      thumbPayload = {
        thumbBase64: thumbCheck.base64,
        thumbMime: thumbCheck.mime,
      };
    }

    try {
      const saved = await store.saveCustomWallpaperFile({
        name: check.name,
        mime: check.mime,
        base64: check.base64,
        ...(thumbPayload || {}),
      });
      const prefs = await store.getPrefs().catch(() => ({}));
      const liteMode = Boolean(prefs?.liteMode);
      const themesWithLite = { ...saved.themes, liteMode };
      await stageLiveWallpaperCss(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});
      void cdp.sync(themesWithLite, { hostLanguage: prefs?.language, liteMode }).catch(() => {});
      return { ok: true, wallpaper: saved.wallpaper, themeState: saved.themes };
    } catch (err) {
      return errorResponse(ResponseCtor, mapStorageErrorStatus(err), err);
    }
  });

  register('POST', '/api/theme/wallpaper/delete', async (data = {}) => {
    const wallpaperId = typeof data.wallpaperId === 'string' ? data.wallpaperId.trim() : '';
    if (!wallpaperId) {
      return errorResponse(ResponseCtor, 400, 'wallpaperId 不能为空');
    }
    try {
      const res = await store.deleteCustomWallpaperFile(wallpaperId);
      const prefs = await store.getPrefs().catch(() => ({}));
      const liteMode = Boolean(prefs?.liteMode);
      const themesWithLite = { ...res.themes, liteMode };
      await stageLiveWallpaperCss(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});
      void cdp.sync(themesWithLite, { hostLanguage: prefs?.language, liteMode }).catch(() => {});
      return { ok: true, themeState: res.themes };
    } catch (err) {
      return errorResponse(ResponseCtor, mapStorageErrorStatus(err), err);
    }
  });

  register('POST', '/api/language', async (data = {}) => {
    const hostPolicy = await getAntiBanPolicyFn();
    if (hostPolicy.blockHostInject) {
      return antiBanBlock('主窗口 DOM 汉化注入', hostPolicy);
    }
    const language = typeof data.language === 'string' ? data.language.trim() : '';
    if (!VALID_LANGUAGES.has(language)) {
      return errorResponse(ResponseCtor, 400, '不支持的语言代码，仅支持 zh-CN 或 en');
    }
    const updatedPrefs = await store.updatePrefs({ language });
    const themes = await store.getThemes();
    const liteMode = Boolean(updatedPrefs?.liteMode);
    const themesWithLite = { ...themes, liteMode };
    await stageLiveHudAssets(resolvedPaths, themesWithLite, { liteMode }).catch(() => {});
    const cdpStatus = await cdp
      .syncHostLanguage(language, themesWithLite, { liteMode })
      .catch(() => cdp.getStatus(themesWithLite));
    const nativeHud = readNativeHudHeartbeat(resolvedPaths);
    return { ok: true, language, cdp: cdpStatus, nativeHud };
  });

  register('GET', '/api/update/status', async (data = {}) => {
    const force = data.force === '1' || data.force === 'true' || data.force === true;
    return checkForUpdates(resolvedPaths, { force });
  });

  register('GET', '/api/update/releases', async (data = {}) => {
    const force = data.force === '1' || data.force === 'true' || data.force === true;
    return listOfficialReleases(resolvedPaths, { force });
  });

  register('POST', '/api/update/apply', async (data = {}) => {
    const targetVersion = typeof data?.targetVersion === 'string' ? data.targetVersion.trim() : '';
    const result = await applyPluginUpdate(resolvedPaths, { targetVersion });
    if (!result.ok) {
      return errorResponse(ResponseCtor, result.status || 500, result.error || '自动更新失败');
    }
    return result;
  });

  register('POST', '/api/update/open-repo', async () => {
    const result = openRepoInBrowser();
    if (!result.ok) {
      return errorResponse(ResponseCtor, result.status || 500, result.error || '打开项目主页失败');
    }
    return result;
  });

  let uninstallInFlight = false;
  register('POST', '/api/plugin/uninstall', async (data = {}) => {
    if (data?.confirm !== true) {
      return errorResponse(ResponseCtor, 400, '请先确认卸载操作');
    }
    if (uninstallInFlight) {
      return errorResponse(ResponseCtor, 409, '正在修复本机设置并卸载插件，请稍候');
    }
    uninstallInFlight = true;
    try {
      const purgeData = data?.purgeData === true;
      const stopLiveServices = async () => {
        if (typeof onUninstallPrepare === 'function') {
          await Promise.resolve(onUninstallPrepare()).catch(() => {});
        }
        quotaAutoResume?.stop?.();
        geminiWarmKeeper?.stop?.();
        memory?.stopAutoGuard?.();
        accounts?.stopLifecycleWatcher?.();
        await accounts?.stopOauthWatch?.().catch(() => {});
        await accounts?.cancelDirectBrowserOauth?.().catch(() => {});
        if (process.env.AGY_DISABLE_EXTENSIONS !== '1' && process.env.AGY_DISABLE_EXTENSIONS !== 'true') {
          for (const ext of installedExtensions) {
            if (typeof ext?.onShutdown === 'function') {
              await Promise.resolve(ext.onShutdown({ paths: resolvedPaths, storage: store, skipWorker: false })).catch(
                () => {},
              );
            }
          }
        }
      };

      const clearCdpHostDom = async () => {
        const cleanThemes = {
          hostThemeMode: 'backdrop',
          hudInjectionMode: 'uia',
          backdropEnabled: false,
          hudEnabled: false,
          hudAutoReinject: false,
          liteMode: false,
        };
        await cdp
          .sync(cleanThemes, { hostLanguage: 'en', liteMode: false, antiBanBlockHostInject: true })
          .catch(() => {});
        await cdp.dispose({ preserveHostDom: false }).catch(() => {});
      };

      const resetStoredSwitches = async () => {
        const curPrefs = await store.getPrefs().catch(() => ({}));
        const curProxy = normalizeProxyConfig(curPrefs?.proxy);
        const curMemGuard =
          curPrefs?.memoryGuard && typeof curPrefs.memoryGuard === 'object' ? curPrefs.memoryGuard : {};
        const curHostSlim =
          curMemGuard?.hostSlim && typeof curMemGuard.hostSlim === 'object' ? curMemGuard.hostSlim : {};
        await store
          .updatePrefs({
            antiBanLevel: 'medium',
            antiBanMode: true,
            proxy: { ...curProxy, enabled: false },
            memoryGuard: {
              ...curMemGuard,
              hostSlim: { ...curHostSlim, enabled: false },
            },
          })
          .catch(() => {});
        await store
          .saveThemes({
            hostThemeMode: 'backdrop',
            hudInjectionMode: 'uia',
            backdropEnabled: false,
            hudEnabled: false,
            hudAutoReinject: false,
          })
          .catch(() => {});
        await accounts?.updateAccountSettings?.({ autoSwitchEnabled: false }).catch(() => {});
        await store.updateMasteryConfig({ enabled: false }).catch(() => {});
        if (resolvedPaths?.pluginDataDir) {
          const petCfgFile = path.join(resolvedPaths.pluginDataDir, 'pet_config.json');
          if (fsSync.existsSync(petCfgFile)) {
            try {
              const petCfg = JSON.parse(await fs.readFile(petCfgFile, 'utf8'));
              if (petCfg && typeof petCfg === 'object') {
                await atomicWriteJson(petCfgFile, { ...petCfg, enabled: false });
              }
            } catch {
              // ignore malformed pet_config.json
            }
          }
        }
      };

      const restoreAsarImpl =
        typeof hudInjectorModule?.restoreStockAsar === 'function'
          ? hudInjectorModule.restoreStockAsar
          : restoreStockAsar;

      const result = await uninstallerFn({
        paths: resolvedPaths,
        purgeData,
        deferSelfRemoval: typeof onUninstallExit === 'function',
        stopLiveServices,
        clearCdpHostDom,
        resetStoredSwitches,
        restoreAsarFn: (p) => restoreAsarImpl(p),
        uninstallStatusLineFn: uninstallOfficialStatusLineHook,
        restoreOpacityFn: restoreHostOpacityFallback,
      });

      if (!result?.ok) {
        return errorResponse(ResponseCtor, 500, result?.message || '修复并卸载插件失败');
      }
      if (result.scheduledSelfRemoval && typeof onUninstallExit === 'function') {
        onUninstallExit(result);
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, 500, err?.message || '修复并卸载插件失败');
    } finally {
      uninstallInFlight = false;
    }
  });

  // ---- Multi-Account Management (DPAPI Vault + Detached Safe Switch + Auto-Resume) ----
  register('GET', '/api/accounts', async () => {
    try {
      return await accounts.listAccounts();
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/settings', async (data = {}) => {
    try {
      const accPolicy = await getAntiBanPolicyFn();
      if (accPolicy.blockAccounts && data.autoSwitchEnabled === true) {
        return antiBanBlock('多账号自动切号', accPolicy);
      }
      if (accPolicy.blockAccounts && data.instantHotSwitch === true) {
        return antiBanBlock('多账号无感秒切', accPolicy);
      }
      const result = await accounts.updateAccountSettings(data);
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '保存账号设置失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/capture', async (data = {}) => {
    try {
      const accPolicy = await getAntiBanPolicyFn();
      if (accPolicy.blockAccounts) {
        return antiBanBlock('多账号凭据捕获', accPolicy);
      }
      const result = await accounts.captureCurrentAccount({
        remark: typeof data.remark === 'string' ? data.remark : '',
        group: typeof data.group === 'string' ? data.group : '',
        source: 'capture',
      });
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '捕获当前账号失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/oauth-add', async () => {
    try {
      const accPolicy = await getAntiBanPolicyFn();
      if (accPolicy.blockAccounts) {
        return antiBanBlock('多账号 OAuth 监听', accPolicy);
      }
      const result = await accounts.startOauthWatch();
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '开启 OAuth 新号监听失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/oauth-watch/stop', async () => {
    try {
      return await accounts.stopOauthWatch();
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/oauth-direct/start', async (data = {}) => {
    try {
      const accPolicy = await getAntiBanPolicyFn();
      if (accPolicy.blockAccounts) {
        return antiBanBlock('第三方提取 OAuth 浏览器直连授权', accPolicy);
      }
      const remark = typeof data.remark === 'string' ? data.remark : '';
      const group = typeof data.group === 'string' ? data.group : '';
      const result = await accounts.startDirectBrowserOauth({ remark, group });
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '开启浏览器 OAuth 授权失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('GET', '/api/accounts/oauth-direct/status', async () => {
    try {
      return accounts.getDirectBrowserOauthStatus();
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/oauth-direct/cancel', async () => {
    try {
      return await accounts.cancelDirectBrowserOauth();
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/import', async (data = {}) => {
    try {
      const accPolicy = await getAntiBanPolicyFn();
      if (accPolicy.blockAccounts) {
        return antiBanBlock('多账号凭据导入', accPolicy);
      }
      const result = await accounts.importAccounts({
        rawInput: data.rawInput ?? data.text ?? data.payload ?? '',
        email: typeof data.email === 'string' ? data.email : '',
        remark: typeof data.remark === 'string' ? data.remark : '',
        group: typeof data.group === 'string' ? data.group : '',
      });
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '导入账号失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/toggle', async (data = {}) => {
    try {
      const result = await accounts.toggleAccountEnabled(data.accountId, data.enabled);
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '切换账号启用状态失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/remark', async (data = {}) => {
    try {
      const result = await accounts.updateAccountRemark(data.accountId, data.remark ?? '');
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '保存备注失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/group', async (data = {}) => {
    try {
      const result = await accounts.updateAccountGroup(data.accountId, data.group ?? 'default');
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '修改账号分组失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/tier', async (data = {}) => {
    try {
      const result = await accounts.updateAccountTier(data.accountId, data.tier ?? '');
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '修改账号层级失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/groups', async (data = {}) => {
    try {
      const result = await accounts.manageAccountGroups({
        action: typeof data.action === 'string' ? data.action : '',
        name: typeof data.name === 'string' ? data.name : '',
      });
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '管理账号分组失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/delete', async (data = {}) => {
    try {
      const result = await accounts.deleteAccount(data.accountId);
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '删除账号失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/export', async (data = {}) => {
    try {
      const accPolicy = await getAntiBanPolicyFn();
      if (accPolicy.blockAccounts) {
        return antiBanBlock('多账号凭据导出', accPolicy);
      }
      const result = await accounts.exportAccountJson(data.accountId);
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '导出账号 JSON 失败');
      }
      return makeResponse(ResponseCtor, result, {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        headers: { 'Cache-Control': 'no-store' },
      });
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/refresh-quota', async (data = {}) => {
    try {
      const accPolicy = await getAntiBanPolicyFn();
      if (accPolicy.blockAccounts) {
        return antiBanBlock('账号主动额度刷新', accPolicy);
      }
      const result = await accounts.refreshAccountQuota(data.accountId);
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '刷新账号额度失败', {
          code: result.code || '',
          account: result.account || null,
        });
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/renew-at', async (data = {}) => {
    try {
      const accPolicy = await getAntiBanPolicyFn();
      if (accPolicy.blockAccounts) {
        return antiBanBlock('OAuth Access Token 续签', accPolicy);
      }
      const result = await accounts.renewAccountAccessToken(data.accountId, {
        forceRefresh: data.forceRefresh !== false,
      });
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '续签 Access Token 失败', {
          code: result.code || '',
          account: result.account || null,
        });
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/open-validation-url', async (data = {}) => {
    try {
      const accountId = typeof data?.accountId === 'string' ? data.accountId : '';
      const fallbackUrl = typeof data?.fallbackUrl === 'string' ? data.fallbackUrl : '';
      const copyOnly = Boolean(data?.copyOnly);
      const result = await accounts.openAccountValidationUrl(accountId, { fallbackUrl, copyOnly });
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '打开验证链接失败', {
          validationUrl: result.validationUrl || '',
        });
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 400, err);
    }
  });

  register('POST', '/api/accounts/disable-abnormal', async () => {
    try {
      return await accounts.disableAbnormalAccounts();
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/switch', async (data = {}) => {
    try {
      const accPolicy = await getAntiBanPolicyFn();
      if (accPolicy.blockAccounts) {
        return antiBanBlock('多账号切换与系统凭据写入', accPolicy);
      }
      const result = await accounts.switchAccount({
        accountId: data.accountId,
        autoResume: data.autoResume !== false,
        forceRestart: data.forceRestart === true,
        resumePrompt: typeof data.resumePrompt === 'string' ? data.resumePrompt : undefined,
      });
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '切换账号失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/rollback', async () => {
    try {
      const accPolicy = await getAntiBanPolicyFn();
      if (accPolicy.blockAccounts) {
        return antiBanBlock('凭据备份回滚写入', accPolicy);
      }
      const result = await accounts.rollbackLatestBackup();
      if (!result.ok) {
        return errorResponse(ResponseCtor, result.status || 400, result.error || '回滚备份失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/accounts/cancel-resume', async () => {
    try {
      return await accounts.cancelPendingResume();
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  // ---- Whole-AGY Memory Telemetry, Safe Working-Set Trim & Zero-UIA Guard ----
  register('GET', '/api/memory/status', async (data = {}) => {
    try {
      const force = data.force === '1' || data.force === 'true' || data.force === true;
      return await memory.getStatus({ force });
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/memory/optimize', async () => {
    try {
      const result = await memory.optimizeNow({ reason: 'manual' });
      if (!result.ok) {
        return errorResponse(ResponseCtor, 500, result.error || '内存释放失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/memory/restart-companions', async () => {
    try {
      return await memory.restartCompanions();
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  register('POST', '/api/memory/settings', async (data = {}) => {
    try {
      const result = await memory.updateSettings(data);
      if (!result.ok) {
        return errorResponse(ResponseCtor, 400, result.error || '保存内存设置失败');
      }
      return result;
    } catch (err) {
      return errorResponse(ResponseCtor, err?.status || 500, err);
    }
  });

  // Mount optional pluggable extensions (each isolated in extensions/<name>/)
  if (process.env.AGY_DISABLE_EXTENSIONS !== '1' && process.env.AGY_DISABLE_EXTENSIONS !== 'true') {
    for (const ext of installedExtensions) {
      if (typeof ext?.registerRoutes !== 'function') continue;
      try {
        ext.registerRoutes({
          register,
          paths: resolvedPaths,
          storage: store,
          makeResponse: (body, opts) => makeResponse(ResponseCtor, body, opts),
          errorResponse: (status, err, extra) => errorResponse(ResponseCtor, status, err, extra),
        });
      } catch (err) {
        console.warn(`[extensions] route registration failed for "${ext.id}": ${err?.message || err}`);
      }
    }
  }

  return routes;
}

function spawnWorkerSupervisor(paths, { scanIntervalMs = 2000, onUpdated } = {}) {
  let worker = null;
  let stopped = false;
  let restartTimer = null;
  let backoffMs = 500;

  const launch = () => {
    if (stopped) return;
    worker = new Worker(WORKER_PATH, {
      execArgv: [],
      workerData: {
        isScanWorker: true,
        brainDir: paths.brainDir,
        conversationsDir: paths.conversationsDir,
        cacheDbPath: paths.cacheDbPath,
        lsLogPath: typeof paths.lsLogPath === 'string' ? paths.lsLogPath : '',
        scanIntervalMs,
      },
    });

    worker.on('error', (err) => {
      console.error(`[scan_worker] thread error: ${err?.message || err}`);
    });
    worker.on('message', (msg) => {
      if (msg?.type === 'updated') {
        backoffMs = 500;
        onUpdated?.(msg);
      } else if (msg?.type === 'error') {
        console.error(`[scan_worker] ${msg.message || 'unknown worker error'}`);
      }
    });
    worker.on('exit', (code) => {
      worker = null;
      if (stopped) return;
      console.warn(`[scan_worker] exited (code=${code}); restarting in ${backoffMs}ms`);
      restartTimer = setTimeout(() => {
        backoffMs = Math.min(backoffMs * 2, 10000);
        launch();
      }, backoffMs);
      restartTimer.unref?.();
    });
  };

  launch();

  return {
    getPid() {
      // Runs inside a Worker thread in the current Node process (zero extra child process PID)
      return 0;
    },
    shrinkMemory() {
      if (worker) {
        try {
          worker.postMessage({ type: 'shrink' });
        } catch {
          // Ignore transient worker disconnect while restarting
        }
      }
    },
    rescan() {
      if (worker) {
        try {
          worker.postMessage({ type: 'rescan', forceNotify: true });
        } catch {
          // Ignore transient worker disconnect while restarting
        }
      }
    },
    async stop() {
      stopped = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (!worker) return;
      const active = worker;
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          resolve();
        };
        const timeout = setTimeout(() => {
          void active.terminate().catch(() => {}).finally(done);
        }, 2000);
        timeout.unref?.();
        active.once('exit', done);
        try {
          active.postMessage({ type: 'shutdown' });
        } catch {
          void active.terminate().catch(() => {}).finally(done);
        }
      });
      worker = null;
    },
  };
}

/**
 * Attach permissive loopback CORS headers and token-free OPTIONS preflight handling
 * so sandboxed AUX_PANE iframes (opaque "null" origin) can load ES modules and fetch
 * with X-Sidecar-Token, while preserving token checks on state-changing requests.
 */
function attachCorsAndPreflight(server) {
  if (!server || typeof server.listeners !== 'function') return;
  const existing = server.listeners('request');
  if (existing.length === 0) return;
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token');
    res.setHeader('Access-Control-Max-Age', '600');
    if (String(req.method || '').toUpperCase() === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    for (const listener of existing) {
      listener.call(server, req, res);
    }
  });
}

/**
 * Boot the Antigravity Sidecar server + background transcript scan_worker.
 */
export async function startSidecarServer({
  pathsOverrides = {},
  scanIntervalMs = 2000,
  skipWorker = false,
  disableLifecycleGuards = false,
} = {}) {
  const { SidecarApp, Response } = await loadSidecarSdk();
  const app = new SidecarApp();
  const paths = resolvePaths(pathsOverrides);
  const storage = createStorage(paths);
  const leaseFile =
    !skipWorker && !disableLifecycleGuards && paths?.pluginDataDir
      ? path.join(paths.pluginDataDir, 'sidecar_leader.json')
      : '';
  let onLeaderTransition = null;
  let onUninstallSentinelExit = null;
  const leaderLease = createSidecarLeaderLease({
    leaseFile,
    pid: process.pid,
    lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || '',
    onLeadershipChange: (becameLeader) => {
      onLeaderTransition?.(becameLeader);
    },
    onUninstallDetected: () => {
      onUninstallSentinelExit?.();
    },
  });
  if (leaseFile) {
    leaderLease.start();
  }
  const isQuotaEnabledFn = async () => {
    try {
      const prefs = await storage.getPrefs();
      return prefs?.quotaQueryEnabled !== false;
    } catch {
      return true;
    }
  };
  const getServerAntiBanPolicyFn = async () => {
    try {
      const prefs = await storage.getPrefs();
      return getAntiBanPolicy(prefs);
    } catch {
      return getAntiBanPolicy('off');
    }
  };
  const sharedQuotaClient = createQuotaClient({
    paths,
    isEnabled: isQuotaEnabledFn,
    isPassiveOnly: async () => (await getServerAntiBanPolicyFn()).blockActiveQuotaRpc,
  });
  const isOwnerActive = () => leaderLease.isLeader();
  const sharedFamilyQuotaTracker = createFamilyQuotaTracker({
    trackerFile: paths.familyQuotaTrackerFile,
    cacheDbPath: paths.cacheDbPath,
    isWriter: isOwnerActive,
    onlyTrackWhenBudgetEnabled: true,
  });
  const resolveLatestCdpState = async () => {
    const [themes, prefs] = await Promise.all([storage.getThemes(), storage.getPrefs()]);
    const liteMode = Boolean(prefs?.liteMode);
    return {
      themes: { ...themes, liteMode },
      hostLanguage: prefs?.language === 'en' ? 'en' : 'zh-CN',
      liteMode,
    };
  };
  let hudPublisher = null;
  const cdpBridge = createCdpThemeBridge(paths, {
    onHudStateChange() {
      if (isOwnerActive()) {
        void hudPublisher?.refreshFromDb?.();
      }
    },
    isOwnerActive,
    resolveLatestState: resolveLatestCdpState,
  });
  hudPublisher = createHudTelemetryPublisher(paths, storage, cdpBridge, sharedQuotaClient, {
    isLeader: isOwnerActive,
    familyQuotaTracker: sharedFamilyQuotaTracker,
  });

  const sharedAlertNotifier = createAlertNotifier({
    cacheDbPath: paths.cacheDbPath,
    getPrefs: () => storage.getPrefs(),
    stateFile: paths.pluginDataDir ? path.join(paths.pluginDataDir, 'alert_dismiss_state.json') : '',
    onPetAlertBubble: (bubble) => {
      void hudPublisher?.setAlertBubble?.(bubble);
    },
  });

  let latestWorkerEtag = '';
  const worker = skipWorker
    ? { getPid() { return 0; }, shrinkMemory() {}, rescan() {}, async stop() {} }
    : spawnWorkerSupervisor(paths, {
        scanIntervalMs,
        onUpdated(msg) {
          const prevEtag = latestWorkerEtag;
          if (msg?.etag) latestWorkerEtag = String(msg.etag);
          if (msg?.etag && prevEtag && String(msg.etag) !== prevEtag) {
            sharedQuotaClient.notifyActivity?.();
          }
          void hudPublisher.refreshFromDb();
          if (isOwnerActive()) {
            void (async () => {
              try {
                const hub = await querySessionsHub(paths.summariesDbPath, storage, {});
                const titleMap = new Map();
                for (const arr of [hub?.allSelectable, hub?.active, hub?.unread, hub?.recent]) {
                  if (!Array.isArray(arr)) continue;
                  for (const s of arr) {
                    if (s?.id) titleMap.set(s.id, { title: s.title || '', workspace: s.workspace || '' });
                  }
                }
                await sharedAlertNotifier.evaluateBurnAnomalies({ convTitleMap: titleMap });
                await sharedAlertNotifier.evaluateSessionLifecycle(hub);
              } catch {
                // Non-fatal alert evaluation error
              }
            })();
          }
        },
      });

  const sidecarBridgeObj = {
    getConfig: () => app.config,
    startConversation: (message, opts) => app.startConversation(message, opts),
    sendMessage: (conversationId, message, opts) => app.sendMessage(conversationId, message, opts),
    getConversationMetadata: (conversationId) => app.getConversationMetadata(conversationId),
  };
  const sharedAccountManager = createAccountManager({
    paths,
    storage,
    quotaClient: sharedQuotaClient,
    isQuotaQueryEnabled: isQuotaEnabledFn,
    isAntiBanEnabled: async () => (await getServerAntiBanPolicyFn()).blockAccounts,
    sidecarBridge: sidecarBridgeObj,
    getRunningConversations: async () => {
      const hub = await querySessionsHub(paths.summariesDbPath, storage, {});
      return Array.isArray(hub?.active)
        ? hub.active.filter((s) => s && s.id && s.status === 'running')
        : [];
    },
  });

  const sharedQuotaAutoResume = createQuotaAutoResumeWatcher({
    paths,
    storage,
    quotaClient: sharedQuotaClient,
    sidecarBridge: sidecarBridgeObj,
    getAntiBanPolicy: (p) => getAntiBanPolicy(p),
  });

  const sharedGeminiWarmKeeper = createGeminiWarmKeeper({
    resolveProxyUrl: async () => {
      try {
        const prefs = await storage.getPrefs();
        const eff = resolveEffectiveProxySpec(
          { ...normalizeProxyConfig(prefs.proxy), enabled: true },
          { fresh: false },
        );
        return eff.url || '';
      } catch {
        return '';
      }
    },
  });

  const syncGeminiWarmKeeper = async () => {
    if (skipWorker || !leaderLease.isLeader()) {
      sharedGeminiWarmKeeper.stop();
      return;
    }
    try {
      const prefs = await storage.getPrefs();
      const netCfg = normalizeGeminiNetConfig(prefs.geminiNet);
      if (netCfg.warmKeepAlive) {
        sharedGeminiWarmKeeper.start({ intervalSec: netCfg.warmIntervalSec });
      } else {
        sharedGeminiWarmKeeper.stop();
      }
    } catch {
      // Non-fatal warm keeper sync error
    }
  };

  const sharedMemoryManager = createMemoryManager({
    paths,
    storage,
    getExtraPids: () => {
      const wPid = worker.getPid?.() || 0;
      return wPid > 0 ? [process.pid, wPid] : [process.pid];
    },
    onShrinkInternal: createInternalShrinkHandler({
      paths,
      store: storage,
      hud: hudPublisher,
      cdp: cdpBridge,
      accounts: sharedAccountManager,
      shrinkWorkerMemory: () => worker.shrinkMemory?.(),
    }),
  });

  let prepareForUninstall = () => {};
  let scheduleUninstallShutdown = null;

  const routes = createMonitorHandlers({
    paths,
    storage,
    ResponseCtor: Response,
    sidecarBridge: sidecarBridgeObj,
    triggerRescan: () => worker.rescan(),
    hudPublisher,
    cdpBridge,
    quotaClient: sharedQuotaClient,
    familyQuotaTracker: sharedFamilyQuotaTracker,
    quotaAutoResumeWatcher: sharedQuotaAutoResume,
    geminiWarmKeeper: sharedGeminiWarmKeeper,
    accountManager: sharedAccountManager,
    memoryManager: sharedMemoryManager,
    alertNotifier: sharedAlertNotifier,
    getWorkerPid: () => worker.getPid?.() || 0,
    shrinkWorkerMemory: () => worker.shrinkMemory?.(),
    onUninstallPrepare: () => prepareForUninstall(),
    onUninstallExit:
      !skipWorker && process.env.AGY_DISABLE_UNINSTALL_EXIT !== '1'
        ? () => {
            scheduleUninstallShutdown?.();
          }
        : null,
  });

  for (const [key, handler] of routes.entries()) {
    const spaceIdx = key.indexOf(' ');
    const method = key.slice(0, spaceIdx);
    const routePath = key.slice(spaceIdx + 1);
    if (method === 'GET' && routePath === '/') {
      app.page('/', handler);
    } else {
      app.api(routePath, handler, method);
    }
  }

  const server = await app.run();
  attachCorsAndPreflight(server);

  // Materialize default preferences/themes/mastery config on first run (never overwrites user changes)
  void Promise.all([
    storage.getPrefs(),
    storage.getThemes(),
    storage.getMasteryConfig(),
  ]).catch(() => {});

  if (process.env.AGY_DISABLE_EXTENSIONS !== '1' && process.env.AGY_DISABLE_EXTENSIONS !== 'true') {
    for (const ext of installedExtensions) {
      if (typeof ext?.onStart === 'function') {
        void Promise.resolve(ext.onStart({ paths, storage, skipWorker })).catch(() => {});
      }
    }
  }

  void hudPublisher.refreshFromDb();

  let activeViewWatcher = null;
  let activeViewTimer = null;
  if (!skipWorker && paths.pluginDataDir) {
    try {
      activeViewWatcher = fsSync.watch(paths.pluginDataDir, (_evt, filename) => {
        if (filename && String(filename).toLowerCase() === 'hud_active_view.json') {
          clearTimeout(activeViewTimer);
          activeViewTimer = setTimeout(() => {
            void hudPublisher.refreshFromDb();
          }, 25);
        }
      });
      activeViewWatcher.on?.('error', () => {});
    } catch {
      activeViewWatcher = null;
    }
  }

  const startupHostEnv = detectWindowsHostEnv();
  let companionWatchdogTimer = null;
  let companionRestartFailures = 0;
  let companionWatchdogBusy = false;
  let nativeHudWatchdogBusy = false;
  let lastAsarLockRetryMs = 0;

  const ensureNativeHudHealthy = async () => {
    if (!leaderLease.isLeader()) return;
    if (nativeHudWatchdogBusy) return;
    nativeHudWatchdogBusy = true;
    try {
      const [themes, prefs] = await Promise.all([storage.getThemes(), storage.getPrefs()]);
      await syncBoostRules(paths, prefs.boost).catch(() => {});
      await syncBoostHooks(paths, prefs.boost).catch(() => {});
      if (getAntiBanPolicy(prefs).blockHostInject) {
        await cdpBridge.sync(themes, { antiBanBlockHostInject: true }).catch(() => {});
        await stageLiveWallpaperCss(paths, { ...themes, hostThemeMode: 'backdrop' }).catch(() => {});
        const st = await inspectNativeHudState(paths).catch(() => null);
        if (
          st &&
          st.supported &&
          st.asarExists &&
          st.state !== 'stock' &&
          (!st.pendingApply || !st.pendingApply.workerAlive || st.pendingApply.action !== 'restore')
        ) {
          await restoreStockAsar(paths).catch(() => {});
        }
        return;
      }
      const liteMode = Boolean(prefs.liteMode);
      const themesWithLite = { ...themes, liteMode };
      const hudEnabled = themes.hudEnabled !== false;
      const mode = themes.hudInjectionMode || 'asar';
      const autoReinject = themes.hudAutoReinject !== false;
      const wantNativeHud = hudEnabled && mode !== 'uia';
      const wantNativeWallpaper = Boolean(
        themes.backdropEnabled &&
          themes.activeWallpaperId &&
          (themes.hostThemeMode === 'inject' || !themes.hostThemeMode),
      );
      const wantNativeProxy = prefs.proxy?.enabled !== false;
      const wantHostI18n = prefs.language !== 'en';

      if (!wantNativeHud && !wantNativeWallpaper && !wantNativeProxy && !wantHostI18n) {
        return;
      }
      await stageLiveHudAssets(paths, themesWithLite, { liteMode }).catch(() => {});

      if (autoReinject && ((wantNativeHud && mode === 'asar') || wantNativeWallpaper || wantNativeProxy || wantHostI18n)) {
        const st = await inspectNativeHudState(paths).catch(() => null);
        if (st && st.supported && st.asarExists && (st.state === 'stock' || st.state === 'outdated')) {
          const now = Date.now();
          if (now - lastAsarLockRetryMs >= 60_000) {
            const res = await installNativeHud(paths, { liteMode, themes: themesWithLite }).catch(() => null);
            if (!res?.diskWritten) {
              lastAsarLockRetryMs = now;
            }
          }
        }
      }

      const hb = readNativeHudHeartbeat(paths);
      const needHudHotInject = wantNativeHud && autoReinject && !hb.alive && !cdpBridge.isHudInjected();
      const needWpHotInject =
        wantNativeWallpaper && autoReinject && !hb.wallpaperAlive && !cdpBridge.getStatus(themesWithLite).styleApplied;
      if (needHudHotInject || needWpHotInject) {
        await cdpBridge
          .sync(themesWithLite, { hostLanguage: prefs.language, liteMode, keepConnectedPort: true })
          .catch(() => {});
        if (needHudHotInject) {
          await hudPublisher.refreshFromDb().catch(() => {});
        }
      }
    } catch {
      // Non-fatal native HUD / wallpaper auto-reinject tick
    } finally {
      nativeHudWatchdogBusy = false;
    }
  };

  const ensureCompanionHealthy = async () => {
    if (!leaderLease.isLeader()) return;
    if (companionWatchdogBusy) return;
    companionWatchdogBusy = true;
    try {
      const themes = await storage.getThemes();
      const nativeDomAlive = readNativeHudHeartbeat(paths).alive || cdpBridge.isHudInjected();
      const wantBackdrop = Boolean(
        themes.backdropEnabled && themes.activeWallpaperId && themes.hostThemeMode === 'backdrop',
      );
      const wantUiaHud =
        themes.hudEnabled !== false && themes.hudInjectionMode === 'uia' && !nativeDomAlive && !themes.zeroUiaMode;
      const wantStart = wantBackdrop || wantUiaHud;
      if (!wantStart) {
        companionRestartFailures = 0;
        return;
      }
      const status = await getBackdropStatus(paths, themes);
      if (status.running) {
        companionRestartFailures = 0;
        return;
      }
      if (!status.canAutoLaunch) {
        return;
      }
      if (companionRestartFailures < 3) {
        const res = await controlBackdropCompanion(paths, themes, 'start');
        if (res?.status?.running) {
          companionRestartFailures = 0;
        } else {
          companionRestartFailures += 1;
          if (companionRestartFailures >= 3) {
            // Stop retry storm and guarantee host windows are never left translucent
            await restoreHostOpacityFallback(paths);
          }
        }
      }
    } catch {
      // Non-fatal watchdog tick
    } finally {
      companionWatchdogBusy = false;
    }
  };

  const runLeaderStartupSync = async () => {
    if (!leaderLease.isLeader()) return;
    try {
      if (!disableLifecycleGuards && process.platform === 'win32') {
        await reapOrphanedLegacySidecars().catch(() => {});
      }
      await ensureBackdropAssets(paths);
      await ensureAccountTool(paths).catch(() => {});
      const [themes, prefs] = await Promise.all([storage.getThemes(), storage.getPrefs()]);
      const liteMode = Boolean(prefs.liteMode);
      const themesWithLite = { ...themes, liteMode };
      const abPolicy = getAntiBanPolicy(prefs);
      if (!abPolicy.blockHostInject) {
        await ensureCdpLauncher(paths, themes.cdpPort);
      }
      await ensureNativeHudHealthy();
      if (!abPolicy.blockHostInject) {
        await cdpBridge.sync(themesWithLite, { hostLanguage: prefs.language, liteMode, probeForLang: true });
      }
      await hudPublisher.refreshFromDb();
      await ensureCompanionHealthy();
    } catch {
      // Non-fatal backdrop companion prep error
    }
  };

  const uninstallSentinelPath = paths?.pluginDataDir ? path.join(paths.pluginDataDir, 'uninstalling.lock') : '';
  const syncPlatformRulesAndHooks = async () => {
    if (skipWorker || !leaderLease.isLeader()) return;
    if (uninstallSentinelPath && fsSync.existsSync(uninstallSentinelPath)) return;
    try {
      const [prefs, masteryCfg] = await Promise.all([storage.getPrefs(), storage.getMasteryConfig()]);
      await Promise.all([
        syncBoostRules(paths, prefs.boost).catch(() => {}),
        syncBoostHooks(paths, prefs.boost).catch(() => {}),
        syncMasteryHook(paths, masteryCfg).catch(() => {}),
      ]);
    } catch {
      // Non-fatal startup rules/hooks sync error
    }
  };

  onLeaderTransition = (becameLeader) => {
    if (skipWorker) return;
    if (becameLeader) {
      sharedQuotaAutoResume.start();
      void syncGeminiWarmKeeper();
      void syncPlatformRulesAndHooks();
      sharedAccountManager.startLifecycleWatcher({ intervalMs: 5000 });
      sharedMemoryManager.startAutoGuard();
      void runLeaderStartupSync();
    } else {
      sharedQuotaAutoResume.stop();
      sharedGeminiWarmKeeper.stop();
      sharedAccountManager.stopLifecycleWatcher();
      sharedMemoryManager.stopAutoGuard();
      cdpBridge.relinquish?.();
    }
  };

  if (!skipWorker && leaderLease.isLeader()) {
    sharedQuotaAutoResume.start();
    void syncGeminiWarmKeeper();
    void syncPlatformRulesAndHooks();
    void runLeaderStartupSync();
    sharedAccountManager.startLifecycleWatcher({ intervalMs: 5000 });
    sharedMemoryManager.startAutoGuard();
  }

  if (!skipWorker && startupHostEnv.hasWindowsHost) {
    companionWatchdogTimer = setInterval(() => {
      if (!leaderLease.isLeader()) return;
      void ensureNativeHudHealthy();
      void ensureCompanionHealthy();
    }, 30_000);
    companionWatchdogTimer.unref?.();
  }

  let shutdownPromise = null;
  let ownerLsWatchdog = null;

  const shutdown = async ({ preserveHostDom = false } = {}) => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      const wasLeader = leaderLease.isLeader();
      const keepHostDom = Boolean(preserveHostDom || !wasLeader);
      ownerLsWatchdog?.stop?.();
      leaderLease.stop();
      clearTimeout(activeViewTimer);
      sharedAccountManager.stopLifecycleWatcher();
      sharedMemoryManager.stopAutoGuard();
      sharedGeminiWarmKeeper.stop();
      if (companionWatchdogTimer) {
        clearInterval(companionWatchdogTimer);
        companionWatchdogTimer = null;
      }
      try {
        activeViewWatcher?.close?.();
      } catch {
        // Ignore watcher close error
      }
      await cdpBridge.dispose({ preserveHostDom: keepHostDom }).catch(() => {});
      if (process.env.AGY_DISABLE_EXTENSIONS !== '1' && process.env.AGY_DISABLE_EXTENSIONS !== 'true') {
        for (const ext of installedExtensions) {
          if (typeof ext?.onShutdown === 'function') {
            await Promise.resolve(ext.onShutdown({ paths, storage, skipWorker })).catch(() => {});
          }
        }
      }
      if (!skipWorker && wasLeader && !preserveHostDom && startupHostEnv.hasWindowsHost) {
        try {
          const themes = await storage.getThemes();
          const status = await getBackdropStatus(paths, themes);
          if (status.canAutoLaunch && status.running) {
            await controlBackdropCompanion(paths, themes, 'stop');
          }
        } catch {
          // Ignore companion shutdown error
        }
      }
      await sharedFamilyQuotaTracker.flush().catch(() => {});
      await worker.stop();
      await app.close();
    })();
    return shutdownPromise;
  };

  prepareForUninstall = () => {
    ownerLsWatchdog?.stop?.();
    leaderLease.stop();
    clearTimeout(activeViewTimer);
    if (companionWatchdogTimer) {
      clearInterval(companionWatchdogTimer);
      companionWatchdogTimer = null;
    }
    try {
      activeViewWatcher?.close?.();
      activeViewWatcher = null;
    } catch {
      // Ignore watcher close error
    }
  };

  scheduleUninstallShutdown = () => {
    const t = setTimeout(() => {
      void shutdown({ preserveHostDom: false }).finally(() => process.exit(0));
    }, 650);
    t.unref?.();
  };

  if (!skipWorker && process.env.AGY_DISABLE_UNINSTALL_EXIT !== '1') {
    onUninstallSentinelExit = () => {
      prepareForUninstall();
      void shutdown({ preserveHostDom: false }).finally(() => process.exit(0));
    };
  }

  if (!skipWorker && !disableLifecycleGuards && process.env.ANTIGRAVITY_LS_ADDRESS) {
    ownerLsWatchdog = createOwnerLsWatchdog({
      lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS,
      checkIntervalMs: 5_000,
      probeTimeoutMs: 1_500,
      maxConsecutiveFailures: 3,
      requireInitialReachable: true,
      onOrphaned: () => {
        void shutdown({ preserveHostDom: true }).finally(() => process.exit(0));
      },
    });
    ownerLsWatchdog.start();
  }

  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });

  return {
    app,
    server,
    paths,
    storage,
    getLatestWorkerEtag: () => latestWorkerEtag,
    shutdown,
  };
}

const isEntrypoint = isSameEntrypoint(process.argv[1], __filename);

if (isEntrypoint) {
  await startSidecarServer();
}
