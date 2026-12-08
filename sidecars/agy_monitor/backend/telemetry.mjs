import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { estimateTokens } from './presets_builtin.mjs';
import {
  SAFETY_AUDIT_MODEL_ID,
  SAFETY_AUDIT_MODEL_PREFIX,
  isSafetyAuditModelId,
  resolveSafetyModelDisplayId,
} from './scan_worker.mjs';

const DAY_MS = 24 * 3600 * 1000;
const BASE_SYSTEM_ESTIMATE = 12800;
export { SAFETY_AUDIT_MODEL_ID, SAFETY_AUDIT_MODEL_PREFIX, isSafetyAuditModelId, resolveSafetyModelDisplayId };

export const PRICING_PHASE_DEC_2026_MS = Date.UTC(2026, 11, 1);
const PRICING_PHASE_JAN_2027_MS = Date.UTC(2027, 0, 1);

const DEFAULT_MODEL_RATES = { uncached: 1.25, cacheRead: 0.125, output: 10.0 };

export function resolveModelPricingRates(modelId, atMs = 0) {
  const lower = String(modelId || '')
    .trim()
    .toLowerCase()
    .replace(/^safety-/, '')
    .replace(/_/g, '-');
  if (!lower) return DEFAULT_MODEL_RATES;
  const ts = Number(atMs) || 0;

  // Claude 5.x / 4.x family (most specific first)
  if (lower.includes('fable-5-2') || lower.includes('fable-5.2')) {
    return { uncached: 8.0, cacheRead: 0.2, output: 40.0 };
  }
  if (lower.includes('fable-5-1') || lower.includes('fable-5.1')) {
    return { uncached: 10.0, cacheRead: 0.25, output: 50.0 };
  }
  if (lower.includes('fable')) {
    return { uncached: 10.0, cacheRead: 1.0, output: 50.0 };
  }
  if (lower.includes('opus-5-5') || lower.includes('opus-5.5')) {
    return { uncached: 4.0, cacheRead: 0.2, output: 20.0 };
  }
  if (lower.includes('opus')) {
    return { uncached: 5.0, cacheRead: 0.5, output: 25.0 };
  }
  if (lower.includes('sonnet-5-5') || lower.includes('sonnet-5.5')) {
    return { uncached: 2.0, cacheRead: 0.1, output: 10.0 };
  }
  if (lower.includes('sonnet-5')) {
    return { uncached: 2.0, cacheRead: 0.2, output: 10.0 };
  }
  if (lower.includes('sonnet')) {
    return { uncached: 3.0, cacheRead: 0.3, output: 15.0 };
  }
  if (lower.includes('haiku-5-5') || lower.includes('haiku-5.5')) {
    return { uncached: 0.1, cacheRead: 0.01, output: 0.5 };
  }
  if (lower.includes('haiku')) {
    return { uncached: 1.0, cacheRead: 0.1, output: 5.0 };
  }

  // Gemini 4 family & Orchestrators
  if (lower.includes('neon')) {
    return { uncached: 3.0, cacheRead: 0.15, output: 15.0 };
  }
  if (
    lower.includes('carbon') ||
    lower.includes('argon') ||
    lower.includes('gemini-pro-orchestrator')
  ) {
    if (ts > 0 && ts < PRICING_PHASE_DEC_2026_MS) {
      return { uncached: 2.0, cacheRead: 0.1, output: 10.0 };
    }
    return { uncached: 4.0, cacheRead: 0.2, output: 20.0 };
  }
  if (lower.includes('hydrogen') || lower.includes('gemini-flash-worker-agy')) {
    return { uncached: 1.5, cacheRead: 0.075, output: 7.5 };
  }
  if (lower.includes('helix')) {
    return { uncached: 0.3, cacheRead: 0.015, output: 2.5 };
  }

  // Gemini 3.x / 2.5 family
  if (
    lower.includes('3.8-flash') ||
    lower.includes('3-8-flash') ||
    lower.includes('3.7-flash') ||
    lower.includes('3-7-flash') ||
    lower.includes('3.6-flash') ||
    lower.includes('3-6-flash')
  ) {
    if (lower.includes('-low')) {
      return { uncached: 0.3, cacheRead: 0.03, output: 2.5 };
    }
    if (ts >= PRICING_PHASE_JAN_2027_MS) {
      return { uncached: 1.5, cacheRead: 0.15, output: 7.5 };
    }
    return { uncached: 0.75, cacheRead: 0.075, output: 3.75 };
  }
  if (
    lower.includes('3.5-flash-lite') ||
    lower.includes('3-5-flash-lite') ||
    lower.includes('flash-3.5-lite') ||
    lower.includes('3.5-flash-extra-low')
  ) {
    return { uncached: 0.3, cacheRead: 0.03, output: 2.5 };
  }
  if (
    lower.includes('3.5-flash') ||
    lower.includes('3-5-flash') ||
    lower.includes('3-flash-a') ||
    lower.includes('3-flash-b') ||
    lower.includes('3-flash-d') ||
    lower.includes('3-flash-agent')
  ) {
    return { uncached: 1.5, cacheRead: 0.15, output: 9.0 };
  }
  if (lower.includes('3.1-flash-lite') || lower.includes('3-1-flash-lite')) {
    return { uncached: 0.25, cacheRead: 0.025, output: 1.5 };
  }
  if (
    lower.includes('3.1-pro') ||
    lower.includes('3-1-pro') ||
    lower.includes('3-pro') ||
    lower.includes('gemini-pro-default') ||
    lower.includes('gemini-pro-agent') ||
    lower.includes('gemini-pro-b')
  ) {
    return { uncached: 2.0, cacheRead: 0.2, output: 12.0 };
  }
  if (
    lower.includes('3.1-flash') ||
    lower.includes('3-1-flash') ||
    lower.includes('3-flash')
  ) {
    return { uncached: 0.5, cacheRead: 0.05, output: 3.0 };
  }
  if (lower.includes('2.5-flash-lite') || lower.includes('2-5-flash-lite')) {
    return { uncached: 0.1, cacheRead: 0.01, output: 0.4 };
  }
  if (lower.includes('2.5-flash') || lower.includes('2-5-flash')) {
    return { uncached: 0.3, cacheRead: 0.03, output: 2.5 };
  }
  if (lower.includes('2.5-pro') || lower.includes('2-5-pro')) {
    return { uncached: 1.25, cacheRead: 0.125, output: 10.0 };
  }
  if (lower.includes('flash')) {
    return { uncached: 0.3, cacheRead: 0.03, output: 2.5 };
  }

  // GPT / OpenAI family
  if (lower.includes('gpt-6-astra')) return { uncached: 10.0, cacheRead: 1.0, output: 50.0 };
  if (lower.includes('gpt-6.1-sol') || lower.includes('gpt-6-1-sol')) {
    return { uncached: 2.0, cacheRead: 0.1, output: 10.0 };
  }
  if (lower.includes('gpt-6.1-terra') || lower.includes('gpt-6-1-terra')) {
    return { uncached: 1.0, cacheRead: 0.05, output: 5.0 };
  }
  if (lower.includes('gpt-6-sol')) return { uncached: 2.0, cacheRead: 0.2, output: 10.0 };
  if (lower.includes('gpt-6-luna')) return { uncached: 0.1, cacheRead: 0.01, output: 0.5 };
  if (lower.includes('gpt-5.6-terra') || lower.includes('gpt-5-6-terra')) {
    return { uncached: 2.0, cacheRead: 0.2, output: 12.0 };
  }
  if (lower.includes('gpt-5.6-luna') || lower.includes('gpt-5-6-luna')) {
    return { uncached: 0.2, cacheRead: 0.02, output: 1.2 };
  }
  if (lower.includes('gpt-5.6') || lower.includes('gpt-5-6')) {
    return { uncached: 4.0, cacheRead: 0.4, output: 20.0 };
  }
  if (lower.includes('gpt-5.5') || lower.includes('gpt-5-5')) {
    return { uncached: 5.0, cacheRead: 0.5, output: 30.0 };
  }
  if (lower.includes('gpt-5.4-mini') || lower.includes('gpt-5-4-mini')) {
    return { uncached: 0.75, cacheRead: 0.075, output: 4.5 };
  }
  if (lower.includes('gpt-5.4-nano') || lower.includes('gpt-5-4-nano')) {
    return { uncached: 0.2, cacheRead: 0.02, output: 1.25 };
  }
  if (lower.includes('gpt-5.4') || lower.includes('gpt-5-4')) {
    return { uncached: 2.5, cacheRead: 0.25, output: 15.0 };
  }
  if (
    lower.includes('gpt-5.3') ||
    lower.includes('gpt-5-3') ||
    lower.includes('gpt-5.2') ||
    lower.includes('gpt-5-2')
  ) {
    return { uncached: 1.75, cacheRead: 0.175, output: 14.0 };
  }
  if (lower.includes('gpt-5-mini')) return { uncached: 0.25, cacheRead: 0.025, output: 2.0 };
  if (lower.includes('gpt-5-nano')) return { uncached: 0.05, cacheRead: 0.005, output: 0.4 };
  if (lower.includes('gpt-5')) return { uncached: 1.25, cacheRead: 0.125, output: 10.0 };
  if (lower.includes('gpt-oss')) return { uncached: 0.8, cacheRead: 0.1, output: 2.4 };
  if (lower.includes('gpt-4.1-mini') || lower.includes('gpt-4-1-mini')) {
    return { uncached: 0.4, cacheRead: 0.1, output: 1.6 };
  }
  if (lower.includes('gpt-4.1') || lower.includes('gpt-4-1')) {
    return { uncached: 2.0, cacheRead: 0.5, output: 8.0 };
  }
  if (lower.includes('gpt-4o-mini')) return { uncached: 0.15, cacheRead: 0.075, output: 0.6 };
  if (lower.includes('gpt-4o')) return { uncached: 2.5, cacheRead: 1.25, output: 10.0 };
  if (lower.includes('o4-mini')) return { uncached: 1.1, cacheRead: 0.275, output: 4.4 };
  if (lower.includes('o3-mini')) return { uncached: 1.1, cacheRead: 0.55, output: 4.4 };
  if (lower === 'o3' || lower.startsWith('o3-')) return { uncached: 2.0, cacheRead: 0.5, output: 8.0 };

  return DEFAULT_MODEL_RATES;
}

export function estimateModelCostUsd(modelId, uncachedInput, cacheRead, output, opts = {}) {
  const rates = resolveModelPricingRates(modelId, opts?.atMs || 0);
  const cost =
    (Math.max(0, uncachedInput) * rates.uncached +
      Math.max(0, cacheRead) * rates.cacheRead +
      Math.max(0, output) * rates.output) /
    1_000_000;
  return Number(cost.toFixed(4));
}

export function estimateSafetyAuditCostUsd(stage, underlyingModel, inputTokens, outputTokens) {
  const raw = String(underlyingModel || '').trim();
  const pricingKey =
    raw && resolveModelPricingRates(raw) !== DEFAULT_MODEL_RATES
      ? raw
      : Number(stage) === 3
        ? 'gemini-4-hydrogen-sonar'
        : 'flash-lite';
  return estimateModelCostUsd(pricingKey, inputTokens, 0, outputTokens);
}

export function estimateTokensFromText(text) {
  return estimateTokens(text);
}

function extractModelVersion(modelStr) {
  const cleaned = String(modelStr || '')
    .toLowerCase()
    .replace(/(?:^|[-_\s/])20\d{6}(?=$|[-_\s/])/g, ' ')
    .replace(/(?:^|[-_\s/])\d+(?:k|m|b)(?=$|[-_\s/])/g, ' ');
  const m = cleaned.match(/(?:^|[-_\s/])(\d+)(?:[.-](\d{1,2}))?(?=$|[-_\s/])/);
  if (!m) return null;
  const major = Number(m[1]);
  const hasMinor = m[2] !== undefined;
  const minor = hasMinor ? Number(m[2]) : 0;
  if (!Number.isFinite(major)) return null;
  return { major, minor, hasMinor };
}

function hasExplicitAbMarker(modelStr) {
  return /(?:^|[-_\s/])(exp|experiment|control|trial|canary|shadow|ab)(?=$|[-_\s/])/i.test(
    String(modelStr || '')
  );
}

function modelFamilyAndRank(modelStr, tierStr = '') {
  const s = `${modelStr || ''} ${tierStr || ''}`
    .toLowerCase()
    .replace(/[()[\]]/g, ' ');
  let family = 'other';
  if (s.includes('hydrogen')) family = 'hydrogen';
  else if (s.includes('neon')) family = 'neon';
  else if (s.includes('argon')) family = 'argon';
  else if (s.includes('flash')) family = 'flash';
  else if (s.includes('opus')) family = 'opus';
  else if (s.includes('sonnet')) family = 'sonnet';
  else if (s.includes('haiku')) family = 'haiku';
  else if (s.includes('carbon')) family = 'carbon';
  else if (/\bultra\b/.test(s)) family = 'ultra';
  else if (/\bpro\b/.test(s)) family = 'pro';
  else if (/\bgpt\b/.test(s)) family = 'gpt';

  let rank = 2;
  let hasTier = false;
  if (/(?:^|[-_\s/])(xhigh|extra|max)(?=$|[-_\s/])/.test(s) || s.includes('xhigh')) {
    rank = 4;
    hasTier = true;
  } else if (/(?:^|[-_\s/])high(?=$|[-_\s/])/.test(s)) {
    rank = 3;
    hasTier = true;
  } else if (/(?:^|[-_\s/])(medium|med)(?=$|[-_\s/])/.test(s)) {
    rank = 2;
    hasTier = true;
  } else if (/(?:^|[-_\s/])(low|lite)(?=$|[-_\s/])/.test(s)) {
    rank = 1;
    hasTier = true;
  }

  return { family, rank, hasTier };
}

export function classifyUpstreamModelStatus(expectedDefaultModel, upstreamModelId) {
  if (!upstreamModelId) return 'unreported';
  const expectedId = expectedDefaultModel?.id;
  if (!expectedId) return 'no_baseline';

  const normExp = String(expectedId).trim().toLowerCase();
  const normAct = String(upstreamModelId).trim().toLowerCase();
  if (normExp && normExp === normAct) {
    return 'match';
  }

  // Only treat explicit tier keywords present in the model ID itself (or an explicit sub-tier suffix)
  // so models like claude-opus-4-6 with synthesized catalog tier='high' never falsely flag downgrade.
  const expIdInfo = modelFamilyAndRank(expectedId, '');
  const expTierOnly = !expIdInfo.hasTier && expectedDefaultModel?.tier
    ? (/(?:^|[-_])(?:opus|ultra)(?:$|[-_])/i.test(expectedId) ? '' : expectedDefaultModel.tier)
    : '';
  const exp = modelFamilyAndRank(expectedId, expTierOnly);
  const act = modelFamilyAndRank(upstreamModelId, '');

  const familyOrder = {
    haiku: 1,
    flash: 1,
    argon: 2,
    carbon: 2,
    other: 2,
    sonnet: 3,
    pro: 3,
    gpt: 3,
    hydrogen: 4,
    neon: 4,
    ultra: 5,
    opus: 5,
  };
  if (exp.family !== act.family) {
    if ((familyOrder[act.family] ?? 2) < (familyOrder[exp.family] ?? 2)) {
      return 'downgrade_suspected';
    }
    return 'ab_or_alias';
  }

  // Same family: check version downgrade/upgrade first (e.g. 2.5-flash < 3.8-flash)
  const expVer = extractModelVersion(normExp);
  const actVer = extractModelVersion(normAct);
  if (expVer && actVer) {
    if (
      actVer.major < expVer.major ||
      (actVer.major === expVer.major && expVer.hasMinor && actVer.hasMinor && actVer.minor < expVer.minor)
    ) {
      return 'downgrade_suspected';
    }
    if (
      actVer.major > expVer.major ||
      (actVer.major === expVer.major && expVer.hasMinor && actVer.hasMinor && actVer.minor > expVer.minor)
    ) {
      return 'ab_or_alias';
    }
  }

  // Upstream responseModel (e.g. gemini-3.8-flash-n, gemini-4-neon, gemini-4-hydrogen) normally omits
  // request effort tiers (low/medium/high/xhigh). Only compare tier ranks when BOTH sides explicitly carry a tier.
  if (exp.hasTier && act.hasTier) {
    if (act.rank < exp.rank) return 'downgrade_suspected';
    if (act.rank > exp.rank) return 'ab_or_alias';
  }

  // Explicit A/B experiment / control / trial suffixes on upstream responseModel (e.g. -exp-a, -control, -trial)
  if (hasExplicitAbMarker(normAct) && !hasExplicitAbMarker(normExp)) {
    return 'ab_or_alias';
  }

  return 'match';
}

function openReadOnlyCacheDb(cacheDbPath) {
  if (!cacheDbPath || !fs.existsSync(cacheDbPath)) return null;
  try {
    const db = new DatabaseSync(cacheDbPath, { readOnly: true, timeout: 1500 });
    try {
      db.exec('PRAGMA cache_size = -1000; PRAGMA temp_store = FILE;');
    } catch {
      // Ignore pragma restriction on read-only DB
    }
    return db;
  } catch {
    return null;
  }
}

const rulesTokenCache = new Map();
const schemaHasUpstreamCache = new Map();
const schemaHasStepUpstreamCache = new Map();
const schemaHasSafetyAuditCache = new Map();
const schemaHasSafetyExtraColsCache = new Map();

export function clearTelemetryTransientCaches() {
  rulesTokenCache.clear();
  schemaHasUpstreamCache.clear();
  schemaHasStepUpstreamCache.clear();
  schemaHasSafetyAuditCache.clear();
  schemaHasSafetyExtraColsCache.clear();
}

function dbHasSafetyAuditTable(db, cacheDbPath) {
  if (cacheDbPath && schemaHasSafetyAuditCache.has(cacheDbPath)) {
    return schemaHasSafetyAuditCache.get(cacheDbPath);
  }
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'safety_audit_ledger'`)
    .get();
  const has = Boolean(row?.name);
  if (cacheDbPath && has) {
    if (schemaHasSafetyAuditCache.size > 16) schemaHasSafetyAuditCache.clear();
    schemaHasSafetyAuditCache.set(cacheDbPath, true);
  }
  return has;
}

function dbHasSafetyAuditExtraCols(db, cacheDbPath) {
  if (cacheDbPath && schemaHasSafetyExtraColsCache.has(cacheDbPath)) {
    return schemaHasSafetyExtraColsCache.get(cacheDbPath);
  }
  const cols = new Set(
    db
      .prepare(`PRAGMA table_info(safety_audit_ledger)`)
      .all()
      .map((c) => String(c.name || '').toLowerCase())
  );
  const has = cols.has('severity') && cols.has('fallback') && cols.has('trigger_rule');
  if (cacheDbPath && has) {
    if (schemaHasSafetyExtraColsCache.size > 16) schemaHasSafetyExtraColsCache.clear();
    schemaHasSafetyExtraColsCache.set(cacheDbPath, true);
  }
  return has;
}

function readAuditModelAliases(db) {
  try {
    const row = db.prepare(`SELECT value FROM scan_meta WHERE key = 'audit_model_aliases'`).get();
    if (!row?.value) return null;
    const parsed = JSON.parse(String(row.value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function dbHasUpstreamModelCols(db, cacheDbPath) {
  if (cacheDbPath && schemaHasUpstreamCache.has(cacheDbPath)) {
    return schemaHasUpstreamCache.get(cacheDbPath);
  }
  const latestCols = new Set(
    db
      .prepare(`PRAGMA table_info(conv_latest_metrics)`)
      .all()
      .map((c) => String(c.name || '').toLowerCase())
  );
  const has = latestCols.has('latest_upstream_model');
  if (cacheDbPath && has) {
    if (schemaHasUpstreamCache.size > 16) schemaHasUpstreamCache.clear();
    schemaHasUpstreamCache.set(cacheDbPath, true);
  }
  return has;
}

function dbHasStepLedgerUpstreamCol(db, cacheDbPath) {
  if (cacheDbPath && schemaHasStepUpstreamCache.has(cacheDbPath)) {
    return schemaHasStepUpstreamCache.get(cacheDbPath);
  }
  const stepCols = new Set(
    db
      .prepare(`PRAGMA table_info(step_ledger)`)
      .all()
      .map((c) => String(c.name || '').toLowerCase())
  );
  const has = stepCols.has('upstream_model');
  if (cacheDbPath && has) {
    if (schemaHasStepUpstreamCache.size > 16) schemaHasStepUpstreamCache.clear();
    schemaHasStepUpstreamCache.set(cacheDbPath, true);
  }
  return has;
}

async function readRulesAddonTokens(paths) {
  const candidates = [paths?.rulesFile, paths?.agentsMdPath].filter(Boolean);
  for (const fp of candidates) {
    try {
      const st = await fsp.stat(fp);
      const cached = rulesTokenCache.get(fp);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.tokens;
      }
      const content = await fsp.readFile(fp, 'utf8');
      const tokens = estimateTokensFromText(content);
      if (rulesTokenCache.size > 16) rulesTokenCache.clear();
      rulesTokenCache.set(fp, { mtimeMs: st.mtimeMs, size: st.size, tokens });
      return tokens;
    } catch {
      // Missing optional rules file
    }
  }
  return 0;
}

function getRangeStartMs(range, nowMs) {
  if (range === 'today') {
    const d = new Date(nowMs);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }
  if (range === '7d') return nowMs - 7 * DAY_MS;
  return nowMs - 30 * DAY_MS;
}

/**
 * Queries real telemetry snapshot from telemetry_cache.db + user storage.
 */
export const IDLE_CACHE_MIN_TOKENS = 120_000;
export const IDLE_CACHE_MIN_IDLE_MS = 10 * 60 * 1000;

export function computeIdleCacheGuard({
  totalUsed = 0,
  latestStepAtMs = 0,
  activeConvId = '',
  isRunning = false,
  nowMs = Date.now(),
  minTokens = IDLE_CACHE_MIN_TOKENS,
  minIdleMs = IDLE_CACHE_MIN_IDLE_MS,
} = {}) {
  const tokens = Math.max(0, Math.round(Number(totalUsed) || 0));
  const lastMs = Math.max(0, Math.round(Number(latestStepAtMs) || 0));
  const idleMs = lastMs > 0 ? Math.max(0, nowMs - lastMs) : 0;
  const idleMin = Math.floor(idleMs / 60_000);
  const atRisk = Boolean(!isRunning && tokens >= minTokens && lastMs > 0 && idleMs >= minIdleMs);
  return {
    atRisk,
    contextTokens: tokens,
    idleMin,
    convId: typeof activeConvId === 'string' ? activeConvId : '',
    minTokens,
    minIdleMin: Math.max(1, Math.round(minIdleMs / 60_000)),
  };
}

export async function queryTelemetrySnapshot(cacheDbPath, storage, paths, opts = {}) {
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const prefs = (await storage?.getPrefs?.()) || {};
  const rulesAddonTokens = await readRulesAddonTokens(paths);

  const lightHudOnly = Boolean(opts.lightHudOnly);
  const scope = opts.scope === 'current' ? 'current' : 'global';
  const range = ['today', '7d', '30d'].includes(opts.range) ? opts.range : '30d';
  const windowCap = Number(opts.windowCap) || Number(prefs.windowCap) || 512000;
  const requestedConvId = opts.convId ? String(opts.convId).trim() : '';
  const isExplicitConvId =
    opts.isExplicitConvId !== undefined
      ? Boolean(opts.isExplicitConvId)
      : Boolean(requestedConvId);
  const topLevelConvIds = Array.isArray(opts.topLevelConvIds)
    ? [...new Set(opts.topLevelConvIds.map((id) => String(id || '').trim()).filter(Boolean))]
    : null;

  const db = openReadOnlyCacheDb(cacheDbPath);
  try {
    let scanEtag = 'empty';
    let targetConvId = requestedConvId;
    let targetRow = null;
    let availableModelsFromLogs = [];
    let tokenModels = [];
    let latestSpeedRow = null;
    let latestModelRow = null;

    if (db) {
      try {
        const metaRow = db.prepare(`SELECT value FROM scan_meta WHERE key = 'etag'`).get();
        if (metaRow?.value) scanEtag = metaRow.value;

        if (targetConvId) {
          targetRow = db
            .prepare(`SELECT * FROM conv_latest_metrics WHERE conv_id = ?`)
            .get(targetConvId);
        } else if (!isExplicitConvId) {
          // Follow Latest fallback: strictly filter to top-level conversations when catalog is provided
          // so background subagent / swarm sessions never hijack the main context panel.
          if (topLevelConvIds !== null) {
            if (topLevelConvIds.length > 0) {
              const placeholders = topLevelConvIds.map(() => '?').join(', ');
              targetRow = db
                .prepare(
                  `SELECT * FROM conv_latest_metrics
                   WHERE conv_id IN (${placeholders})
                   ORDER BY last_step_at_ms DESC
                   LIMIT 1`
                )
                .get(...topLevelConvIds);
            }
          } else {
            targetRow = db
              .prepare(`SELECT * FROM conv_latest_metrics ORDER BY last_step_at_ms DESC LIMIT 1`)
              .get();
          }
          if (targetRow) {
            targetConvId = targetRow.conv_id;
          }
        }

        const hasUpstreamModelCols = dbHasUpstreamModelCols(db, cacheDbPath);
        const latestModelSelect = hasUpstreamModelCols
          ? `latest_model, latest_upstream_model, latest_requested_model, latest_requested_label`
          : `latest_model, NULL AS latest_upstream_model, NULL AS latest_requested_model, NULL AS latest_requested_label`;
        const latestModelWhere = hasUpstreamModelCols
          ? `((latest_upstream_model IS NOT NULL AND TRIM(latest_upstream_model) != '') OR (latest_model IS NOT NULL AND TRIM(latest_model) != ''))`
          : `(latest_model IS NOT NULL AND TRIM(latest_model) != '')`;

        if (topLevelConvIds !== null && topLevelConvIds.length > 0) {
          const placeholders = topLevelConvIds.map(() => '?').join(', ');
          latestSpeedRow = db
            .prepare(
              `SELECT latest_speed_tok_s, avg_speed_tok_s, speed_source
               FROM conv_latest_metrics
               WHERE latest_speed_tok_s IS NOT NULL AND conv_id IN (${placeholders})
               ORDER BY speed_at_ms DESC
               LIMIT 1`
            )
            .get(...topLevelConvIds);

          latestModelRow = db
            .prepare(
              `SELECT ${latestModelSelect}
               FROM conv_latest_metrics
               WHERE ${latestModelWhere} AND conv_id IN (${placeholders})
               ORDER BY latest_model_at_ms DESC
               LIMIT 1`
            )
            .get(...topLevelConvIds);
        } else if (topLevelConvIds === null) {
          latestSpeedRow = db
            .prepare(
              `SELECT latest_speed_tok_s, avg_speed_tok_s, speed_source
               FROM conv_latest_metrics
               WHERE latest_speed_tok_s IS NOT NULL
               ORDER BY speed_at_ms DESC
               LIMIT 1`
            )
            .get();

          latestModelRow = db
            .prepare(
              `SELECT ${latestModelSelect}
               FROM conv_latest_metrics
               WHERE ${latestModelWhere}
               ORDER BY latest_model_at_ms DESC
               LIMIT 1`
            )
            .get();
        }

        if (!lightHudOnly) {
          const hasStepUpstreamCol = dbHasStepLedgerUpstreamCol(db, cacheDbPath);
          const effectiveModelExpr = hasStepUpstreamCol
            ? `COALESCE(NULLIF(TRIM(upstream_model), ''), NULLIF(TRIM(model), ''))`
            : `NULLIF(TRIM(model), '')`;

          availableModelsFromLogs = db
            .prepare(
              `SELECT ${effectiveModelExpr} AS model, MAX(created_at_ms) AS lastSeen, COUNT(*) AS calls
               FROM step_ledger
               WHERE ${effectiveModelExpr} IS NOT NULL
               GROUP BY ${effectiveModelExpr}
               ORDER BY lastSeen DESC`
            )
            .all()
            .map((r) => ({ id: r.model, calls: r.calls, lastSeenMs: r.lastSeen }));

          const sinceMs = getRangeStartMs(range, nowMs);
          const usageSql =
            scope === 'current' && targetConvId
              ? `SELECT COALESCE(${effectiveModelExpr}, '__unrecorded__') AS modelKey,
                        CASE WHEN created_at_ms < ? THEN 0 ELSE 1 END AS phaseBucket,
                        COUNT(*) AS calls,
                        SUM(input_tokens) AS uncachedInput,
                        SUM(cache_read_tokens) AS cacheRead,
                        SUM(output_tokens) AS output
                 FROM step_ledger
                 WHERE step_type = 'PLANNER_RESPONSE'
                   AND conv_id = ?
                   AND created_at_ms >= ?
                 GROUP BY modelKey, phaseBucket`
              : `SELECT COALESCE(${effectiveModelExpr}, '__unrecorded__') AS modelKey,
                        CASE WHEN created_at_ms < ? THEN 0 ELSE 1 END AS phaseBucket,
                        COUNT(*) AS calls,
                        SUM(input_tokens) AS uncachedInput,
                        SUM(cache_read_tokens) AS cacheRead,
                        SUM(output_tokens) AS output
                 FROM step_ledger
                 WHERE step_type = 'PLANNER_RESPONSE'
                   AND created_at_ms >= ?
                 GROUP BY modelKey, phaseBucket`;

          const usageRows =
            scope === 'current' && targetConvId
              ? db.prepare(usageSql).all(PRICING_PHASE_DEC_2026_MS, targetConvId, sinceMs)
              : db.prepare(usageSql).all(PRICING_PHASE_DEC_2026_MS, sinceMs);

          const modelAccMap = new Map();
          for (const r of usageRows) {
            const modelName = r.modelKey;
            const isUnrecorded = modelName === '__unrecorded__';
            const uncachedInput = Number(r.uncachedInput || 0);
            const cacheRead = Number(r.cacheRead || 0);
            const output = Number(r.output || 0);
            const phaseAtMs =
              Number(r.phaseBucket) === 0 ? PRICING_PHASE_DEC_2026_MS - 1 : PRICING_PHASE_DEC_2026_MS;
            const partCost = isUnrecorded
              ? 0
              : estimateModelCostUsd(modelName, uncachedInput, cacheRead, output, { atMs: phaseAtMs });
            let acc = modelAccMap.get(modelName);
            if (!acc) {
              acc = {
                model: modelName,
                isUnrecorded,
                calls: 0,
                uncachedInput: 0,
                cacheRead: 0,
                output: 0,
                costUsd: 0,
              };
              modelAccMap.set(modelName, acc);
            }
            acc.calls += Number(r.calls || 0);
            acc.uncachedInput += uncachedInput;
            acc.cacheRead += cacheRead;
            acc.output += output;
            acc.costUsd += partCost;
          }

          tokenModels = Array.from(modelAccMap.values())
            .map((acc) => {
              const totalTokens = acc.uncachedInput + acc.cacheRead + acc.output;
              const totalIn = acc.uncachedInput + acc.cacheRead;
              const cacheHitPct = totalIn > 0 ? Math.round((acc.cacheRead / totalIn) * 100) : 0;
              return {
                model: acc.model,
                calls: acc.calls,
                totalTokens,
                estimatedCostUsd: acc.isUnrecorded ? null : Number(acc.costUsd.toFixed(4)),
                isUnpriced: acc.isUnrecorded,
                uncachedInput: acc.uncachedInput,
                cacheRead: acc.cacheRead,
                output: acc.output,
                cacheHitPct,
              };
            })
            .sort((a, b) => b.totalTokens - a.totalTokens);

          if (dbHasSafetyAuditTable(db, cacheDbPath)) {
            const hasExtraCols = dbHasSafetyAuditExtraCols(db, cacheDbPath);
            const auditAliases = readAuditModelAliases(db);
            const extraAggSelect = hasExtraCols
              ? `SUM(CASE WHEN fallback != 0 THEN 1 ELSE 0 END) AS fallbackCalls,
                 COALESCE(MAX(severity), 0) AS maxSeverity,`
              : `0 AS fallbackCalls,
                 0 AS maxSeverity,`;
            const auditSql =
              scope === 'current' && targetConvId
                ? `SELECT stage,
                          monitor_name,
                          underlying_model,
                          COUNT(*) AS calls,
                          SUM(CASE WHEN triggered != 0 THEN 1 ELSE 0 END) AS triggeredCalls,
                          SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errorCalls,
                          ${extraAggSelect}
                          COALESCE(SUM(duration_ms), 0) AS blockedMs,
                          COALESCE(SUM(input_chars), 0) AS inputChars,
                          COALESCE(SUM(output_chars), 0) AS outputChars,
                          COALESCE(SUM(input_tokens), 0) AS inputTokens,
                          COALESCE(SUM(output_tokens), 0) AS outputTokens
                   FROM safety_audit_ledger
                   WHERE conv_id = ?
                     AND created_at_ms >= ?
                   GROUP BY stage, monitor_name, underlying_model`
                : `SELECT stage,
                          monitor_name,
                          underlying_model,
                          COUNT(*) AS calls,
                          SUM(CASE WHEN triggered != 0 THEN 1 ELSE 0 END) AS triggeredCalls,
                          SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errorCalls,
                          ${extraAggSelect}
                          COALESCE(SUM(duration_ms), 0) AS blockedMs,
                          COALESCE(SUM(input_chars), 0) AS inputChars,
                          COALESCE(SUM(output_chars), 0) AS outputChars,
                          COALESCE(SUM(input_tokens), 0) AS inputTokens,
                          COALESCE(SUM(output_tokens), 0) AS outputTokens
                   FROM safety_audit_ledger
                   WHERE created_at_ms >= ?
                   GROUP BY stage, monitor_name, underlying_model`;
            const auditRows =
              scope === 'current' && targetConvId
                ? db.prepare(auditSql).all(targetConvId, sinceMs)
                : db.prepare(auditSql).all(sinceMs);

            if (auditRows.length > 0) {
              const bySafetyModel = new Map();
              for (const ar of auditRows) {
                const stg = Number(ar.stage || 2);
                const calls = Number(ar.calls || 0);
                if (calls <= 0) continue;
                const inTok = Math.max(0, Number(ar.inputTokens || 0));
                const outTok = Math.max(0, Number(ar.outputTokens || 0));
                const inChars = Math.max(0, Number(ar.inputChars || 0));
                const outChars = Math.max(0, Number(ar.outputChars || 0));
                const resolved = resolveSafetyModelDisplayId(
                  ar.underlying_model,
                  ar.monitor_name,
                  auditAliases
                );
                const refCost = estimateSafetyAuditCostUsd(
                  stg,
                  resolved.resolvedModel || ar.underlying_model,
                  inTok,
                  outTok
                );
                let acc = bySafetyModel.get(resolved.safetyModelId);
                if (!acc) {
                  acc = {
                    safetyModelId: resolved.safetyModelId,
                    resolvedModel: resolved.resolvedModel,
                    rawModel: resolved.rawModel,
                    monitorName: String(ar.monitor_name || ''),
                    stage: stg,
                    calls: 0,
                    triggeredCalls: 0,
                    fallbackCalls: 0,
                    errorCalls: 0,
                    maxSeverity: 0,
                    blockedMs: 0,
                    inputChars: 0,
                    outputChars: 0,
                    inputTokens: 0,
                    outputTokens: 0,
                    refCostUsd: 0,
                  };
                  bySafetyModel.set(resolved.safetyModelId, acc);
                }
                if (stg > acc.stage) acc.stage = stg;
                acc.calls += calls;
                acc.triggeredCalls += Number(ar.triggeredCalls || 0);
                acc.fallbackCalls += Number(ar.fallbackCalls || 0);
                acc.errorCalls += Number(ar.errorCalls || 0);
                acc.maxSeverity = Math.max(acc.maxSeverity, Number(ar.maxSeverity || 0));
                acc.blockedMs += Math.max(0, Number(ar.blockedMs || 0));
                acc.inputChars += inChars;
                acc.outputChars += outChars;
                acc.inputTokens += inTok;
                acc.outputTokens += outTok;
                acc.refCostUsd += refCost;
              }

              for (const acc of bySafetyModel.values()) {
                if (acc.calls <= 0) continue;
                tokenModels.push({
                  model: acc.safetyModelId,
                  totalTokens: acc.inputTokens + acc.outputTokens,
                  estimatedCostUsd: null,
                  isUnpriced: true,
                  isEstimated: true,
                  isSafetyAudit: true,
                  uncachedInput: acc.inputTokens,
                  cacheRead: 0,
                  output: acc.outputTokens,
                  cacheHitPct: 0,
                  auditMeta: {
                    calls: acc.calls,
                    stage: acc.stage,
                    rawModel: acc.rawModel,
                    resolvedModel: acc.resolvedModel,
                    monitorName: acc.monitorName,
                    triggeredCalls: acc.triggeredCalls,
                    fallbackCalls: acc.fallbackCalls,
                    errorCalls: acc.errorCalls,
                    maxSeverity: acc.maxSeverity,
                    blockedMs: acc.blockedMs,
                    avgDurationMs: acc.calls > 0 ? Math.round(acc.blockedMs / acc.calls) : 0,
                    inputChars: acc.inputChars,
                    outputChars: acc.outputChars,
                    estInputLower: Math.round(acc.inputChars / 4),
                    estInputUpper: Math.round(acc.inputChars / 3),
                    estOutputLower: Math.round(acc.outputChars / 4),
                    estOutputUpper: Math.round(acc.outputChars / 3),
                    estimatedRefCostUsd: Number(acc.refCostUsd.toFixed(4)),
                  },
                });
              }
              tokenModels.sort((a, b) => b.totalTokens - a.totalTokens);
            }
          }
        }
      } catch {
        // Transient SQLITE_BUSY or schema initialization race: degrade gracefully to empty telemetry
      }
    }

    // Build honest context pie segments preserving totalUsed exactness
    const totalUsed = targetRow ? Number(targetRow.latest_context_tokens || 0) : 0;
    let segments;
    if (totalUsed <= 0) {
      segments = {
        systemBase: 0,
        rulesAddon: 0,
        userHistory: 0,
        toolsAndOutputs: 0,
        remaining: windowCap,
      };
    } else {
      const systemBase = Math.min(totalUsed, BASE_SYSTEM_ESTIMATE);
      const afterBase = totalUsed - systemBase;
      const rulesAddon = Math.min(afterBase, rulesAddonTokens);
      const rest = Math.max(0, afterBase - rulesAddon);

      const uChars = Number(targetRow?.user_chars_total || 0);
      const tChars = Number(targetRow?.tool_chars_total || 0);
      const totalChars = uChars + tChars;
      const userShare = totalChars > 0 ? uChars / totalChars : 0.42;
      const userHistory = Math.round(rest * userShare);
      const toolsAndOutputs = Math.max(0, rest - userHistory);
      const remaining = Math.max(0, windowCap - totalUsed);

      segments = {
        systemBase,
        rulesAddon,
        userHistory,
        toolsAndOutputs,
        remaining,
      };
    }

    const grandTotalTokens = tokenModels.reduce((acc, m) => acc + m.totalTokens, 0);
    const grandCostUsd = tokenModels.reduce(
      (acc, m) => acc + (!m.isUnpriced && typeof m.estimatedCostUsd === 'number' ? m.estimatedCostUsd : 0),
      0
    );
    for (const m of tokenModels) {
      m.sharePct =
        grandTotalTokens > 0
          ? Number(((m.totalTokens / grandTotalTokens) * 100).toFixed(1))
          : 0;
    }

    const activeRow = targetRow || {};
    const hasSelectedConv = Boolean(targetConvId);
    const isEmptySelectedConv = Boolean(targetConvId && !targetRow);
    const rowIn = Number(activeRow.latest_uncached_input || 0);
    const rowCache = Number(activeRow.latest_cache_read || 0);
    const rowTotalIn = rowIn + rowCache;
    const firstRegularModel = tokenModels.find((m) => !m.isSafetyAudit);
    const globalTodayHit = firstRegularModel ? firstRegularModel.cacheHitPct : 0;
    const cacheHitPct = isEmptySelectedConv
      ? 0
      : rowTotalIn > 0
        ? Math.round((rowCache / rowTotalIn) * 100)
        : hasSelectedConv
          ? 0
          : globalTodayHit;

    // Never borrow another conversation's model or speed when a specific conversation is active.
    // Prefer authoritative upstream `responseModel` (`gen_metadata.#1.#19`) over transcript's requested slug.
    const modelSourceRow = isEmptySelectedConv
      ? null
      : activeRow.latest_upstream_model || activeRow.latest_model
        ? activeRow
        : hasSelectedConv
          ? null
          : latestModelRow || null;
    const rawUpstreamFromGen =
      typeof modelSourceRow?.latest_upstream_model === 'string' && modelSourceRow.latest_upstream_model.trim()
        ? modelSourceRow.latest_upstream_model.trim()
        : null;
    const rawTranscriptModel =
      typeof modelSourceRow?.latest_model === 'string' && modelSourceRow.latest_model.trim()
        ? modelSourceRow.latest_model.trim()
        : null;
    const requestedModelId = rawUpstreamFromGen
      ? (typeof modelSourceRow?.latest_requested_model === 'string' && modelSourceRow.latest_requested_model.trim()
          ? modelSourceRow.latest_requested_model.trim()
          : rawTranscriptModel)
      : null;
    const requestedModelLabel =
      typeof modelSourceRow?.latest_requested_label === 'string' && modelSourceRow.latest_requested_label.trim()
        ? modelSourceRow.latest_requested_label.trim()
        : null;

    const upstreamModelId = isEmptySelectedConv
      ? null
      : rawUpstreamFromGen || rawTranscriptModel || null;
    const upstreamModelSource = !upstreamModelId
      ? null
      : rawUpstreamFromGen
        ? 'conv_db_gen_metadata'
        : 'transcript_log';

    // Compare upstream responseModel strictly against the step's actual requested model from conv DB
    // (the legacy plugin-level defaultModel launch preference has been removed).
    const comparisonBaseline =
      rawUpstreamFromGen && (requestedModelId || requestedModelLabel)
        ? { id: requestedModelId || requestedModelLabel, label: requestedModelLabel || undefined }
        : null;
    const upstreamModelStatus = classifyUpstreamModelStatus(
      comparisonBaseline,
      upstreamModelId
    );

    const topConsumers =
      targetConvId && totalUsed > 0 && db
        ? queryContextHotspotsFromDb(db, {
            convId: targetConvId,
            totalUsed,
            appDataDir: opts.appDataDir || inferAppDataDirFromCacheDb(cacheDbPath),
            limit: 5,
          })
        : [];

    const etagSeed = `${scanEtag}|${targetConvId}|${isExplicitConvId ? 1 : 0}|${scope}|${range}|${windowCap}|${rulesAddonTokens}|${prefs.activePromptId || ''}|${upstreamModelId || ''}|${upstreamModelStatus}`;
    const etag = crypto.createHash('sha1').update(etagSeed).digest('hex').slice(0, 12);

    return {
      etag,
      activeConvId: targetConvId,
      contextPie: {
        conversationId: targetConvId,
        windowCap,
        totalUsed,
        percent: windowCap > 0 ? Math.round((totalUsed / windowCap) * 100) : 0,
        segments,
        configuredRulesTokens: rulesAddonTokens,
        isRulesEstimated: true,
        topConsumers,
      },
      tokenUsage: {
        scope,
        range,
        totalTokens: grandTotalTokens,
        estimatedApiRefCostUsd: Number(grandCostUsd.toFixed(2)),
        models: tokenModels,
      },
      runtimeTelemetry: {
        latestTokPerSec: isEmptySelectedConv
          ? null
          : activeRow.latest_speed_tok_s ?? (hasSelectedConv ? null : latestSpeedRow?.latest_speed_tok_s ?? null),
        avgTokPerSec: isEmptySelectedConv
          ? null
          : activeRow.avg_speed_tok_s ?? (hasSelectedConv ? null : latestSpeedRow?.avg_speed_tok_s ?? null),
        speedSource: isEmptySelectedConv
          ? null
          : activeRow.speed_source ?? (hasSelectedConv ? null : latestSpeedRow?.speed_source ?? null),
        latestInputTokens: isEmptySelectedConv ? 0 : rowTotalIn,
        latestUncachedInputTokens: isEmptySelectedConv ? 0 : rowIn,
        latestCacheReadTokens: isEmptySelectedConv ? 0 : rowCache,
        latestOutputTokens: isEmptySelectedConv ? 0 : Math.max(0, Number(activeRow.latest_output_tokens || 0)),
        latestStepAtMs: isEmptySelectedConv ? 0 : Math.max(0, Number(activeRow.last_step_at_ms || 0)),
        upstreamModelId,
        upstreamModelStatus,
        upstreamModelSource,
        requestedModelId,
        requestedModelLabel,
        cacheHitPct,
        idleCacheGuard: computeIdleCacheGuard({
          totalUsed,
          latestStepAtMs: isEmptySelectedConv ? 0 : Math.max(0, Number(activeRow.last_step_at_ms || 0)),
          activeConvId: targetConvId,
        }),
      },
      availableModelsFromLogs,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
    }
  }
}

/**
 * Batch-query lightweight context ring metrics for up to 16 recent top-level conversations
 * so multi-window Antigravity hosts can display independent per-window HUD rings.
 */
export function queryBatchConvHudMetrics(cacheDbPath, sessions = [], windowCap = 512000) {
  if (!Array.isArray(sessions) || sessions.length === 0) return [];
  const cap = Number(windowCap) || 512000;
  const top = sessions.filter((s) => s && s.id).slice(0, 16);
  if (top.length === 0) return [];

  const db = openReadOnlyCacheDb(cacheDbPath);
  const byId = new Map();
  if (db) {
    try {
      const upstreamSelect = dbHasUpstreamModelCols(db, cacheDbPath)
        ? 'latest_upstream_model'
        : 'NULL AS latest_upstream_model';
      const ids = top.map((s) => String(s.id));
      const placeholders = ids.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT conv_id, latest_model, ${upstreamSelect}, latest_context_tokens, latest_speed_tok_s,
                  latest_uncached_input, latest_cache_read
           FROM conv_latest_metrics
           WHERE conv_id IN (${placeholders})`,
        )
        .all(...ids);
      for (const r of rows) {
        if (r && r.conv_id) byId.set(String(r.conv_id), r);
      }
    } catch {
      // Non-fatal SQLite read error
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  return top.map((s) => {
    const row = byId.get(String(s.id));
    const used = Math.max(0, Math.round(Number(row?.latest_context_tokens || 0)));
    const percent = cap > 0 ? Math.max(0, Math.round((used / cap) * 100)) : 0;
    const rawSpeed = Number(row?.latest_speed_tok_s);
    const tokPerSec = Number.isFinite(rawSpeed) && rawSpeed > 0 ? Math.round(rawSpeed * 10) / 10 : null;
    const uncachedIn = Number(row?.latest_uncached_input || 0);
    const cacheRead = Number(row?.latest_cache_read || 0);
    const totalIn = uncachedIn + cacheRead;
    const cacheHitPct = totalIn > 0 ? Math.max(0, Math.min(100, Math.round((cacheRead / totalIn) * 100))) : null;
    return {
      id: String(s.id),
      title: String(s.title || '').trim(),
      workspace: String(s.workspace || '').trim(),
      percent,
      totalUsed: used,
      windowCap: cap,
      tokPerSec,
      cacheHitPct,
      upstreamModelId:
        (typeof row?.latest_upstream_model === 'string' && row.latest_upstream_model.trim()) ||
        (typeof row?.latest_model === 'string' ? row.latest_model.trim() : ''),
    };
  });
}

function classifyRequestStatus(stepType, rawStatus, errorText) {
  const upper = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : '';
  const err = typeof errorText === 'string' ? errorText.trim() : '';
  if (stepType === 'ERROR_MESSAGE' || upper === 'ERROR') {
    if (/stream\s+was\s+interrupted/i.test(err)) {
      return { status: 'error', statusLabel: '流中断' };
    }
    if (/\battempt\s+\d+/i.test(err)) {
      return { status: 'error', statusLabel: '重试失败' };
    }
    return { status: 'error', statusLabel: '失败' };
  }
  if (upper === 'RUNNING') {
    return { status: 'running', statusLabel: '进行中' };
  }
  return { status: 'ok', statusLabel: '成功' };
}

/**
 * Query paginated per-request LLM call records from telemetry_cache.db (step_ledger).
 * Strictly honest: TTFT (ttftMs) is returned as null unless exposed by host logs.
 */
export function queryRequestLogs(cacheDbPath, opts = {}) {
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const scope = opts.scope === 'global' ? 'global' : 'current';
  const range = ['today', '7d', '30d'].includes(opts.range) ? opts.range : 'today';
  const convId = typeof opts.convId === 'string' ? opts.convId.trim() : '';
  const modelFilter = typeof opts.model === 'string' ? opts.model.trim() : '';
  const statusFilter = ['all', 'ok', 'error', 'cache_drop'].includes(opts.status)
    ? opts.status
    : 'all';
  const limit = Math.max(1, Math.min(200, Math.trunc(Number(opts.limit) || 80)));
  const offset = Math.max(0, Math.trunc(Number(opts.offset) || 0));
  const convTitleMap = opts.convTitleMap instanceof Map ? opts.convTitleMap : null;

  const emptySummary = {
    totalCount: 0,
    okCount: 0,
    errorCount: 0,
    cacheDropCount: 0,
    totalInput: 0,
    uncachedInput: 0,
    cacheRead: 0,
    totalOutput: 0,
    avgCacheHitPct: null,
    estimatedCostUsd: 0,
    hasUnpriced: false,
    avgTokPerSec: null,
  };

  if (scope === 'current' && (!convId || convId === '__new_conversation__')) {
    return {
      ok: true,
      scope,
      range,
      convId,
      model: modelFilter,
      status: statusFilter,
      limit,
      offset,
      totalCount: 0,
      hasMore: false,
      summary: emptySummary,
      models: [],
      items: [],
    };
  }

  const db = openReadOnlyCacheDb(cacheDbPath);
  if (!db) {
    return {
      ok: true,
      scope,
      range,
      convId,
      model: modelFilter,
      status: statusFilter,
      limit,
      offset,
      totalCount: 0,
      hasMore: false,
      summary: emptySummary,
      models: [],
      items: [],
    };
  }

  try {
    const cols = new Set(
      db
        .prepare(`PRAGMA table_info(step_ledger)`)
        .all()
        .map((c) => String(c.name || '').toLowerCase())
    );
    const hasStatus = cols.has('status');
    const hasErrorText = cols.has('error_text');
    const hasTtft = cols.has('ttft_ms');
    const hasThinkingTokens = cols.has('thinking_tokens');
    const hasUpstreamModel = cols.has('upstream_model');
    const hasRequestedLabel = cols.has('requested_model_label');

    const statusSelect = hasStatus ? 'status' : 'NULL AS status';
    const errorSelect = hasErrorText ? 'error_text' : 'NULL AS error_text';
    const ttftSelect = hasTtft ? 'ttft_ms' : 'NULL AS ttft_ms';
    const thinkingSelect = hasThinkingTokens ? 'thinking_tokens' : 'NULL AS thinking_tokens';
    const upstreamSelect = hasUpstreamModel ? 'upstream_model' : 'NULL AS upstream_model';
    const requestedLabelSelect = hasRequestedLabel
      ? 'requested_model_label'
      : 'NULL AS requested_model_label';
    const isErrorExpr = hasStatus
      ? `(step_type = 'ERROR_MESSAGE' OR UPPER(COALESCE(status, '')) = 'ERROR')`
      : `(step_type = 'ERROR_MESSAGE')`;

    const sinceMs = getRangeStartMs(range, nowMs);

    const reqEffectiveModelExpr = hasUpstreamModel
      ? `COALESCE(NULLIF(TRIM(upstream_model), ''), NULLIF(TRIM(model), ''))`
      : `NULLIF(TRIM(model), '')`;

    // 1. Available models in scope + range (independent of model/status filter so dropdown stays complete)
    const scopeWhere = [`step_type IN ('PLANNER_RESPONSE', 'ERROR_MESSAGE')`, `created_at_ms >= ?`];
    const scopeParams = [sinceMs];
    if (scope === 'current') {
      scopeWhere.push(`conv_id = ?`);
      scopeParams.push(convId);
    }
    const modelsSql = `
      SELECT CASE
               WHEN ${reqEffectiveModelExpr} IS NOT NULL THEN ${reqEffectiveModelExpr}
               WHEN step_type = 'PLANNER_RESPONSE' THEN '__unrecorded__'
               ELSE ''
             END AS modelKey,
             COUNT(*) AS calls
      FROM step_ledger
      WHERE ${scopeWhere.join(' AND ')}
      GROUP BY modelKey
      ORDER BY calls DESC
    `;
    const models = db
      .prepare(modelsSql)
      .all(...scopeParams)
      .filter((r) => Boolean(r.modelKey))
      .map((r) => ({ id: String(r.modelKey), calls: Number(r.calls || 0) }));

    const hasSafetyAudit = dbHasSafetyAuditTable(db, cacheDbPath);
    const hasSafetyExtraCols = hasSafetyAudit && dbHasSafetyAuditExtraCols(db, cacheDbPath);
    const auditAliases = hasSafetyAudit ? readAuditModelAliases(db) : null;
    const auditScopeWhere = [`created_at_ms >= ?`];
    const auditScopeParams = [sinceMs];
    if (scope === 'current') {
      auditScopeWhere.push(`conv_id = ?`);
      auditScopeParams.push(convId);
    }
    const auditPairsByDisplayId = new Map();
    if (hasSafetyAudit) {
      const auditModelRows = db
        .prepare(
          `SELECT monitor_name, underlying_model, COUNT(*) AS calls
           FROM safety_audit_ledger
           WHERE ${auditScopeWhere.join(' AND ')}
           GROUP BY monitor_name, underlying_model`
        )
        .all(...auditScopeParams);
      const callsBySafetyId = new Map();
      for (const r of auditModelRows) {
        const mon = String(r.monitor_name || '');
        const rawM = String(r.underlying_model || '');
        const calls = Number(r.calls || 0);
        if (calls <= 0) continue;
        const { safetyModelId } = resolveSafetyModelDisplayId(rawM, mon, auditAliases);
        callsBySafetyId.set(safetyModelId, (callsBySafetyId.get(safetyModelId) || 0) + calls);
        if (!auditPairsByDisplayId.has(safetyModelId)) {
          auditPairsByDisplayId.set(safetyModelId, []);
        }
        auditPairsByDisplayId.get(safetyModelId).push({ mon, rawM });
      }
      if (callsBySafetyId.size > 0) {
        for (const [sid, calls] of callsBySafetyId.entries()) {
          models.push({ id: sid, calls });
        }
        models.sort((a, b) => b.calls - a.calls);
      }
    }

    const isFilteringSafety = isSafetyAuditModelId(modelFilter);
    const includeStepRows = !isFilteringSafety;
    let includeAuditRows =
      statusFilter !== 'cache_drop' && hasSafetyAudit && (!modelFilter || isFilteringSafety);

    // 2. Filtered predicates
    const whereParts = [...scopeWhere];
    const params = [...scopeParams];

    if (statusFilter === 'ok') {
      whereParts.push(`step_type = 'PLANNER_RESPONSE' AND NOT ${isErrorExpr}`);
    } else if (statusFilter === 'error') {
      whereParts.push(isErrorExpr);
    } else if (statusFilter === 'cache_drop') {
      whereParts.push(`step_type = 'PLANNER_RESPONSE'`);
    }

    if (modelFilter && includeStepRows) {
      if (modelFilter === '__unrecorded__') {
        whereParts.push(`(${reqEffectiveModelExpr} IS NULL) AND step_type = 'PLANNER_RESPONSE'`);
      } else {
        whereParts.push(`COALESCE(${reqEffectiveModelExpr}, '') = ?`);
        params.push(modelFilter);
      }
    }

    const whereSql = whereParts.join(' AND ');

    const auditWhereParts = [...auditScopeWhere];
    const auditParams = [...auditScopeParams];
    if (statusFilter === 'ok') {
      auditWhereParts.push(`status = 'ok'`);
    } else if (statusFilter === 'error') {
      auditWhereParts.push(`status != 'ok'`);
    }
    if (includeAuditRows && isFilteringSafety && modelFilter !== SAFETY_AUDIT_MODEL_ID) {
      const matchedPairs = auditPairsByDisplayId.get(modelFilter) || [];
      if (matchedPairs.length === 0) {
        includeAuditRows = false;
      } else {
        const pairExprs = [];
        for (const p of matchedPairs) {
          pairExprs.push(`(monitor_name = ? AND underlying_model = ?)`);
          auditParams.push(p.mon, p.rawM);
        }
        auditWhereParts.push(`(${pairExprs.join(' OR ')})`);
      }
    }
    const auditWhereSql = auditWhereParts.join(' AND ');

    // 3. Aggregate summary across all matching rows
    let totalCount = 0;
    let errorCount = 0;
    let uncachedInput = 0;
    let cacheRead = 0;
    let stepTotalInput = 0;
    let totalOutput = 0;
    let speedOutSum = 0;
    let speedDurMsSum = 0;
    let estimatedCostUsd = 0;
    let hasUnpriced = false;

    if (includeStepRows) {
      const aggRow = db
        .prepare(
          `SELECT COUNT(*) AS totalCount,
                  SUM(CASE WHEN ${isErrorExpr} THEN 1 ELSE 0 END) AS errorCount,
                  COALESCE(SUM(input_tokens), 0) AS sumUncachedIn,
                  COALESCE(SUM(cache_read_tokens), 0) AS sumCacheRead,
                  COALESCE(SUM(output_tokens), 0) AS sumOutput,
                  COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 500 AND output_tokens > 0 THEN output_tokens ELSE 0 END), 0) AS speedOutSum,
                  COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 500 AND output_tokens > 0 THEN duration_ms ELSE 0 END), 0) AS speedDurMsSum
           FROM step_ledger
           WHERE ${whereSql}`
        )
        .get(...params);

      const costRows = db
        .prepare(
          `SELECT COALESCE(${reqEffectiveModelExpr}, '__unrecorded__') AS modelKey,
                  CASE WHEN created_at_ms < ? THEN 0 ELSE 1 END AS phaseBucket,
                  step_type,
                  COALESCE(SUM(input_tokens), 0) AS sumUncachedIn,
                  COALESCE(SUM(cache_read_tokens), 0) AS sumCacheRead,
                  COALESCE(SUM(output_tokens), 0) AS sumOutput
           FROM step_ledger
           WHERE ${whereSql}
           GROUP BY modelKey, phaseBucket, step_type`
        )
        .all(PRICING_PHASE_DEC_2026_MS, ...params);

      for (const cr of costRows) {
        const mKey = String(cr.modelKey || '');
        const uIn = Number(cr.sumUncachedIn || 0);
        const cRead = Number(cr.sumCacheRead || 0);
        const out = Number(cr.sumOutput || 0);
        if (uIn === 0 && cRead === 0 && out === 0) continue;
        if (!mKey || mKey === '__unrecorded__') {
          hasUnpriced = true;
        } else {
          const phaseAtMs =
            Number(cr.phaseBucket) === 0 ? PRICING_PHASE_DEC_2026_MS - 1 : PRICING_PHASE_DEC_2026_MS;
          estimatedCostUsd += estimateModelCostUsd(mKey, uIn, cRead, out, { atMs: phaseAtMs });
        }
      }

      const stepUIn = Number(aggRow?.sumUncachedIn || 0);
      const stepCRead = Number(aggRow?.sumCacheRead || 0);
      totalCount += Number(aggRow?.totalCount || 0);
      errorCount += Number(aggRow?.errorCount || 0);
      uncachedInput += stepUIn;
      cacheRead += stepCRead;
      stepTotalInput += stepUIn + stepCRead;
      totalOutput += Number(aggRow?.sumOutput || 0);
      speedOutSum += Number(aggRow?.speedOutSum || 0);
      speedDurMsSum += Number(aggRow?.speedDurMsSum || 0);
    }

    if (includeAuditRows) {
      const auditAggRow = db
        .prepare(
          `SELECT COUNT(*) AS totalCount,
                  SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errorCount,
                  COALESCE(SUM(input_tokens), 0) AS sumIn,
                  COALESCE(SUM(output_tokens), 0) AS sumOut,
                  COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 500 AND output_tokens > 0 THEN output_tokens ELSE 0 END), 0) AS speedOutSum,
                  COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 500 AND output_tokens > 0 THEN duration_ms ELSE 0 END), 0) AS speedDurMsSum
           FROM safety_audit_ledger
           WHERE ${auditWhereSql}`
        )
        .get(...auditParams);

      // Option B: safety audit token estimates do NOT pollute summary.estimatedCostUsd or summary.hasUnpriced
      totalCount += Number(auditAggRow?.totalCount || 0);
      errorCount += Number(auditAggRow?.errorCount || 0);
      uncachedInput += Number(auditAggRow?.sumIn || 0);
      totalOutput += Number(auditAggRow?.sumOut || 0);
      speedOutSum += Number(auditAggRow?.speedOutSum || 0);
      speedDurMsSum += Number(auditAggRow?.speedDurMsSum || 0);
    }

    const okCount = Math.max(0, totalCount - errorCount);
    const totalInput = uncachedInput + cacheRead;
    const avgCacheHitPct = stepTotalInput > 0 ? Math.round((cacheRead / stepTotalInput) * 100) : null;
    const avgTokPerSec =
      speedDurMsSum > 0 && speedOutSum > 0
        ? Number((speedOutSum / (speedDurMsSum / 1000)).toFixed(1))
        : null;

    // 4. Paginated per-request rows
    const mapStepRow = (r) => {
      const rawModel = typeof r.model === 'string' && r.model.trim() ? r.model.trim() : '';
      const rawUpstream =
        typeof r.upstream_model === 'string' && r.upstream_model.trim() ? r.upstream_model.trim() : '';
      const rawReqLabel =
        typeof r.requested_model_label === 'string' && r.requested_model_label.trim()
          ? r.requested_model_label.trim()
          : '';
      const isPlanner = r.step_type === 'PLANNER_RESPONSE';
      const effectiveModel = rawUpstream || rawModel;
      const modelDisplayKey = effectiveModel || (isPlanner ? '__unrecorded__' : '');
      const uIn = Math.max(0, Number(r.input_tokens || 0));
      const cRead = Math.max(0, Number(r.cache_read_tokens || 0));
      const totalIn = uIn + cRead;
      const out = Math.max(0, Number(r.output_tokens || 0));
      const rawThink = r.thinking_tokens !== null && r.thinking_tokens !== undefined ? Number(r.thinking_tokens) : NaN;
      const thinkingTokens =
        Number.isFinite(rawThink) && rawThink >= 0 ? Math.min(out, Math.trunc(rawThink)) : null;
      const visibleOutput = thinkingTokens !== null ? Math.max(0, out - thinkingTokens) : null;
      const thinkingPct =
        thinkingTokens !== null && out > 0 ? Math.round((thinkingTokens / out) * 100) : null;
      const cacheHitPct = totalIn > 0 ? Math.round((cRead / totalIn) * 100) : null;

      const rawDur = Number(r.duration_ms);
      const durationMs = Number.isFinite(rawDur) && rawDur > 0 ? Math.trunc(rawDur) : null;
      const rawTtft = Number(r.ttft_ms);
      const ttftMs = Number.isFinite(rawTtft) && rawTtft > 0 ? Math.trunc(rawTtft) : null;
      const tokPerSec =
        durationMs && durationMs >= 500 && out > 0
          ? Number((out / (durationMs / 1000)).toFixed(1))
          : null;

      const errText = typeof r.error_text === 'string' ? r.error_text.trim() : '';
      const { status: rowStatus, statusLabel } = classifyRequestStatus(
        r.step_type,
        r.status,
        errText
      );

      let costUsd = null;
      if (totalIn === 0 && out === 0) {
        costUsd = rowStatus === 'error' ? 0 : null;
      } else if (effectiveModel) {
        costUsd = estimateModelCostUsd(effectiveModel, uIn, cRead, out, {
          atMs: Number(r.created_at_ms || 0),
        });
      }

      const convMeta = convTitleMap ? convTitleMap.get(String(r.conv_id)) : null;

      return {
        convId: String(r.conv_id || ''),
        convTitle: convMeta?.title || '',
        convWorkspace: convMeta?.workspace || '',
        stepIndex: Number(r.step_index || 0),
        createdAtMs: Number(r.created_at_ms || 0),
        model: modelDisplayKey,
        upstreamModel: rawUpstream || null,
        requestedModel: rawModel || null,
        requestedModelLabel: rawReqLabel || null,
        uncachedInput: uIn,
        cacheRead: cRead,
        totalInput: totalIn,
        output: out,
        thinkingTokens,
        visibleOutput,
        thinkingPct,
        cacheHitPct,
        cacheDropReason: null,
        estimatedCostUsd: costUsd,
        ttftMs,
        durationMs,
        tokPerSec,
        status: rowStatus,
        statusLabel,
        errorText: errText,
        toolCallsCount: Number(r.tool_calls_count || 0),
      };
    };

    const mapAuditRow = (r) => {
      const stage = Number(r.audit_stage ?? r.stage ?? 2);
      const underlyingModel = String(r.upstream_model ?? r.underlying_model ?? '').trim();
      const monitorName = String(r.model ?? r.monitor_name ?? '').trim();
      const resolved = resolveSafetyModelDisplayId(underlyingModel, monitorName, auditAliases);
      const uIn = Math.max(0, Number(r.input_tokens || 0));
      const out = Math.max(0, Number(r.output_tokens || 0));
      const inputChars = Math.max(0, Number(r.audit_input_chars ?? r.input_chars ?? 0));
      const outputChars = Math.max(0, Number(r.audit_output_chars ?? r.output_chars ?? 0));
      const rawDur = Number(r.duration_ms);
      const durationMs = Number.isFinite(rawDur) && rawDur > 0 ? Math.trunc(rawDur) : null;
      const rawTtft = Number(r.ttft_ms);
      const ttftMs = Number.isFinite(rawTtft) && rawTtft > 0 ? Math.trunc(rawTtft) : null;
      const tokPerSec =
        durationMs && durationMs >= 500 && out > 0
          ? Number((out / (durationMs / 1000)).toFixed(1))
          : null;
      const rawStatus = String(r.status || 'ok').toLowerCase();
      const triggered = Boolean(Number(r.audit_triggered ?? r.triggered ?? 0));
      const severity = Math.max(0, Number(r.audit_severity ?? r.severity ?? 0));
      const confidence = Math.max(0, Number(r.audit_confidence ?? r.confidence ?? 0));
      const fallback = Boolean(Number(r.audit_fallback ?? r.fallback ?? 0));
      const triggerRule =
        typeof (r.audit_trigger_rule ?? r.trigger_rule) === 'string'
          ? String(r.audit_trigger_rule ?? r.trigger_rule).trim()
          : '';
      const reason =
        typeof (r.audit_reason ?? r.reason) === 'string'
          ? String(r.audit_reason ?? r.reason).trim()
          : '';
      const errText = typeof r.error_text === 'string' ? r.error_text.trim() : '';

      let rowStatus = 'ok';
      let statusLabel = '放行';
      if (rawStatus === 'rate_limited' || /(?:^|\b)429(?:\b|$)|resource_exhausted/i.test(errText)) {
        rowStatus = 'error';
        statusLabel = '429 限流';
      } else if (rawStatus !== 'ok') {
        rowStatus = 'error';
        statusLabel = '失败';
      } else if (triggered) {
        statusLabel = stage === 3 ? '拦截' : '升级复审';
      } else if (fallback) {
        statusLabel = '降级放行';
      }

      const auditRefCostUsd =
        uIn === 0 && out === 0
          ? 0
          : estimateSafetyAuditCostUsd(stage, resolved.resolvedModel || underlyingModel, uIn, out);
      const convMeta = convTitleMap && r.conv_id ? convTitleMap.get(String(r.conv_id)) : null;

      return {
        convId: String(r.conv_id || ''),
        convTitle: convMeta?.title || '',
        convWorkspace: convMeta?.workspace || '',
        stepIndex: 0,
        createdAtMs: Number(r.created_at_ms || 0),
        model: resolved.safetyModelId,
        isSafetyAudit: true,
        isEstimated: true,
        auditStage: stage,
        auditMonitor: monitorName,
        auditRawModel: underlyingModel || null,
        auditInputChars: inputChars,
        auditOutputChars: outputChars,
        auditTriggered: triggered,
        auditSeverity: severity,
        auditConfidence: confidence,
        auditFallback: fallback,
        auditTriggerRule: triggerRule,
        auditReason: reason,
        auditRefCostUsd,
        upstreamModel: resolved.resolvedModel || underlyingModel || null,
        requestedModel: monitorName || null,
        requestedModelLabel: null,
        uncachedInput: uIn,
        cacheRead: 0,
        totalInput: uIn,
        output: out,
        thinkingTokens: null,
        visibleOutput: null,
        thinkingPct: null,
        cacheHitPct: null,
        cacheDropReason: null,
        estimatedCostUsd: null,
        ttftMs,
        durationMs,
        tokPerSec,
        status: rowStatus,
        statusLabel,
        errorText: errText || reason,
        toolCallsCount: 0,
      };
    };

    const auditExtraSelect = hasSafetyExtraCols
      ? `severity, confidence, fallback, trigger_rule`
      : `0 AS severity, 0 AS confidence, 0 AS fallback, NULL AS trigger_rule`;
    const auditExtraUnionStep = `0 AS audit_severity, 0 AS audit_confidence, 0 AS audit_fallback, NULL AS audit_trigger_rule`;
    const auditExtraUnionAudit = hasSafetyExtraCols
      ? `severity AS audit_severity, confidence AS audit_confidence, fallback AS audit_fallback, trigger_rule AS audit_trigger_rule`
      : `0 AS audit_severity, 0 AS audit_confidence, 0 AS audit_fallback, NULL AS audit_trigger_rule`;

    let items = [];
    const fetchLimit =
      statusFilter === 'cache_drop' ? Math.min(1200, Math.max(400, (offset + limit) * 6)) : limit;
    const fetchOffset = statusFilter === 'cache_drop' ? 0 : offset;

    if (includeStepRows && !includeAuditRows) {
      const pageRows = db
        .prepare(
          `SELECT conv_id, step_index, step_type, created_at_ms, model,
                  ${upstreamSelect}, ${requestedLabelSelect},
                  input_tokens, cache_read_tokens, output_tokens, tool_calls_count,
                  duration_ms, ${statusSelect}, ${errorSelect}, ${ttftSelect}, ${thinkingSelect}
           FROM step_ledger
           WHERE ${whereSql}
           ORDER BY created_at_ms DESC, step_index DESC
           LIMIT ? OFFSET ?`
        )
        .all(...params, fetchLimit, fetchOffset);
      items = pageRows.map(mapStepRow);
    } else if (!includeStepRows && includeAuditRows) {
      const auditPageRows = db
        .prepare(
          `SELECT conv_id, created_at_ms, stage, monitor_name, underlying_model,
                  input_chars, output_chars, input_tokens, output_tokens,
                  ttft_ms, duration_ms, triggered, status, reason, error_text,
                  ${auditExtraSelect}
           FROM safety_audit_ledger
           WHERE ${auditWhereSql}
           ORDER BY created_at_ms DESC
           LIMIT ? OFFSET ?`
        )
        .all(...auditParams, limit, offset);
      items = auditPageRows.map(mapAuditRow);
    } else if (includeStepRows && includeAuditRows) {
      const unionRows = db
        .prepare(
          `SELECT * FROM (
             SELECT 'step' AS row_kind,
                    conv_id, step_index, step_type, created_at_ms, model,
                    ${upstreamSelect}, ${requestedLabelSelect},
                    input_tokens, cache_read_tokens, output_tokens, tool_calls_count,
                    duration_ms, ${statusSelect}, ${errorSelect}, ${ttftSelect}, ${thinkingSelect},
                    NULL AS audit_stage, 0 AS audit_input_chars, 0 AS audit_output_chars,
                    0 AS audit_triggered, NULL AS audit_reason,
                    ${auditExtraUnionStep}
             FROM step_ledger
             WHERE ${whereSql}
             UNION ALL
             SELECT 'audit' AS row_kind,
                    conv_id, 0 AS step_index, 'SAFETY_AUDIT' AS step_type, created_at_ms,
                    monitor_name AS model, underlying_model AS upstream_model, NULL AS requested_model_label,
                    input_tokens, 0 AS cache_read_tokens, output_tokens, 0 AS tool_calls_count,
                    duration_ms, status, error_text, ttft_ms, NULL AS thinking_tokens,
                    stage AS audit_stage, input_chars AS audit_input_chars, output_chars AS audit_output_chars,
                    triggered AS audit_triggered, reason AS audit_reason,
                    ${auditExtraUnionAudit}
             FROM safety_audit_ledger
             WHERE ${auditWhereSql}
           )
           ORDER BY created_at_ms DESC, step_index DESC
           LIMIT ? OFFSET ?`
        )
        .all(...params, ...auditParams, limit, offset);
      items = unionRows.map((r) => (r.row_kind === 'audit' ? mapAuditRow(r) : mapStepRow(r)));
    }

    // Annotate sharp cache drops with granular root-cause attribution (model_switch, compact_reset,
    // tier_switch, error_retry, idle_ttl, host_restart, prefix_break, cache_evict), resolving cross-page
    // predecessors and intervening CHECKPOINT/ERROR_MESSAGE steps from SQLite when needed.
    const extractThinkingTier = (rawModel, reqLabel) => {
      const label = typeof reqLabel === 'string' ? reqLabel.trim() : '';
      const labelMatch = label.match(/\((xhigh|high|medium|low|minimal|max)\)\s*$/i);
      if (labelMatch) return labelMatch[1].toLowerCase();
      const model = typeof rawModel === 'string' ? rawModel.trim() : '';
      const modelMatch = model.match(/-(xhigh|high|medium|low|minimal|max)$/i);
      if (modelMatch) return modelMatch[1].toLowerCase();
      return '';
    };

    const fmtK = (tok) => (tok >= 1000 ? `${Math.round(tok / 1000)}K` : `${tok} tok`);

    const prevStmt = db.prepare(
      `SELECT conv_id, step_index, created_at_ms, model, ${upstreamSelect}, ${requestedLabelSelect},
              input_tokens, cache_read_tokens, ${statusSelect}, ${errorSelect}
       FROM step_ledger
       WHERE conv_id = ?
         AND step_type = 'PLANNER_RESPONSE'
         AND (input_tokens + cache_read_tokens) >= 20000
         AND (created_at_ms < ? OR (created_at_ms = ? AND step_index < ?))
       ORDER BY created_at_ms DESC, step_index DESC
       LIMIT 1`
    );

    const betweenEventsStmt = db.prepare(
      `SELECT DISTINCT step_type
       FROM step_ledger
       WHERE conv_id = ?
         AND step_index > ?
         AND step_index < ?
         AND step_type IN ('CHECKPOINT', 'ERROR_MESSAGE')`
    );

    let cacheDropCount = 0;
    for (let i = 0; i < items.length; i += 1) {
      const cur = items[i];
      if (cur.isSafetyAudit || cur.cacheHitPct === null || cur.totalInput < 20_000 || cur.uncachedInput < 15_000) {
        continue;
      }
      let prev = null;
      for (let j = i + 1; j < items.length; j += 1) {
        if (
          !items[j].isSafetyAudit &&
          items[j].convId === cur.convId &&
          items[j].totalInput >= 20_000 &&
          items[j].cacheHitPct !== null
        ) {
          prev = items[j];
          break;
        }
      }
      if (!prev && cur.convId) {
        try {
          const prevRow = prevStmt.get(cur.convId, cur.createdAtMs, cur.createdAtMs, cur.stepIndex);
          if (prevRow) {
            const pIn = Number(prevRow.input_tokens || 0);
            const pCache = Number(prevRow.cache_read_tokens || 0);
            const pTot = pIn + pCache;
            if (pTot >= 20_000) {
              const pRawModel = typeof prevRow.model === 'string' && prevRow.model.trim() ? prevRow.model.trim() : null;
              const pRawUpstream =
                typeof prevRow.upstream_model === 'string' && prevRow.upstream_model.trim()
                  ? prevRow.upstream_model.trim()
                  : null;
              const pReqLabel =
                typeof prevRow.requested_model_label === 'string' && prevRow.requested_model_label.trim()
                  ? prevRow.requested_model_label.trim()
                  : null;
              const pErr = typeof prevRow.error_text === 'string' ? prevRow.error_text.trim() : '';
              const pStatus = classifyRequestStatus('PLANNER_RESPONSE', prevRow.status, pErr).status;
              prev = {
                stepIndex: Number(prevRow.step_index || 0),
                createdAtMs: Number(prevRow.created_at_ms || 0),
                model: pRawUpstream || pRawModel || '',
                upstreamModel: pRawUpstream,
                requestedModel: pRawModel,
                requestedModelLabel: pReqLabel,
                totalInput: pTot,
                cacheHitPct: Math.round((pCache / pTot) * 100),
                status: pStatus,
              };
            }
          }
        } catch {
          // Ignore cross-page lookup error
        }
      }
      if (!prev) continue;
      const sharpDrop =
        (prev.cacheHitPct >= 50 && cur.cacheHitPct <= 25) ||
        prev.cacheHitPct - cur.cacheHitPct >= 50;
      if (!sharpDrop) continue;

      let hasBetweenCheckpoint = false;
      let hasBetweenError = false;
      if (cur.convId && Number.isFinite(prev.stepIndex) && cur.stepIndex > prev.stepIndex + 1) {
        try {
          const evRows = betweenEventsStmt.all(cur.convId, prev.stepIndex, cur.stepIndex);
          for (const ev of evRows) {
            if (ev.step_type === 'CHECKPOINT') hasBetweenCheckpoint = true;
            else if (ev.step_type === 'ERROR_MESSAGE') hasBetweenError = true;
          }
        } catch {
          // Ignore intervening event lookup error
        }
      }

      const gapMs = Math.max(0, cur.createdAtMs - prev.createdAtMs);
      const gapMin = Math.max(1, Math.round(gapMs / 60_000));
      cur.cacheDropGapMin = gapMin;

      const prevEffModel = prev.upstreamModel || prev.model || '';
      const curEffModel = cur.upstreamModel || cur.model || '';
      const prevTier = extractThinkingTier(prev.requestedModel, prev.requestedModelLabel);
      const curTier = extractThinkingTier(cur.requestedModel, cur.requestedModelLabel);

      if (prevEffModel !== curEffModel) {
        cur.cacheDropReason = 'model_switch';
        cur.cacheDropDetail = `切换模型导致缓存重建（${prevEffModel || '未知'} → ${curEffModel || '未知'}）`;
      } else if (hasBetweenCheckpoint) {
        cur.cacheDropReason = 'compact_reset';
        cur.cacheDropDetail = `上下文压缩（/compact）重建前缀（${fmtK(prev.totalInput)} → ${fmtK(cur.totalInput)}）`;
      } else if (prevTier && curTier && prevTier !== curTier) {
        cur.cacheDropReason = 'tier_switch';
        cur.cacheDropDetail = `同模型切换思考档位，缓存池不互通（${prevTier} → ${curTier}）`;
      } else if (cur.status === 'error') {
        cur.cacheDropReason = 'error_retry';
        cur.cacheDropDetail = `本次请求异常或被拦截，未命中缓存`;
      } else if (gapMs > 5 * 60_000) {
        cur.cacheDropReason = 'idle_ttl';
        cur.cacheDropDetail = `空闲 ${gapMin}m 超过服务端缓存保活期`;
      } else if (prev.status === 'error' || hasBetweenError) {
        cur.cacheDropReason = 'error_retry';
        cur.cacheDropDetail = `上轮异常报错后重试，导致缓存失效`;
      } else if (cur.totalInput < prev.totalInput * 0.55) {
        cur.cacheDropReason = 'host_restart';
        cur.cacheDropDetail = `上下文骤降（${fmtK(prev.totalInput)} → ${fmtK(cur.totalInput)}），疑似回溯或宿主重建`;
      } else if (cur.cacheRead > 0) {
        cur.cacheDropReason = 'prefix_break';
        cur.cacheDropDetail = `仅命中前 ${fmtK(cur.cacheRead)}（${cur.cacheHitPct}%），后续历史前缀失效或分片被驱逐`;
      } else {
        cur.cacheDropReason = 'cache_evict';
        cur.cacheDropDetail = `活跃期内缓存归零（多为服务端切节点/KV驱逐，偶见规则或工具变更）`;
      }
      cacheDropCount += 1;
    }

    let finalTotalCount = totalCount;
    let finalItems = items;
    if (statusFilter === 'cache_drop') {
      const droppedOnly = items.filter((it) => Boolean(it.cacheDropReason));
      finalTotalCount = droppedOnly.length;
      cacheDropCount = droppedOnly.length;
      finalItems = droppedOnly.slice(offset, offset + limit);
    }

    return {
      ok: true,
      scope,
      range,
      convId,
      model: modelFilter,
      status: statusFilter,
      limit,
      offset,
      totalCount: finalTotalCount,
      hasMore: offset + finalItems.length < finalTotalCount,
      summary: {
        totalCount: finalTotalCount,
        okCount,
        errorCount,
        cacheDropCount,
        totalInput,
        uncachedInput,
        cacheRead,
        totalOutput,
        avgCacheHitPct,
        estimatedCostUsd: Number(estimatedCostUsd.toFixed(4)),
        hasUnpriced,
        avgTokPerSec,
      },
      models,
      items: finalItems,
    };
  } catch {
    return {
      ok: true,
      scope,
      range,
      convId,
      model: modelFilter,
      status: statusFilter,
      limit,
      offset,
      totalCount: 0,
      hasMore: false,
      summary: emptySummary,
      models: [],
      items: [],
    };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}

function formatLocalDateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function assignQuantileLevels(days, getVal) {
  const nonZero = days
    .filter((d) => !d.isFuture && getVal(d) > 0)
    .map((d) => getVal(d))
    .sort((a, b) => a - b);
  if (nonZero.length === 0) return () => 0;
  const maxVal = nonZero[nonZero.length - 1];
  if (nonZero.length <= 3) {
    return (v) => {
      if (v <= 0) return 0;
      const ratio = v / maxVal;
      if (ratio >= 0.75) return 4;
      if (ratio >= 0.45) return 3;
      if (ratio >= 0.2) return 2;
      return 1;
    };
  }
  const q1 = nonZero[Math.floor((nonZero.length - 1) * 0.25)];
  const q2 = nonZero[Math.floor((nonZero.length - 1) * 0.5)];
  const q3 = nonZero[Math.floor((nonZero.length - 1) * 0.75)];
  return (v) => {
    if (v <= 0) return 0;
    if (v > q3) return 4;
    if (v > q2) return 3;
    if (v > q1) return 2;
    return 1;
  };
}

/**
 * Query a 53-week (371-day) GitHub-style daily token & activity heatmap from telemetry_cache.db.
 * Groups models by effective upstream model_id (fallback to requested model) to stay consistent
 * with tokenUsage and queryRequestLogs.
 */
export function queryUsageHeatmap(cacheDbPath, opts = {}) {
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const weeks = Math.max(4, Math.min(53, Math.trunc(Number(opts.weeks) || 53)));
  const modelFilter = typeof opts.model === 'string' ? opts.model.trim() : '';

  const today = new Date(nowMs);
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const todayKey = formatLocalDateKey(todayStart);
  const todayDow = todayStart.getDay(); // 0=Sun..6=Sat
  const currentWeekSun = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() - todayDow);
  const gridStart = new Date(
    currentWeekSun.getFullYear(),
    currentWeekSun.getMonth(),
    currentWeekSun.getDate() - (weeks - 1) * 7,
  );
  const gridStartMs = gridStart.getTime();
  const totalSlots = weeks * 7;

  const dayMap = new Map();
  const days = [];
  for (let i = 0; i < totalSlots; i += 1) {
    const cur = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
    const key = formatLocalDateKey(cur);
    const isFuture = cur.getTime() > todayStart.getTime();
    const rec = {
      date: key,
      month: cur.getMonth() + 1,
      dayOfMonth: cur.getDate(),
      dayOfWeek: cur.getDay(),
      weekIndex: Math.floor(i / 7),
      isFuture,
      isToday: key === todayKey,
      totalTokens: 0,
      uncachedInput: 0,
      cacheRead: 0,
      output: 0,
      calls: 0,
      convCount: 0,
      cacheHitPct: null,
      estimatedCostUsd: 0,
      hasUnpriced: false,
      tokenLevel: 0,
      callLevel: 0,
      topModels: [],
      _models: new Map(),
    };
    days.push(rec);
    dayMap.set(key, rec);
  }

  let models = [];
  const db = openReadOnlyCacheDb(cacheDbPath);
  if (db) {
    try {
      const hasStepUpstreamCol = dbHasStepLedgerUpstreamCol(db, cacheDbPath);
      const effectiveModelExpr = hasStepUpstreamCol
        ? `COALESCE(NULLIF(TRIM(upstream_model), ''), NULLIF(TRIM(model), ''))`
        : `NULLIF(TRIM(model), '')`;

      models = db
        .prepare(
          `SELECT COALESCE(${effectiveModelExpr}, '__unrecorded__') AS modelKey,
                  COUNT(*) AS calls,
                  COALESCE(SUM(input_tokens + cache_read_tokens + output_tokens), 0) AS totalTokens
           FROM step_ledger
           WHERE step_type = 'PLANNER_RESPONSE'
             AND created_at_ms >= ?
           GROUP BY modelKey
           ORDER BY totalTokens DESC`,
        )
        .all(gridStartMs)
        .map((r) => ({
          id: String(r.modelKey),
          calls: Number(r.calls || 0),
          totalTokens: Number(r.totalTokens || 0),
        }));

      const hasSafetyAudit = dbHasSafetyAuditTable(db, cacheDbPath);
      const auditAliases = hasSafetyAudit ? readAuditModelAliases(db) : null;
      const hmAuditPairsById = new Map();
      if (hasSafetyAudit) {
        const auditModelRows = db
          .prepare(
            `SELECT monitor_name, underlying_model,
                    COUNT(*) AS calls,
                    COALESCE(SUM(input_tokens + output_tokens), 0) AS totalTokens
             FROM safety_audit_ledger
             WHERE created_at_ms >= ?
             GROUP BY monitor_name, underlying_model`,
          )
          .all(gridStartMs);
        const bySafetyId = new Map();
        for (const r of auditModelRows) {
          const mon = String(r.monitor_name || '');
          const rawM = String(r.underlying_model || '');
          const calls = Number(r.calls || 0);
          const toks = Number(r.totalTokens || 0);
          if (calls <= 0) continue;
          const { safetyModelId } = resolveSafetyModelDisplayId(rawM, mon, auditAliases);
          const prev = bySafetyId.get(safetyModelId) || { id: safetyModelId, calls: 0, totalTokens: 0 };
          prev.calls += calls;
          prev.totalTokens += toks;
          bySafetyId.set(safetyModelId, prev);
          if (!hmAuditPairsById.has(safetyModelId)) hmAuditPairsById.set(safetyModelId, []);
          hmAuditPairsById.get(safetyModelId).push({ mon, rawM });
        }
        if (bySafetyId.size > 0) {
          for (const entry of bySafetyId.values()) {
            models.push(entry);
          }
          models.sort((a, b) => b.totalTokens - a.totalTokens);
        }
      }

      const isFilteringSafety = isSafetyAuditModelId(modelFilter);
      if (!isFilteringSafety) {
        const whereParts = [`step_type = 'PLANNER_RESPONSE'`, `created_at_ms >= ?`];
        const params = [gridStartMs];
        if (modelFilter) {
          if (modelFilter === '__unrecorded__') {
            whereParts.push(`(${effectiveModelExpr} IS NULL)`);
          } else {
            whereParts.push(`COALESCE(${effectiveModelExpr}, '') = ?`);
            params.push(modelFilter);
          }
        }
        const whereSql = whereParts.join(' AND ');

        const rows = db
          .prepare(
            `SELECT strftime('%Y-%m-%d', created_at_ms / 1000, 'unixepoch', 'localtime') AS dayKey,
                    COALESCE(${effectiveModelExpr}, '__unrecorded__') AS modelKey,
                    CASE WHEN created_at_ms < ? THEN 0 ELSE 1 END AS phaseBucket,
                    COUNT(*) AS calls,
                    COALESCE(SUM(input_tokens), 0) AS uncachedInput,
                    COALESCE(SUM(cache_read_tokens), 0) AS cacheRead,
                    COALESCE(SUM(output_tokens), 0) AS output
             FROM step_ledger
             WHERE ${whereSql}
             GROUP BY dayKey, modelKey, phaseBucket`,
          )
          .all(PRICING_PHASE_DEC_2026_MS, ...params);

        const convRows = db
          .prepare(
            `SELECT strftime('%Y-%m-%d', created_at_ms / 1000, 'unixepoch', 'localtime') AS dayKey,
                    COUNT(DISTINCT conv_id) AS convCount
             FROM step_ledger
             WHERE ${whereSql}
             GROUP BY dayKey`,
          )
          .all(...params);

        for (const cr of convRows) {
          const rec = dayMap.get(String(cr.dayKey || ''));
          if (rec) rec.convCount = Number(cr.convCount || 0);
        }

        for (const r of rows) {
          const rec = dayMap.get(String(r.dayKey || ''));
          if (!rec) continue;
          const mKey = String(r.modelKey || '__unrecorded__');
          const uIn = Math.max(0, Number(r.uncachedInput || 0));
          const cRead = Math.max(0, Number(r.cacheRead || 0));
          const out = Math.max(0, Number(r.output || 0));
          const calls = Math.max(0, Number(r.calls || 0));
          const total = uIn + cRead + out;

          rec.uncachedInput += uIn;
          rec.cacheRead += cRead;
          rec.output += out;
          rec.totalTokens += total;
          rec.calls += calls;
          if (mKey === '__unrecorded__') {
            rec.hasUnpriced = true;
          } else if (total > 0) {
            const phaseAtMs =
              Number(r.phaseBucket) === 0 ? PRICING_PHASE_DEC_2026_MS - 1 : PRICING_PHASE_DEC_2026_MS;
            rec.estimatedCostUsd += estimateModelCostUsd(mKey, uIn, cRead, out, { atMs: phaseAtMs });
          }
          rec._models.set(mKey, (rec._models.get(mKey) || 0) + total);
        }
      }

      if (hasSafetyAudit && (!modelFilter || isFilteringSafety)) {
        const hmAuditWhere = [`created_at_ms >= ?`];
        const hmAuditParams = [gridStartMs];
        let canQueryAudit = true;
        if (isFilteringSafety && modelFilter !== SAFETY_AUDIT_MODEL_ID) {
          const matchedPairs = hmAuditPairsById.get(modelFilter) || [];
          if (matchedPairs.length === 0) {
            canQueryAudit = false;
          } else {
            const pairExprs = [];
            for (const p of matchedPairs) {
              pairExprs.push(`(monitor_name = ? AND underlying_model = ?)`);
              hmAuditParams.push(p.mon, p.rawM);
            }
            hmAuditWhere.push(`(${pairExprs.join(' OR ')})`);
          }
        }
        const hmAuditWhereSql = hmAuditWhere.join(' AND ');

        if (canQueryAudit) {
          const auditDayRows = db
            .prepare(
              `SELECT strftime('%Y-%m-%d', created_at_ms / 1000, 'unixepoch', 'localtime') AS dayKey,
                      monitor_name,
                      underlying_model,
                      COUNT(*) AS calls,
                      COALESCE(SUM(input_tokens), 0) AS inputTokens,
                      COALESCE(SUM(output_tokens), 0) AS outputTokens
               FROM safety_audit_ledger
               WHERE ${hmAuditWhereSql}
               GROUP BY dayKey, monitor_name, underlying_model`,
            )
            .all(...hmAuditParams);

          for (const ar of auditDayRows) {
            const rec = dayMap.get(String(ar.dayKey || ''));
            if (!rec) continue;
            const uIn = Math.max(0, Number(ar.inputTokens || 0));
            const out = Math.max(0, Number(ar.outputTokens || 0));
            const calls = Math.max(0, Number(ar.calls || 0));
            const total = uIn + out;
            const { safetyModelId } = resolveSafetyModelDisplayId(
              ar.underlying_model,
              ar.monitor_name,
              auditAliases
            );
            rec.uncachedInput += uIn;
            rec.output += out;
            rec.totalTokens += total;
            rec.calls += calls;
            // Option B: do NOT pollute daily estimatedCostUsd with safety audit token estimates
            rec._models.set(safetyModelId, (rec._models.get(safetyModelId) || 0) + total);
          }

          if (isFilteringSafety) {
            const auditConvRows = db
              .prepare(
                `SELECT strftime('%Y-%m-%d', created_at_ms / 1000, 'unixepoch', 'localtime') AS dayKey,
                        COUNT(DISTINCT NULLIF(conv_id, '')) AS convCount
                 FROM safety_audit_ledger
                 WHERE ${hmAuditWhereSql}
                 GROUP BY dayKey`,
              )
              .all(...hmAuditParams);
            for (const acr of auditConvRows) {
              const rec = dayMap.get(String(acr.dayKey || ''));
              if (rec) rec.convCount = Number(acr.convCount || 0);
            }
          }
        }
      }
    } catch {
      // Non-fatal SQLite read error; return zero-filled grid gracefully
    } finally {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
    }
  }

  const tokenLvlFn = assignQuantileLevels(days, (d) => d.totalTokens);
  const callLvlFn = assignQuantileLevels(days, (d) => d.calls);

  let totalTokens = 0;
  let totalCalls = 0;
  let totalCostUsd = 0;
  let hasUnpriced = false;
  let activeDays = 0;
  let totalPastDays = 0;
  let longestStreak = 0;
  let runningStreak = 0;
  let peakDay = null;

  const publicDays = days.map((d) => {
    const totalIn = d.uncachedInput + d.cacheRead;
    const cacheHitPct = totalIn > 0 ? Math.round((d.cacheRead / totalIn) * 100) : null;
    const costRounded = Number(d.estimatedCostUsd.toFixed(4));
    const topModels = [...d._models.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([id, toks]) => ({
        id,
        totalTokens: toks,
        sharePct: d.totalTokens > 0 ? Math.round((toks / d.totalTokens) * 100) : 0,
      }));

    if (!d.isFuture) {
      totalPastDays += 1;
      totalTokens += d.totalTokens;
      totalCalls += d.calls;
      totalCostUsd += d.estimatedCostUsd;
      if (d.hasUnpriced) hasUnpriced = true;
      if (d.totalTokens > 0 || d.calls > 0) {
        activeDays += 1;
        runningStreak += 1;
        if (runningStreak > longestStreak) longestStreak = runningStreak;
        if (!peakDay || d.totalTokens > peakDay.totalTokens) {
          peakDay = { date: d.date, totalTokens: d.totalTokens, calls: d.calls };
        }
      } else {
        runningStreak = 0;
      }
    }

    return {
      date: d.date,
      month: d.month,
      dayOfMonth: d.dayOfMonth,
      dayOfWeek: d.dayOfWeek,
      weekIndex: d.weekIndex,
      isFuture: d.isFuture,
      isToday: d.isToday,
      totalTokens: d.totalTokens,
      uncachedInput: d.uncachedInput,
      cacheRead: d.cacheRead,
      output: d.output,
      calls: d.calls,
      convCount: d.convCount,
      cacheHitPct,
      estimatedCostUsd: costRounded,
      tokenLevel: d.isFuture ? 0 : tokenLvlFn(d.totalTokens),
      callLevel: d.isFuture ? 0 : callLvlFn(d.calls),
      topModels,
    };
  });

  // Current streak: count backwards from today (if today has no activity yet, allow streak ending yesterday)
  let currentStreak = 0;
  let todayIdx = publicDays.findIndex((d) => d.isToday);
  if (todayIdx === -1) {
    for (let i = publicDays.length - 1; i >= 0; i -= 1) {
      if (!publicDays[i].isFuture) {
        todayIdx = i;
        break;
      }
    }
  }
  if (todayIdx >= 0) {
    let cursor = todayIdx;
    if (publicDays[cursor].totalTokens === 0 && publicDays[cursor].calls === 0 && cursor > 0) {
      cursor -= 1;
    }
    while (cursor >= 0 && (publicDays[cursor].totalTokens > 0 || publicDays[cursor].calls > 0)) {
      currentStreak += 1;
      cursor -= 1;
    }
  }

  return {
    ok: true,
    weeks,
    model: modelFilter,
    startDate: publicDays[0]?.date || '',
    endDate: todayKey,
    summary: {
      totalTokens,
      totalCalls,
      estimatedCostUsd: Number(totalCostUsd.toFixed(2)),
      hasUnpriced,
      activeDays,
      totalDays: totalPastDays,
      currentStreak,
      longestStreak,
      peakDay,
    },
    models,
    days: publicDays,
  };
}

/**
 * Detect whether there is a recently active heavy conversation (>=80K context, active within 3m)
 * whose implicit KV prefix cache would be invalidated by a hot rules/MCP mutation.
 */
export function detectActiveHeavySession(
  cacheDbPath,
  { nowMs = Date.now(), minContextTokens = 80_000, activeWithinMs = 180_000 } = {},
) {
  const db = openReadOnlyCacheDb(cacheDbPath);
  if (!db) return { active: false };
  try {
    const cutoffMs = Math.max(0, Number(nowMs || Date.now()) - Math.max(10_000, Number(activeWithinMs) || 180_000));
    const minCtx = Math.max(1000, Number(minContextTokens) || 80_000);
    const row = db
      .prepare(
        `SELECT conv_id, latest_context_tokens, latest_model, latest_upstream_model, last_step_at_ms
         FROM conv_latest_metrics
         WHERE last_step_at_ms >= ? AND latest_context_tokens >= ?
         ORDER BY last_step_at_ms DESC
         LIMIT 1`,
      )
      .get(cutoffMs, minCtx);
    if (!row || !row.conv_id) return { active: false };
    const lastStepAtMs = Number(row.last_step_at_ms || 0);
    const idleSec = Math.max(0, Math.round((nowMs - lastStepAtMs) / 1000));
      return {
      active: true,
      convId: String(row.conv_id),
      contextTokens: Number(row.latest_context_tokens || 0),
      model: String(row.latest_upstream_model || row.latest_model || ''),
      lastStepAtMs,
      idleSec,
    };
  } catch {
    return { active: false };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}

/**
 * Classify a model ID into one of the 4 detailed quota pools.
 */
export function classifyModelQuotaPool(modelId) {
  const lower = String(modelId || '').trim().toLowerCase();
  if (!lower || isSafetyAuditModelId(lower)) return null;
  if (lower.includes('argon')) return 'gemini_argon';
  if (lower.includes('carbon')) return 'gemini_carbon';
  if (
    lower.includes('claude') ||
    lower.includes('opus') ||
    lower.includes('sonnet') ||
    lower.includes('haiku') ||
    lower.includes('fable') ||
    lower.includes('gpt') ||
    lower.includes('codex') ||
    /(^|[-_/])o[134]($|[-_/])/.test(lower)
  ) {
    return 'gpt_claude';
  }
  return 'gemini_standard';
}

function createEmptyPoolAcc() {
  return {
    tokens1h: 0,
    tokens5h: 0,
    tokens7d: 0,
    weighted1h: 0,
    weighted5h: 0,
    cost1hUsd: 0,
    cost5hUsd: 0,
    cost7dUsd: 0,
    calls1h: 0,
    calls5h: 0,
    calls7d: 0,
  };
}

/**
 * Aggregate 1h / 5h / 7d local burn stats by 4 detailed quota pools and 2 parent pools.
 * Strictly local read-only query against telemetry_cache.db.
 */
export function queryQuotaPoolBurnStats(cacheDbPath, nowMs = Date.now(), { includeStepRows = false } = {}) {
  const pools = {
    gemini_standard: createEmptyPoolAcc(),
    gemini_argon: createEmptyPoolAcc(),
    gemini_carbon: createEmptyPoolAcc(),
    gpt_claude: createEmptyPoolAcc(),
  };
  const parents = {
    gemini: createEmptyPoolAcc(),
    gpt_claude: createEmptyPoolAcc(),
  };
  const cutoff7d = Math.max(0, nowMs - 7 * DAY_MS);
  const stepRows = includeStepRows ? [] : null;

  const db = openReadOnlyCacheDb(cacheDbPath);
  if (!db) {
    return includeStepRows
      ? { pools, parents, nowMs, dbOk: false, stepRows: [], stepRowsMinMs: cutoff7d }
      : { pools, parents, nowMs };
  }
  try {
    const cutoff5h = Math.max(0, nowMs - 5 * 3600 * 1000);
    const cutoff1h = Math.max(0, nowMs - 3600 * 1000);
    const hasUpstream = dbHasUpstreamModelCols(db, cacheDbPath);
    const upstreamExpr = hasUpstream ? 'upstream_model' : 'NULL AS upstream_model';
    const idCols = includeStepRows ? 'conv_id, step_index, ' : '';

    const rows = db
      .prepare(
        `SELECT ${idCols}created_at_ms, model, ${upstreamExpr},
                input_tokens, cache_read_tokens, output_tokens
         FROM step_ledger
         WHERE step_type = 'PLANNER_RESPONSE'
           AND created_at_ms >= ?`
      )
      .all(cutoff7d);

    for (const r of rows) {
      const effModel = String(r.upstream_model || r.model || '').trim();
      const poolKey = classifyModelQuotaPool(effModel);
      if (!poolKey || !pools[poolKey]) continue;
      const parentKey = poolKey === 'gpt_claude' ? 'gpt_claude' : 'gemini';
      const ts = Number(r.created_at_ms || 0);
      const uIn = Math.max(0, Number(r.input_tokens || 0));
      const cRead = Math.max(0, Number(r.cache_read_tokens || 0));
      const out = Math.max(0, Number(r.output_tokens || 0));
      const totalTok = uIn + cRead + out;
      // Weight output and uncached input closer to real quota burn than cheap cached prefix reads.
      const weightedTok = uIn + Math.round(cRead * 0.1) + out * 4;
      const rates = resolveModelPricingRates(effModel, ts);
      const costUsd =
        (uIn * rates.uncached + cRead * rates.cacheRead + out * rates.output) / 1_000_000;

      if (stepRows) {
        stepRows.push({
          id: `${String(r.conv_id || '')}:${Number(r.step_index || 0)}`,
          ts,
          poolKey,
          costUsd,
          weightedTok,
          totalTok,
        });
      }

      const addTo = (acc) => {
        acc.tokens7d += totalTok;
        acc.cost7dUsd += costUsd;
        acc.calls7d += 1;
        if (ts >= cutoff5h) {
          acc.tokens5h += totalTok;
          acc.weighted5h += weightedTok;
          acc.cost5hUsd += costUsd;
          acc.calls5h += 1;
        }
        if (ts >= cutoff1h) {
          acc.tokens1h += totalTok;
          acc.weighted1h += weightedTok;
          acc.cost1hUsd += costUsd;
          acc.calls1h += 1;
        }
      };
      addTo(pools[poolKey]);
      addTo(parents[parentKey]);
    }
    return includeStepRows
      ? { pools, parents, nowMs, dbOk: true, stepRows, stepRowsMinMs: cutoff7d }
      : { pools, parents, nowMs };
  } catch {
    return includeStepRows
      ? { pools, parents, nowMs, dbOk: false, stepRows: [], stepRowsMinMs: cutoff7d }
      : { pools, parents, nowMs };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}

function accumulateWorkRowIntoSpecs(normalizedSpecs, { id, ts, poolKey, costUsd, weightedTok, totalTok }) {
  for (const spec of normalizedSpecs) {
    if (!spec.poolSet.has(poolKey)) continue;
    const acc = spec.bucket;
    if (ts >= spec.sinceMs) {
      acc.costUsd += costUsd; acc.weightedTokens += weightedTok; acc.tokens += totalTok; acc.calls += 1;
      if (ts > acc.latestStepAtMs) acc.latestStepAtMs = ts;
      const sub = acc.byPool[poolKey];
      if (sub) { sub.costUsd += costUsd; sub.weightedTokens += weightedTok; sub.tokens += totalTok; sub.calls += 1; }
    }
    if (ts > spec.pendingSinceMs) {
      acc.pendingCostUsd += costUsd; acc.pendingWeightedTokens += weightedTok; acc.pendingTokens += totalTok; acc.pendingCalls += 1;
      if (ts > acc.latestPendingStepAtMs) acc.latestPendingStepAtMs = ts;
      acc.pendingStepIds.push(id);
      acc.pendingSteps.push({ id, ts });
    }
    if (spec.reconcileSinceMs > 0 && ts >= spec.reconcileSinceMs) {
      acc.reconcileSteps.push({ id, ts, costUsd, weightedTokens: weightedTok });
    }
  }
}

/**
 * Query local step_ledger work totals (costUsd, weightedTokens, tokens, calls)
 * for multiple named tracking specs `{ key, sinceMs, pendingSinceMs, reconcileSinceMs, includePools }`
 * in a single read-only SQLite pass (or reuse prefetched rows from queryQuotaPoolBurnStats).
 */
export function queryQuotaLocalWorkBySpecs(cacheDbPath, specs = [], nowMs = Date.now(), { prefetched = null } = {}) {
  const result = {};
  const normalizedSpecs = [];
  let minSinceMs = Infinity;
  const posMs = (v, fb) => (v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fb);

  for (const spec of Array.isArray(specs) ? specs : []) {
    if (!spec || typeof spec.key !== 'string' || !spec.key) continue;
    const sinceMs = posMs(spec.sinceMs, nowMs);
    const pendingSinceMs = posMs(spec.pendingSinceMs, sinceMs);
    const reconcileSinceMs = posMs(spec.reconcileSinceMs, 0);
    const poolSet = new Set(Array.isArray(spec.includePools) ? spec.includePools : []);
    const bucket = {
      dbOk: true, costUsd: 0, weightedTokens: 0, tokens: 0, calls: 0, latestStepAtMs: 0,
      pendingCostUsd: 0, pendingWeightedTokens: 0, pendingTokens: 0, pendingCalls: 0,
      latestPendingStepAtMs: 0, pendingStepIds: [], pendingSteps: [], reconcileSteps: [], byPool: {},
    };
    for (const p of poolSet) bucket.byPool[p] = { costUsd: 0, weightedTokens: 0, tokens: 0, calls: 0 };
    result[spec.key] = bucket;
    const specMin = reconcileSinceMs > 0 ? Math.min(sinceMs, pendingSinceMs, reconcileSinceMs) : Math.min(sinceMs, pendingSinceMs);
    if (poolSet.size > 0 && specMin <= nowMs) {
      normalizedSpecs.push({ key: spec.key, sinceMs, pendingSinceMs, reconcileSinceMs, poolSet, bucket });
      if (specMin < minSinceMs) minSinceMs = specMin;
    }
  }
  if (!normalizedSpecs.length || !Number.isFinite(minSinceMs)) return result;

  const queryMinMs = Math.max(0, Math.min(nowMs, minSinceMs));
  if (
    prefetched &&
    prefetched.dbOk === true &&
    Array.isArray(prefetched.stepRows) &&
    Number.isFinite(Number(prefetched.stepRowsMinMs)) &&
    Number(prefetched.stepRowsMinMs) <= queryMinMs
  ) {
    for (const row of prefetched.stepRows) {
      if (row.ts < queryMinMs || row.ts > nowMs) continue;
      accumulateWorkRowIntoSpecs(normalizedSpecs, row);
    }
    return result;
  }

  const db = openReadOnlyCacheDb(cacheDbPath);
  if (!db) {
    for (const spec of normalizedSpecs) spec.bucket.dbOk = false;
    return result;
  }
  try {
    const upstreamExpr = dbHasUpstreamModelCols(db, cacheDbPath) ? 'upstream_model' : 'NULL AS upstream_model';
    const rows = db.prepare(
      `SELECT conv_id, step_index, created_at_ms, model, ${upstreamExpr}, input_tokens, cache_read_tokens, output_tokens
       FROM step_ledger
       WHERE step_type = 'PLANNER_RESPONSE' AND created_at_ms >= ? AND created_at_ms <= ?`
    ).all(queryMinMs, nowMs);

    for (const r of rows) {
      const effModel = String(r.upstream_model || r.model || '').trim();
      const poolKey = classifyModelQuotaPool(effModel);
      if (!poolKey) continue;
      const ts = Number(r.created_at_ms || 0);
      const uIn = Math.max(0, Number(r.input_tokens || 0));
      const cRead = Math.max(0, Number(r.cache_read_tokens || 0));
      const out = Math.max(0, Number(r.output_tokens || 0));
      const totalTok = uIn + cRead + out;
      const weightedTok = uIn + Math.round(cRead * 0.1) + out * 4;
      const rates = resolveModelPricingRates(effModel, ts);
      const costUsd = (uIn * rates.uncached + cRead * rates.cacheRead + out * rates.output) / 1_000_000;
      const id = `${String(r.conv_id || '')}:${Number(r.step_index || 0)}`;
      accumulateWorkRowIntoSpecs(normalizedSpecs, { id, ts, poolKey, costUsd, weightedTok, totalTok });
    }
    return result;
  } catch {
    for (const spec of normalizedSpecs) spec.bucket.dbOk = false;
    return result;
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}

const HOTSPOT_TRANSCRIPT_CACHE = new Map();

function inferAppDataDirFromCacheDb(cacheDbPath) {
  if (!cacheDbPath || typeof cacheDbPath !== 'string') return '';
  const normalized = path.resolve(cacheDbPath);
  const parts = normalized.split(path.sep);
  const idx = parts.findIndex((p) => p.toLowerCase() === 'sidecar_data');
  if (idx > 0) {
    return parts.slice(0, idx).join(path.sep);
  }
  return '';
}

function findTranscriptFileForConv(appDataDir, convId) {
  if (!appDataDir || !convId || !/^[a-zA-Z0-9._-]{4,128}$/.test(convId)) return '';
  const candidates = [
    path.join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return '';
}

function parseHotspotsFromTranscript(filePath, limit = 5) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return null;
    const sig = `${st.mtimeMs}:${st.size}`;
    const cached = HOTSPOT_TRANSCRIPT_CACHE.get(filePath);
    if (cached && cached.sig === sig) {
      return cached.items.slice(0, limit);
    }

    // Read up to last 4MB to keep latency minimal on huge transcripts
    const maxBytes = 4 * 1024 * 1024;
    let raw = '';
    if (st.size <= maxBytes) {
      raw = fs.readFileSync(filePath, 'utf8');
    } else {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
        raw = buf.subarray(0, bytesRead).toString('utf8');
        const nl = raw.indexOf('\n');
        if (nl >= 0) raw = raw.slice(nl + 1);
      } finally {
        fs.closeSync(fd);
      }
    }

    const lines = raw.split(/\r?\n/);
    // Keep only steps after the most recent CHECKPOINT/CONTEXT_SUMMARY compaction if present
    let startIdx = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const ln = lines[i];
      if (!ln) continue;
      if (ln.includes('"CHECKPOINT"') || ln.includes('<CONTEXT_SUMMARY>')) {
        startIdx = i;
        break;
      }
    }

    const entries = [];
    let lastToolNameByIndex = new Map();
    for (let i = startIdx; i < lines.length; i += 1) {
      const ln = lines[i];
      if (!ln || ln[0] !== '{') continue;
      let obj;
      try {
        obj = JSON.parse(ln);
      } catch {
        continue;
      }
      const stepIdx = Number(obj.step_index ?? i);
      const stepType = String(obj.type || obj.step_type || '').toUpperCase();
      const createdAtMs = obj.created_at ? Date.parse(obj.created_at) || 0 : Number(obj.created_at_ms || 0);

      // Record tool call names from planner responses so subsequent tool output steps can be labeled
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          const name = String(tc?.name || tc?.function?.name || '').trim();
          if (name) lastToolNameByIndex.set(stepIdx + 1, name);
        }
      }

      const content = typeof obj.content === 'string' ? obj.content : '';
      const thinking = typeof obj.thinking === 'string' ? obj.thinking : '';
      const rawChars = content.length + thinking.length;
      if (rawChars < 240) continue;

      let kind = 'assistant';
      let toolName = '';
      if (stepType === 'USER_INPUT' || stepType === 'USER_EXPLICIT') {
        kind = 'user';
      } else if (stepType === 'GENERIC' || stepType === 'ERROR_MESSAGE' || stepType.includes('TOOL')) {
        kind = 'tool';
        toolName = String(obj.tool_name || obj.name || lastToolNameByIndex.get(stepIdx) || '').trim();
      } else if (stepType === 'PLANNER_RESPONSE') {
        kind = thinking.length > content.length * 1.4 ? 'thinking' : 'assistant';
      } else if (stepType === 'SYSTEM_MESSAGE' || stepType === 'SYSTEM_SDK') {
        kind = 'system';
      }

      const estTokens = Math.max(1, Math.round(rawChars / 3.4));
      const compactPreview = (content || thinking)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 90);
      const label =
        kind === 'tool'
          ? toolName
            ? `工具输出 · ${toolName}`
            : `工具输出 #${stepIdx}`
          : kind === 'user'
            ? `用户输入 #${stepIdx}`
            : kind === 'thinking'
              ? `模型思考 #${stepIdx}`
              : kind === 'system'
                ? `系统注入 #${stepIdx}`
                : `模型回复 #${stepIdx}`;

      entries.push({
        stepIndex: stepIdx,
        kind,
        toolName,
        label,
        preview: compactPreview,
        estTokens,
        chars: rawChars,
        createdAtMs,
      });
    }

    entries.sort((a, b) => b.estTokens - a.estTokens);
    const totalEst = entries.reduce((acc, e) => acc + e.estTokens, 0);
    const top = entries.slice(0, 10).map((e, idx) => ({
      ...e,
      rank: idx + 1,
      sharePct: totalEst > 0 ? Number(((e.estTokens / totalEst) * 100).toFixed(1)) : 0,
    }));

    if (HOTSPOT_TRANSCRIPT_CACHE.size > 32) {
      const oldestKey = HOTSPOT_TRANSCRIPT_CACHE.keys().next().value;
      if (oldestKey) HOTSPOT_TRANSCRIPT_CACHE.delete(oldestKey);
    }
    HOTSPOT_TRANSCRIPT_CACHE.set(filePath, { sig, items: top });
    return top.slice(0, limit);
  } catch {
    return null;
  }
}

function queryContextHotspotsFromDb(db, { convId, totalUsed = 0, appDataDir = '', limit = 5 } = {}) {
  const safeLimit = Math.max(1, Math.min(10, Number(limit) || 5));
  if (!convId || convId === '__new_conversation__') return [];

  const transcriptPath = findTranscriptFileForConv(appDataDir, convId);
  if (transcriptPath) {
    const parsed = parseHotspotsFromTranscript(transcriptPath, safeLimit);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const denom = Math.max(totalUsed, parsed.reduce((a, b) => a + b.estTokens, 0), 1);
      return parsed.map((item, idx) => ({
        ...item,
        rank: idx + 1,
        sharePct: Number(Math.min(100, (item.estTokens / denom) * 100).toFixed(1)),
      }));
    }
  }

  // Fallback: derive top context-expanding turns directly from step_ledger deltas
  try {
    const rows = db
      .prepare(
        `SELECT step_index, step_type, created_at_ms, model,
                input_tokens, cache_read_tokens, output_tokens,
                content_chars, thinking_chars, tool_calls_count
         FROM step_ledger
         WHERE conv_id = ?
         ORDER BY step_index ASC, created_at_ms ASC`
      )
      .all(convId);
    if (!rows.length) return [];

    let start = 0;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (String(rows[i].step_type || '').toUpperCase() === 'CHECKPOINT') {
        start = i + 1;
        break;
      }
    }

    const candidates = [];
    let prevCtx = 0;
    for (let i = start; i < rows.length; i += 1) {
      const r = rows[i];
      const stType = String(r.step_type || '').toUpperCase();
      const stepIndex = Number(r.step_index || i);
      const createdAtMs = Number(r.created_at_ms || 0);
      const chars = Number(r.content_chars || 0) + Number(r.thinking_chars || 0);

      if (stType === 'PLANNER_RESPONSE') {
        const curCtx = Number(r.input_tokens || 0) + Number(r.cache_read_tokens || 0);
        const outTok = Number(r.output_tokens || 0);
        const deltaIn = prevCtx > 0 ? Math.max(0, curCtx - prevCtx) : Math.max(0, curCtx - BASE_SYSTEM_ESTIMATE);
        prevCtx = curCtx + outTok;
        const estTokens = Math.max(deltaIn, outTok, Math.round(chars / 3.4));
        if (estTokens < 300) continue;
        const hasTools = Number(r.tool_calls_count || 0) > 0;
        candidates.push({
          stepIndex,
          kind: deltaIn > outTok * 1.8 ? 'tool' : 'assistant',
          toolName: '',
          label:
            deltaIn > outTok * 1.8
              ? `第 #${stepIndex} 步上下文增量（工具/附件）`
              : hasTools
                ? `第 #${stepIndex} 步回复与工具调用`
                : `第 #${stepIndex} 步模型回复`,
          preview: `${String(r.model || '').trim() || '模型'} · 新增约 ${estTokens.toLocaleString('en-US')} tok`,
          estTokens,
          chars,
          createdAtMs,
        });
      } else if (chars >= 800) {
        const estTokens = Math.round(chars / 3.4);
        candidates.push({
          stepIndex,
          kind: stType === 'USER_INPUT' ? 'user' : 'tool',
          toolName: '',
          label: stType === 'USER_INPUT' ? `用户输入 #${stepIndex}` : `工具输出 #${stepIndex}`,
          preview: `约 ${chars.toLocaleString('en-US')} 字符`,
          estTokens,
          chars,
          createdAtMs,
        });
      }
    }

    candidates.sort((a, b) => b.estTokens - a.estTokens);
    const denom = Math.max(totalUsed, candidates.reduce((a, b) => a + b.estTokens, 0), 1);
    return candidates.slice(0, safeLimit).map((item, idx) => ({
      ...item,
      rank: idx + 1,
      sharePct: Number(Math.min(100, (item.estTokens / denom) * 100).toFixed(1)),
    }));
  } catch {
    return [];
  }
}

export function queryContextHotspots(cacheDbPath, { convId = '', appDataDir = '', limit = 5 } = {}) {
  const db = openReadOnlyCacheDb(cacheDbPath);
  if (!db) return { ok: true, convId, items: [] };
  try {
    const row = convId
      ? db.prepare(`SELECT latest_context_tokens FROM conv_latest_metrics WHERE conv_id = ?`).get(convId)
      : null;
    const totalUsed = Number(row?.latest_context_tokens || 0);
    const items = queryContextHotspotsFromDb(db, {
      convId,
      totalUsed,
      appDataDir: appDataDir || inferAppDataDirFromCacheDb(cacheDbPath),
      limit,
    });
    return { ok: true, convId, totalUsed, items };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}

function escapeCsvCell(val) {
  let str = val === null || val === undefined ? '' : String(val);
  // Mitigate CSV formula injection when opened in Excel
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const DROP_REASON_ZH = {
  model_switch: '切换模型',
  tier_switch: '切换档位',
  compact_reset: '对话压缩',
  idle_ttl: '空闲超时',
  error_retry: '异常重试',
  host_restart: '宿主重建',
  prefix_break: '部分失效',
  cache_evict: '节点穿透',
};

/**
 * Build UTF-8 BOM CSV export for usage summary or per-request logs.
 */
export async function buildUsageExportCsv(cacheDbPath, opts = {}) {
  const mode = opts.mode === 'summary' ? 'summary' : 'requests';
  const scope = opts.scope === 'global' ? 'global' : 'current';
  const range = ['today', '7d', '30d'].includes(opts.range) ? opts.range : 'today';
  const convId = typeof opts.convId === 'string' ? opts.convId.trim() : '';
  const model = typeof opts.model === 'string' ? opts.model.trim() : '';
  const status = ['all', 'ok', 'error', 'cache_drop'].includes(opts.status) ? opts.status : 'all';
  const convTitleMap = opts.convTitleMap instanceof Map ? opts.convTitleMap : null;

  const lines = [];
  if (mode === 'summary') {
    const snap = await queryTelemetrySnapshot(cacheDbPath, null, null, {
      scope,
      range,
      convId: scope === 'current' ? convId : '',
      isExplicitConvId: scope === 'current',
    });
    const models = Array.isArray(snap?.tokenUsage?.models) ? snap.tokenUsage.models : [];
    lines.push(
      [
        '模型',
        '请求次数',
        '总Token',
        '未命中输入',
        '缓存命中',
        '输出Token',
        '缓存命中率(%)',
        '估算费用(USD)',
        '占比(%)',
        '类型',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
    for (const m of models) {
      lines.push(
        [
          m.model || m.id || m.label || '',
          m.calls ?? m.auditMeta?.calls ?? 0,
          m.totalTokens ?? 0,
          m.uncachedInput ?? 0,
          m.cacheRead ?? 0,
          m.output ?? 0,
          m.cacheHitPct ?? '',
          m.isSafetyAudit ? (m.auditMeta?.estimatedRefCostUsd ?? '') : (m.estimatedCostUsd ?? ''),
          m.sharePct ?? 0,
          m.isSafetyAudit ? '安全审查(估算)' : '常规调用',
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
  } else {
    const res = queryRequestLogs(cacheDbPath, {
      scope,
      range,
      convId,
      model,
      status,
      limit: 200,
      offset: 0,
      convTitleMap,
    });
    // Collect up to 2000 rows via simple paging if needed
    const allItems = [...(res.items || [])];
    let curOffset = allItems.length;
    while (res.hasMore && allItems.length < 2000) {
      const next = queryRequestLogs(cacheDbPath, {
        scope,
        range,
        convId,
        model,
        status,
        limit: 200,
        offset: curOffset,
        convTitleMap,
      });
      if (!next.items || next.items.length === 0) break;
      allItems.push(...next.items);
      curOffset += next.items.length;
      if (!next.hasMore) break;
    }

    lines.push(
      [
        '时间',
        '会话标题',
        '工作区',
        '步骤',
        '模型',
        '请求模型',
        '总输入',
        '缓存命中',
        '未命中输入',
        '输出',
        '思考Token',
        '缓存命中率(%)',
        '缓存失效原因',
        'TTFT(ms)',
        '耗时(ms)',
        '速度(tok/s)',
        '估算费用(USD)',
        '状态',
        '错误/备注',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
    for (const row of allItems) {
      const iso = row.createdAtMs ? new Date(row.createdAtMs).toISOString().replace('T', ' ').slice(0, 19) : '';
      const dropLabel = row.cacheDropReason
        ? `${DROP_REASON_ZH[row.cacheDropReason] || row.cacheDropReason}${row.cacheDropGapMin ? `(${row.cacheDropGapMin}m)` : ''}`
        : '';
      lines.push(
        [
          iso,
          row.convTitle || row.convId || '',
          row.convWorkspace || '',
          row.stepIndex ?? 0,
          row.model || '',
          row.requestedModelLabel || row.requestedModel || '',
          row.totalInput ?? 0,
          row.cacheRead ?? 0,
          row.uncachedInput ?? 0,
          row.output ?? 0,
          row.thinkingTokens ?? '',
          row.cacheHitPct ?? '',
          dropLabel,
          row.ttftMs ?? '',
          row.durationMs ?? '',
          row.tokPerSec ?? '',
          row.isSafetyAudit ? (row.auditRefCostUsd ?? '') : (row.estimatedCostUsd ?? ''),
          row.statusLabel || row.status || '',
          row.errorText || '',
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `agy-usage-${mode}-${scope}-${range}-${stamp}.csv`;
  return {
    filename,
    csv: `\uFEFF${lines.join('\r\n')}\r\n`,
    rowCount: Math.max(0, lines.length - 1),
  };
}
