/**
 * Shared Family-Group Local Quota Attribution Tracker.
 *
 * Estimates each shared 5h/weekly quota pool's local share from read-only `telemetry_cache.db`
 * vs. official quota snapshots with zero extra RPCs, kernel-enforced cross-process SQLite locking,
 * strict schema/version preservation, privacy-hashed account IDs, and conserved breakdowns.
 */

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomicWriteJson } from './paths.mjs';
import { queryQuotaLocalWorkBySpecs } from './telemetry.mjs';

const STATE_VERSION = 4;
const FIVE_HOUR_MS = 5 * 3600_000;
const WEEKLY_MS = 7 * 24 * 3600_000;
const RESET_JUMP_5H_MS = 5 * 60_000;
const RESET_JUMP_WEEKLY_MS = 30 * 60_000;
const RESET_AMBIGUOUS_5H_MS = 2.5 * 3600_000;
const RESET_AMBIGUOUS_WEEKLY_MS = 3.5 * 24 * 3600_000;
const REBOUND_RESET_PCT = 5.0;
const MIN_MEANINGFUL_DROP_PCT = 0.05;
const MIN_WORK_FOR_CALIBRATION = 0.005;
const MAX_RATE_SAMPLES = 24;
const MAX_PERSISTED_ACCOUNTS = 16;
const MAX_CALIBRATION_BUCKETS = 16;
const MAX_UNSETTLED_DROPS = 6;
const MAX_RECONCILED_STEP_RECORDS = 512;
const CONCURRENT_MULTIPLIER = 1.8;
const CONCURRENT_BASE_TOLERANCE_PCT = 1.5;
const UPWARD_RECAL_MIN_PROBES = 4;
const UPWARD_RECAL_MAX_WINDOW_MS = 30 * 60_000;
const UPWARD_RECAL_MIN_WORK_SPREAD = 1.5;
const UPWARD_RECAL_MAX_REL_SPREAD = 0.15;
const DOWNWARD_CALIBRATION_FLOOR_RATIO = 0.85;
const LATE_STEP_GRACE_MS = 30_000;
const LATE_STEP_LOOKBACK_MS = 15_000;
const CARRY_WORK_TTL_MS = 5 * 60_000;
const STALE_PENDING_IDLE_MS = 15 * 60_000;
const LOCK_WAIT_TIMEOUT_MS = 20_000;
const LOCK_POLL_MS = 10;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WINDOW_NON_NEG_NUM_FIELDS = [
  'lastDropAtMs', 'resetTimeMs', 'carryLocalWorkExpiresAtMs', 'reconciledOverflowTsMs',
  'lastRemainingPct', 'lastAccountedRemainingPct', 'preExistingUsedPct', 'myUsedPct',
  'otherUsedPct', 'unattributedUsedPct', 'reboundCreditPct', 'carryLocalWork',
];

export const DEFAULT_FAMILY_BUDGET = Object.freeze({
  enabled: false,
  memberCount: 4,
  fiveHourCapPct: 25,
  weeklyCapPct: 25,
});

const round1 = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 10) / 10 : 0);
const round4 = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 10000) / 10000 : 0);
const clampPct = (n, min = 0, max = 100) => (Number.isFinite(Number(n)) ? Math.max(min, Math.min(max, Number(n))) : min);
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNonNeg = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isFinitePos = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const makeCodedError = (code, message) => Object.assign(new Error(message), { code });

function toFiniteNumber(val, fallback = null) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean' || typeof val === 'object') {
    return fallback;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function toPositiveMs(val, fallback = 0) {
  const n = toFiniteNumber(val, null);
  return n !== null && n > 0 ? n : fallback;
}

function parseStrictIntInRange(raw, min, max) {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= min && raw <= max ? raw : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,3}$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  }
  return null;
}

function computeMedian(values) {
  const nums = (Array.isArray(values) ? values : []).map(Number).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export function validateBudgetInput(raw) {
  if (!isPlainObject(raw)) return { ok: false, errorCode: 'invalid_payload', error: '预算参数格式无效' };
  const hasAny = raw.enabled !== undefined || raw.memberCount !== undefined || raw.fiveHourCapPct !== undefined || raw.weeklyCapPct !== undefined;
  if (!hasAny) return { ok: false, errorCode: 'invalid_payload', error: '请至少提供一项预算设置' };

  const parsed = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') return { ok: false, errorCode: 'invalid_payload', error: '共享预算开关参数无效' };
    parsed.enabled = raw.enabled;
  }
  if (raw.memberCount !== undefined) {
    const n = parseStrictIntInRange(raw.memberCount, 1, 12);
    if (n === null) return { ok: false, errorCode: 'invalid_member_count', error: '共享人数需为 1~12 的整数' };
    parsed.memberCount = n;
  }
  for (const [k, label] of [['fiveHourCapPct', '5h'], ['weeklyCapPct', '周']]) {
    if (raw[k] !== undefined) {
      const n = parseStrictIntInRange(raw[k], 1, 100);
      if (n === null) return { ok: false, errorCode: 'invalid_cap', error: `${label} 预算上限需为 1~100 的整数` };
      parsed[k] = n;
    }
  }
  return { ok: true, value: parsed };
}

export function normalizeFamilyBudget(raw, fallback = DEFAULT_FAMILY_BUDGET) {
  const src = isPlainObject(raw) ? raw : {};
  const fb = isPlainObject(fallback) ? fallback : DEFAULT_FAMILY_BUDGET;
  const memberCount = Math.max(1, Math.min(12, Math.round(toFiniteNumber(src.memberCount, toFiniteNumber(fb.memberCount, 4)))));
  const defaultShare = Math.max(1, Math.min(100, Math.floor(100 / memberCount)));
  const pickCap = (key) => {
    const direct = toFiniteNumber(src[key], null);
    const base = direct !== null
      ? direct
      : (src.memberCount !== undefined && src[key] === undefined ? defaultShare : toFiniteNumber(fb[key], defaultShare));
    return Math.max(1, Math.min(100, Math.round(base)));
  };
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : (typeof fb.enabled === 'boolean' ? fb.enabled : false),
    memberCount,
    fiveHourCapPct: pickCap('fiveHourCapPct'),
    weeklyCapPct: pickCap('weeklyCapPct'),
  };
}

export function normalizeAccountId(rawInput) {
  const raw = String(rawInput || '').trim().toLowerCase();
  if (!raw || raw === 'default') return '';
  if (/^acct_[a-f0-9]{16}$/.test(raw)) return raw;
  return `acct_${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)}`;
}

const resolveAccountKeyFromSummary = (s) => normalizeAccountId(String(s?.userEmail || s?.email || '').trim().toLowerCase());
const normalizePlanTierKey = (s) => String(s?.rawTierId || s?.planTier || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '_').slice(0, 48) || 'default';

const createEmptyState = () => ({
  version: STATE_VERSION,
  activeAccountKey: '',
  activeAccountSinceMs: 0,
  activeAccountLastSnapshotMs: 0,
  activeAccountEpoch: 0,
  accounts: {},
  updatedAtMs: 0,
});

function validateWindowStructure(win) {
  if (!isPlainObject(win) || !isFinitePos(win.trackedSinceMs) || !isFinitePos(win.lastFetchedAtMs)) return false;
  if (WINDOW_NON_NEG_NUM_FIELDS.some((f) => win[f] !== undefined && !isFiniteNonNeg(win[f]))) return false;
  if (win.resetEpoch !== undefined && !isNonNegInt(win.resetEpoch)) return false;
  if (win.idlePollsSinceStep !== undefined && !isNonNegInt(win.idlePollsSinceStep)) return false;
  if (win.windowRev !== undefined && (!isNonNegInt(win.windowRev) || win.windowRev < 1)) return false;
  if (win.poolSignature !== undefined && typeof win.poolSignature !== 'string') return false;
  if (win.lastAttributionMode !== undefined && typeof win.lastAttributionMode !== 'string') return false;
  if (win.unsettledDrops !== undefined) {
    if (!Array.isArray(win.unsettledDrops)) return false;
    for (const d of win.unsettledDrops) {
      if (!isPlainObject(d) || !isFinitePos(d.dropAtMs) || !isFinitePos(d.expiresAtMs) || !isFiniteNonNeg(d.remainingDrop)) return false;
      if (d.prevFetchAtMs !== undefined && !isFiniteNonNeg(d.prevFetchAtMs)) return false;
      if (d.originalDrop !== undefined && !isFiniteNonNeg(d.originalDrop)) return false;
      if (d.matchedExpectedPct !== undefined && !isFiniteNonNeg(d.matchedExpectedPct)) return false;
      if (d.hasMatchedLocal !== undefined && typeof d.hasMatchedLocal !== 'boolean') return false;
      if (d.poolSignature !== undefined && typeof d.poolSignature !== 'string') return false;
    }
  }
  if (win.reconciledStepIds !== undefined && (!Array.isArray(win.reconciledStepIds) || win.reconciledStepIds.some((s) => typeof s !== 'string'))) return false;
  if (win.reconciledStepRecords !== undefined) {
    if (!Array.isArray(win.reconciledStepRecords)) return false;
    if (win.reconciledStepRecords.some((r) => !isPlainObject(r) || typeof r.id !== 'string' || !isFinitePos(r.ts))) return false;
  }
  return true;
}

function validateDiskStateStructure(raw) {
  if (!isPlainObject(raw) || !isPlainObject(raw.accounts)) return false;
  if (raw.activeAccountKey !== undefined && typeof raw.activeAccountKey !== 'string') return false;
  if (raw.activeAccountEpoch !== undefined && !isNonNegInt(raw.activeAccountEpoch)) return false;
  if ([raw.activeAccountSinceMs, raw.activeAccountLastSnapshotMs, raw.updatedAtMs].some((v) => v !== undefined && !isFiniteNonNeg(v))) return false;

  for (const acct of Object.values(raw.accounts)) {
    if (!isPlainObject(acct)) return false;
    if ([acct.budgetUpdatedAtMs, acct.resetAtMs].some((v) => v !== undefined && !isFiniteNonNeg(v))) return false;
    if (acct.resetEpoch !== undefined && !isNonNegInt(acct.resetEpoch)) return false;
    if (acct.budget !== undefined && acct.budget !== null) {
      if (!isPlainObject(acct.budget)) return false;
      if (acct.budget.enabled !== undefined && typeof acct.budget.enabled !== 'boolean') return false;
      if ([acct.budget.memberCount, acct.budget.fiveHourCapPct, acct.budget.weeklyCapPct].some((v) => v !== undefined && !isFinitePos(v))) return false;
    }
    if (acct.groups !== undefined) {
      if (!isPlainObject(acct.groups)) return false;
      for (const g of Object.values(acct.groups)) {
        if (!isPlainObject(g)) return false;
        for (const wKey of ['fiveHour', 'weekly']) {
          if (g[wKey] !== undefined && g[wKey] !== null && !validateWindowStructure(g[wKey])) return false;
        }
      }
    }
    if (acct.calibration !== undefined) {
      if (!isPlainObject(acct.calibration)) return false;
      for (const c of Object.values(acct.calibration)) {
        if (!isPlainObject(c)) return false;
        if (c.rateSamples !== undefined && (!Array.isArray(c.rateSamples) || c.rateSamples.some((s) => !isFinitePos(s)))) return false;
        if (c.pctPerUsd !== undefined && c.pctPerUsd !== null && !isFinitePos(c.pctPerUsd)) return false;
        if (c.updatedAtMs !== undefined && !isFiniteNonNeg(c.updatedAtMs)) return false;
      }
    }
    if (acct.history !== undefined && (!Array.isArray(acct.history) || acct.history.some((h) => !isPlainObject(h)))) return false;
  }
  return true;
}

function getRemainingPctFloat(bucket) {
  if (!bucket || bucket.disabled) return null;
  const frac = toFiniteNumber(bucket.remainingFraction, null);
  if (frac !== null) return clampPct(frac * 100);
  const exact = toFiniteNumber(bucket.remainingPctExact, toFiniteNumber(bucket.remainingPct, null));
  return exact !== null ? clampPct(exact) : null;
}

export function normalizeWindowBreakdown(remPct, { myUsedPct = 0, preExistingUsedPct = 0, unattributedUsedPct = 0, otherUsedPct = null } = {}) {
  const safeRem = clampPct(toFiniteNumber(remPct, 100));
  const poolUsedPct = round1(clampPct(100 - safeRem));
  let rawMy = Math.max(0, toFiniteNumber(myUsedPct, 0));
  let rawPre = Math.max(0, toFiniteNumber(preExistingUsedPct, 0));
  let rawUnattr = Math.max(0, toFiniteNumber(unattributedUsedPct, 0));
  const rawOther = otherUsedPct === null || otherUsedPct === undefined
    ? Math.max(0, poolUsedPct - rawMy - rawPre - rawUnattr)
    : Math.max(0, toFiniteNumber(otherUsedPct, 0));
  const rawTotal = rawMy + rawPre + rawUnattr + rawOther;
  if (rawTotal > poolUsedPct + 0.0001 && rawTotal > 0) {
    const scale = poolUsedPct / rawTotal;
    rawMy *= scale;
    rawPre *= scale;
    rawUnattr *= scale;
  }
  const my = round1(clampPct(rawMy, 0, poolUsedPct));
  const pre = round1(clampPct(rawPre, 0, Math.max(0, round1(poolUsedPct - my))));
  const unattr = round1(clampPct(rawUnattr, 0, Math.max(0, round1(poolUsedPct - my - pre))));
  return {
    remainingPct: round1(safeRem),
    poolUsedPct,
    myUsedPct: my,
    preExistingUsedPct: pre,
    unattributedUsedPct: unattr,
    otherUsedPct: round1(Math.max(0, poolUsedPct - my - pre - unattr)),
  };
}

function classifyWindowReset(prevWin, currRemPct, currResetMs, isFull, windowKind, nowMs) {
  if (!prevWin) return { reset: false, ambiguous: false };
  const prevRem = toFiniteNumber(prevWin.lastRemainingPct, null);
  const prevReset = toPositiveMs(prevWin.resetTimeMs, 0);
  const jumpThreshold = windowKind === '5h' ? RESET_JUMP_5H_MS : RESET_JUMP_WEEKLY_MS;
  const ambiguousJump = windowKind === '5h' ? RESET_AMBIGUOUS_5H_MS : RESET_AMBIGUOUS_WEEKLY_MS;
  const sameFutureCycle = prevReset > 0 && currResetMs > 0 && Math.abs(currResetMs - prevReset) <= jumpThreshold && nowMs < prevReset;

  if (prevReset > 0 && nowMs >= prevReset && prevRem !== null && currRemPct > prevRem + 0.5) {
    return { reset: true, ambiguous: false };
  }
  if (prevReset > 0 && currResetMs > 0 && currResetMs - prevReset > jumpThreshold) {
    if (nowMs >= prevReset || isFull || currRemPct >= 99.5 || (prevRem !== null && currRemPct - prevRem >= REBOUND_RESET_PCT)) {
      return { reset: true, ambiguous: false };
    }
    return currResetMs - prevReset >= ambiguousJump ? { reset: true, ambiguous: true } : { reset: false, ambiguous: false };
  }
  if ((isFull || currRemPct >= 99.9) && prevRem !== null && prevRem < 99.5 && !sameFutureCycle) {
    return { reset: true, ambiguous: false };
  }
  if (prevRem !== null && currRemPct - prevRem >= REBOUND_RESET_PCT && !sameFutureCycle) {
    return { reset: true, ambiguous: false };
  }
  return { reset: false, ambiguous: false };
}

const resolveWorkUnitFromFields = (costUsd, weightedTokens) =>
  Number(costUsd || 0) > 0 ? Number(costUsd) : (Number(weightedTokens || 0) > 0 ? Number(weightedTokens) / 1_000_000 : 0);
const resolvePendingWorkUnit = (work) => (work ? resolveWorkUnitFromFields(work.pendingCostUsd, work.pendingWeightedTokens) : 0);

function createWindowRecord(opts) {
  const safeRem = round4(clampPct(toFiniteNumber(opts.lastRemainingPct, 100)));
  const normRecords = Array.isArray(opts.reconciledStepRecords)
    ? opts.reconciledStepRecords.filter((r) => r && typeof r.id === 'string' && r.id)
        .map((r) => ({ id: r.id, ts: toPositiveMs(r.ts, opts.lastFetchedAtMs) }))
        .slice(-MAX_RECONCILED_STEP_RECORDS)
    : [];
  const normIds = normRecords.length > 0
    ? normRecords.map((r) => r.id)
    : (Array.isArray(opts.reconciledStepIds) ? opts.reconciledStepIds.filter((s) => typeof s === 'string' && s).slice(-MAX_RECONCILED_STEP_RECORDS) : []);
  return {
    trackedSinceMs: opts.trackedSinceMs,
    lastFetchedAtMs: opts.lastFetchedAtMs,
    lastDropAtMs: toPositiveMs(opts.lastDropAtMs, opts.trackedSinceMs),
    lastRemainingPct: safeRem,
    lastAccountedRemainingPct: safeRem,
    resetTimeMs: toPositiveMs(opts.resetTimeMs, 0),
    resetEpoch: Math.max(0, Math.round(Number(opts.resetEpoch) || 0)),
    windowRev: Math.max(1, Math.round(Number(opts.windowRev) || 1)),
    poolSignature: String(opts.poolSignature || ''),
    preExistingUsedPct: round4(clampPct(opts.preExistingUsedPct ?? 0)),
    myUsedPct: round4(clampPct(opts.myUsedPct ?? 0)),
    otherUsedPct: round4(clampPct(opts.otherUsedPct ?? 0)),
    unattributedUsedPct: round4(clampPct(opts.unattributedUsedPct ?? 0)),
    reboundCreditPct: round4(Math.max(0, toFiniteNumber(opts.reboundCreditPct, 0))),
    carryLocalWork: round4(Math.max(0, toFiniteNumber(opts.carryLocalWork, 0))),
    carryLocalWorkExpiresAtMs: toPositiveMs(opts.carryLocalWorkExpiresAtMs, 0),
    unsettledDrops: Array.isArray(opts.unsettledDrops) ? opts.unsettledDrops.slice(-MAX_UNSETTLED_DROPS) : [],
    reconciledStepIds: normIds,
    reconciledStepRecords: normRecords,
    reconciledOverflowTsMs: toPositiveMs(opts.reconciledOverflowTsMs, 0),
    hasEstimatedSegments: Boolean(opts.hasEstimatedSegments),
    idlePollsSinceStep: Math.max(0, Math.round(Number(opts.idlePollsSinceStep) || 0)),
    lastAttributionMode: opts.lastAttributionMode || 'baseline',
  };
}

function evaluateBudgetStatus(myUsedPct, capPct) {
  const cap = Math.max(1, Number(capPct) || 25);
  const ratio = Math.max(0, Number(myUsedPct) || 0) / cap;
  return { capPct: cap, ratioPct: round1(ratio * 100), status: ratio >= 1.0 ? 'over' : ratio >= 0.8 ? 'warn' : 'ok' };
}

function resolveEffectiveGroupKeyForPool(pool) {
  if (!pool) return 'gemini';
  if (pool.isIndependent) {
    if (pool.key === 'gemini_argon') return 'argon';
    if (pool.key === 'gemini_carbon') return 'carbon';
  }
  return pool.parentKey || 'gemini';
}

function buildGroupToLocalPoolsMap(detailedPools) {
  const map = new Map();
  const add = (g, p) => { if (g && p) { if (!map.has(g)) map.set(g, new Set()); map.get(g).add(p); } };
  for (const p of Array.isArray(detailedPools) ? detailedPools : []) if (p?.key) add(resolveEffectiveGroupKeyForPool(p), p.key);
  if (!map.has('gemini')) add('gemini', 'gemini_standard');
  if (!map.has('gpt_claude')) add('gpt_claude', 'gpt_claude');
  return map;
}

function getLatestGroupTimestamp(acct) {
  let maxTs = Math.max(toPositiveMs(acct?.budgetUpdatedAtMs, 0), toPositiveMs(acct?.resetAtMs, 0));
  for (const g of Object.values(acct?.groups || {})) {
    if (!isPlainObject(g)) continue;
    maxTs = Math.max(maxTs, toPositiveMs(g.fiveHour?.lastFetchedAtMs, 0), toPositiveMs(g.weekly?.lastFetchedAtMs, 0));
  }
  return maxTs;
}

function migrateAccountKeys(rawAccounts) {
  const out = {};
  if (!isPlainObject(rawAccounts)) return out;
  for (const [k, v] of Object.entries(rawAccounts)) {
    const safeKey = isPlainObject(v) ? normalizeAccountId(k) : '';
    if (safeKey && (!out[safeKey] || getLatestGroupTimestamp(v) >= getLatestGroupTimestamp(out[safeKey]))) {
      out[safeKey] = v;
    }
  }
  return out;
}

function pruneCalibrationMap(calMap) {
  const entries = Object.entries(calMap || {}).filter(([k, v]) => typeof k === 'string' && k && isPlainObject(v));
  if (entries.length <= MAX_CALIBRATION_BUCKETS) return Object.fromEntries(entries);
  entries.sort((a, b) => toPositiveMs(b[1]?.updatedAtMs, 0) - toPositiveMs(a[1]?.updatedAtMs, 0) || (b[1]?.rateSamples?.length || 0) - (a[1]?.rateSamples?.length || 0));
  return Object.fromEntries(entries.slice(0, MAX_CALIBRATION_BUCKETS));
}

function pruneStateForPersistence(targetState) {
  const entries = Object.entries(targetState.accounts || {});
  if (entries.length > MAX_PERSISTED_ACCOUNTS) {
    const active = targetState.activeAccountKey || '';
    entries.sort((a, b) => (a[0] === active ? -1 : b[0] === active ? 1 : getLatestGroupTimestamp(b[1]) - getLatestGroupTimestamp(a[1])));
    targetState.accounts = Object.fromEntries(entries.slice(0, MAX_PERSISTED_ACCOUNTS));
  }
  for (const acct of Object.values(targetState.accounts || {})) {
    if (isPlainObject(acct?.calibration)) acct.calibration = pruneCalibrationMap(acct.calibration);
  }
}

function mergeCalibrationBuckets(lCalMap, dCalMap) {
  const merged = {};
  for (const k of new Set([...Object.keys(dCalMap || {}), ...Object.keys(lCalMap || {})])) {
    const lc = lCalMap?.[k];
    const dc = dCalMap?.[k];
    if (!lc || !dc) merged[k] = lc || dc;
    else {
      const lTs = toPositiveMs(lc.updatedAtMs, 0);
      const dTs = toPositiveMs(dc.updatedAtMs, 0);
      merged[k] = dTs > lTs || (dTs === lTs && (dc.rateSamples?.length || 0) > (lc.rateSamples?.length || 0)) ? dc : lc;
    }
  }
  return pruneCalibrationMap(merged);
}

function windowProgressScore(win) {
  if (!isPlainObject(win)) return -Infinity;
  const rec = Math.max(win.reconciledStepRecords?.length || 0, win.reconciledStepIds?.length || 0);
  const uns = Array.isArray(win.unsettledDrops) ? win.unsettledDrops.length : 0;
  return rec * 1000 - uns * 100 + toFiniteNumber(win.myUsedPct, 0) + toFiniteNumber(win.otherUsedPct, 0);
}

function mergeStates(localState, diskState) {
  if (!isPlainObject(diskState)) return localState;
  const merged = createEmptyState();
  const lSnap = toPositiveMs(localState.activeAccountLastSnapshotMs, toPositiveMs(localState.activeAccountSinceMs, 0));
  const dSnap = toPositiveMs(diskState.activeAccountLastSnapshotMs, toPositiveMs(diskState.activeAccountSinceMs, 0));
  const lEpoch = Math.max(0, Math.round(Number(localState.activeAccountEpoch) || 0));
  const dEpoch = Math.max(0, Math.round(Number(diskState.activeAccountEpoch) || 0));
  const pickDisk = dSnap > lSnap || (dSnap === lSnap && (dEpoch > lEpoch || (dEpoch === lEpoch && !diskState.activeAccountKey && Boolean(localState.activeAccountKey))));
  const chosen = pickDisk ? diskState : localState;
  merged.activeAccountKey = chosen.activeAccountKey ? normalizeAccountId(chosen.activeAccountKey) : '';
  merged.activeAccountSinceMs = toPositiveMs(chosen.activeAccountSinceMs, 0);
  merged.activeAccountLastSnapshotMs = pickDisk ? dSnap : lSnap;
  merged.activeAccountEpoch = Math.max(lEpoch, dEpoch);

  for (const rawKey of new Set([...Object.keys(diskState.accounts || {}), ...Object.keys(localState.accounts || {})])) {
    const key = normalizeAccountId(rawKey);
    if (!key) continue;
    const lAcct = localState.accounts?.[key];
    const dAcct = diskState.accounts?.[key];
    if (!lAcct || !dAcct) {
      merged.accounts[key] = lAcct || dAcct;
      continue;
    }
    const mergedResetAtMs = Math.max(toPositiveMs(lAcct.resetAtMs, 0), toPositiveMs(dAcct.resetAtMs, 0));
    const mergedResetEpoch = Math.max(Math.round(Number(lAcct.resetEpoch) || 0), Math.round(Number(dAcct.resetEpoch) || 0), 0);
    const lBudTs = toPositiveMs(lAcct.budgetUpdatedAtMs, 0);
    const dBudTs = toPositiveMs(dAcct.budgetUpdatedAtMs, 0);
    const mergedAcct = {
      budget: dBudTs > lBudTs ? dAcct.budget : lAcct.budget,
      budgetUpdatedAtMs: Math.max(lBudTs, dBudTs),
      resetAtMs: mergedResetAtMs,
      resetEpoch: mergedResetEpoch,
      groups: {},
      calibration: mergeCalibrationBuckets(lAcct.calibration, dAcct.calibration),
    };
    for (const gKey of new Set([...Object.keys(dAcct.groups || {}), ...Object.keys(lAcct.groups || {})])) {
      const nextGroup = {};
      for (const wKey of ['fiveHour', 'weekly']) {
        const lw = lAcct.groups?.[gKey]?.[wKey];
        const dw = dAcct.groups?.[gKey]?.[wKey];
        const valid = (w) => Boolean(w) && toPositiveMs(w.lastFetchedAtMs, 0) > mergedResetAtMs && toPositiveMs(w.trackedSinceMs, 0) >= mergedResetAtMs && Math.max(0, Math.round(Number(w.resetEpoch) || 0)) >= mergedResetEpoch;
        const lOk = valid(lw);
        const dOk = valid(dw);
        if (lOk && dOk) {
          const lTs = toPositiveMs(lw.lastFetchedAtMs, 0);
          const dTs = toPositiveMs(dw.lastFetchedAtMs, 0);
          const lRev = Math.max(0, Math.round(Number(lw.windowRev) || 0));
          const dRev = Math.max(0, Math.round(Number(dw.windowRev) || 0));
          const lWins = lTs > dTs || (lTs === dTs && (lRev > dRev || (lRev === dRev && windowProgressScore(lw) >= windowProgressScore(dw))));
          nextGroup[wKey] = lWins ? lw : dw;
        } else if (lOk || dOk) {
          nextGroup[wKey] = lOk ? lw : dw;
        }
      }
      if (Object.keys(nextGroup).length > 0) mergedAcct.groups[gKey] = nextGroup;
    }
    merged.accounts[key] = mergedAcct;
  }

  merged.updatedAtMs = Math.max(toPositiveMs(localState.updatedAtMs, 0), toPositiveMs(diskState.updatedAtMs, 0));
  pruneStateForPersistence(merged);
  return merged;
}

async function fencedAtomicWriteJson(filePath, obj, isOwned) {
  if (typeof isOwned === 'function' && !isOwned()) throw makeCodedError('lock_lost', '本地配额状态锁已失效，取消覆盖写入');
  fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fsSync.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  try {
    let lastErr;
    for (let i = 0; i < 4; i += 1) {
      if (typeof isOwned === 'function' && !isOwned()) throw makeCodedError('lock_lost', '写盘前失去本地配额状态锁，已取消提交');
      try {
        fsSync.renameSync(tmp, filePath);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_RENAME_CODES.has(err?.code) || i === 3) throw err;
        await sleepMs(20 * (i + 1));
      }
    }
    throw lastErr;
  } finally {
    try { if (fsSync.existsSync(tmp)) fsSync.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

const inProcessLockHolders = new Map();

async function acquireInProcessMutex(normKey, deadline) {
  while (inProcessLockHolders.has(normKey)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw makeCodedError('lock_timeout', '等待本地配额状态锁超时');
    await Promise.race([inProcessLockHolders.get(normKey), sleepMs(Math.min(remaining, LOCK_POLL_MS))]);
  }
  let resolveHolder;
  const holder = new Promise((r) => { resolveHolder = r; });
  inProcessLockHolders.set(normKey, holder);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (inProcessLockHolders.get(normKey) === holder) inProcessLockHolders.delete(normKey);
    resolveHolder();
  };
}

/**
 * Kernel-enforced cross-process exclusive lock via SQLite `BEGIN EXCLUSIVE`
 * (`LockFileEx` on Windows, `fcntl` on POSIX) + in-process FIFO mutex.
 */
async function acquireFileLock(lockDbPath, { waitTimeoutMs = LOCK_WAIT_TIMEOUT_MS } = {}) {
  if (!lockDbPath) return { isOwned: () => true, release: () => {} };
  const normKey = process.platform === 'win32' ? path.resolve(lockDbPath).toLowerCase() : path.resolve(lockDbPath);
  const deadline = Date.now() + waitTimeoutMs;
  const releaseInProc = await acquireInProcessMutex(normKey, deadline);

  try {
    fsSync.mkdirSync(path.dirname(lockDbPath), { recursive: true });
    while (true) {
      let db = null;
      try {
        db = new DatabaseSync(lockDbPath);
        db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_lock'").get()) {
          db.exec('CREATE TABLE IF NOT EXISTS _lock (id INTEGER PRIMARY KEY);');
        }
        let active = true;
        return {
          isOwned: () => active,
          release: () => {
            if (!active) return;
            active = false;
            try { db.exec('COMMIT;'); } catch { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } }
            try { db.close(); } catch { /* ignore */ }
            releaseInProc();
          },
        };
      } catch (err) {
        if (db) {
          try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
          try { db.close(); } catch { /* ignore */ }
        }
        const msg = `${err?.message || ''} ${err?.errcode || ''} ${err?.code || ''}`.toLowerCase();
        if (!msg.includes('locked') && !msg.includes('busy')) throw err;
        if (Date.now() >= deadline) throw makeCodedError('lock_timeout', '等待本地配额状态锁超时');
        await sleepMs(LOCK_POLL_MS);
      }
    }
  } catch (err) {
    releaseInProc();
    throw err;
  }
}

export function createFamilyQuotaTracker({
  trackerFile,
  cacheDbPath,
  queryLocalWorkFn = queryQuotaLocalWorkBySpecs,
  writeJsonFn = atomicWriteJson,
  isWriter = () => true,
  onlyTrackWhenBudgetEnabled = false,
  lockWaitTimeoutMs = LOCK_WAIT_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const lockFile = trackerFile ? `${trackerFile}.lockdb` : '';
  let state = createEmptyState();
  let loaded = false;
  let lastDiskSig = '';
  let diskGuardError = null;
  let observedAnySnapshot = false;
  let mutationQueue = Promise.resolve();
  let backgroundPersistQueued = false;
  const inFlightResetCounts = new Map();
  const cachedWorkByKey = new Map();
  const upwardProbesByCalKey = new Map();

  const canWriteBackground = () => { try { return typeof isWriter === 'function' ? Boolean(isWriter()) : true; } catch { return true; } };
  const hasExistingTrackerFile = () => Boolean(trackerFile && fsSync.existsSync(trackerFile));
  const isResetInFlight = (accountKey) => (inFlightResetCounts.get(accountKey) || 0) > 0;

  function inspectDiskState() {
    if (!trackerFile) return { status: 'missing' };
    try {
      if (!fsSync.existsSync(trackerFile)) return { status: 'missing' };
      const st = fsSync.statSync(trackerFile);
      const sig = `${st.mtimeMs}:${st.size}`;
      const raw = JSON.parse(fsSync.readFileSync(trackerFile, 'utf8'));
      if (!isPlainObject(raw)) {
        return { status: 'corrupt', sig, error: { code: 'corrupt_state_file', message: '本地配额状态文件格式损坏，已保留原文件未覆盖' } };
      }
      const ver = toFiniteNumber(raw.version, null);
      if (ver === null || !Number.isInteger(ver) || ver < 1 || ver > STATE_VERSION) {
        return { status: 'unsupported_version', sig, error: { code: 'unsupported_state_version', message: `本地配额状态文件版本不受支持 (v${String(raw.version)})，已保留原文件未覆盖` } };
      }
      if (!validateDiskStateStructure(raw)) {
        return { status: 'corrupt', sig, error: { code: 'corrupt_state_file', message: '本地配额状态文件结构损坏，已保留原文件未覆盖' } };
      }
      return {
        status: 'ok',
        sig,
        data: {
          version: STATE_VERSION,
          activeAccountKey: raw.activeAccountKey ? normalizeAccountId(raw.activeAccountKey) : '',
          activeAccountSinceMs: toPositiveMs(raw.activeAccountSinceMs, 0),
          activeAccountLastSnapshotMs: toPositiveMs(raw.activeAccountLastSnapshotMs, toPositiveMs(raw.activeAccountSinceMs, 0)),
          activeAccountEpoch: Math.max(0, Math.round(Number(raw.activeAccountEpoch) || 0)),
          accounts: migrateAccountKeys(raw.accounts),
          updatedAtMs: toPositiveMs(raw.updatedAtMs, 0),
        },
      };
    } catch {
      return { status: 'corrupt', sig: '', error: { code: 'corrupt_state_file', message: '读取本地配额状态文件失败，已保留原文件未覆盖' } };
    }
  }

  function syncFromDiskIfChanged({ force = false } = {}) {
    if (!trackerFile) { loaded = true; diskGuardError = null; return { ok: true, state }; }
    try {
      if (!fsSync.existsSync(trackerFile)) { loaded = true; diskGuardError = null; return { ok: true, state }; }
      const st = fsSync.statSync(trackerFile);
      const sig = `${st.mtimeMs}:${st.size}`;
      if (!force && loaded && sig === lastDiskSig && !diskGuardError) return { ok: true, state };
      const inspected = inspectDiskState();
      if (inspected.status === 'ok') {
        state = loaded ? mergeStates(state, inspected.data) : inspected.data;
        lastDiskSig = inspected.sig;
        diskGuardError = null;
        loaded = true;
        return { ok: true, state };
      }
      if (inspected.status === 'missing') { diskGuardError = null; loaded = true; return { ok: true, state }; }
      diskGuardError = inspected.error;
      if (inspected.sig) lastDiskSig = inspected.sig;
      loaded = true;
      return { ok: false, error: inspected.error, state };
    } catch {
      loaded = true;
      diskGuardError = { code: 'corrupt_state_file', message: '检查本地配额状态文件失败，已保留原文件未覆盖' };
      return { ok: false, error: diskGuardError, state };
    }
  }

  const refreshDiskSig = () => {
    if (!trackerFile) return;
    try { const st = fsSync.statSync(trackerFile); lastDiskSig = `${st.mtimeMs}:${st.size}`; } catch { /* ignore */ }
  };

  async function commitWithFence(filePath, payload, lock) {
    if (!lock.isOwned()) throw makeCodedError('lock_lost', '本地配额状态锁已失效，取消覆盖写入');
    if (writeJsonFn === atomicWriteJson) await fencedAtomicWriteJson(filePath, payload, lock.isOwned);
    else await writeJsonFn(filePath, payload, { isLockOwned: lock.isOwned });
    if (!lock.isOwned()) throw makeCodedError('lock_lost', '写盘期间失去本地配额状态锁');
  }

  function runExclusiveMutation(mutateCandidate, { resetAccountKey = '' } = {}) {
    if (resetAccountKey) inFlightResetCounts.set(resetAccountKey, (inFlightResetCounts.get(resetAccountKey) || 0) + 1);
    const task = mutationQueue.catch(() => {}).then(async () => {
      const lock = await acquireFileLock(lockFile, { waitTimeoutMs: lockWaitTimeoutMs });
      try {
        const synced = syncFromDiskIfChanged({ force: true });
        if (!synced.ok && synced.error) throw makeCodedError(synced.error.code, synced.error.message);
        const candidate = JSON.parse(JSON.stringify(state));
        const result = mutateCandidate(candidate);
        pruneStateForPersistence(candidate);
        if (trackerFile) {
          await commitWithFence(trackerFile, candidate, lock);
          refreshDiskSig();
        }
        state = mergeStates(candidate, state);
        return result;
      } finally {
        lock.release();
      }
    }).finally(() => {
      if (resetAccountKey) {
        const nextCount = (inFlightResetCounts.get(resetAccountKey) || 1) - 1;
        if (nextCount <= 0) inFlightResetCounts.delete(resetAccountKey);
        else inFlightResetCounts.set(resetAccountKey, nextCount);
      }
    });
    mutationQueue = task.catch(() => {});
    return task;
  }

  function scheduleBackgroundPersist() {
    if (!trackerFile || !canWriteBackground() || diskGuardError) return Promise.resolve();
    if (backgroundPersistQueued) return mutationQueue;
    backgroundPersistQueued = true;
    const task = mutationQueue.catch(() => {}).then(async () => {
      backgroundPersistQueued = false;
      const lock = await acquireFileLock(lockFile, { waitTimeoutMs: lockWaitTimeoutMs });
      try {
        const synced = syncFromDiskIfChanged({ force: true });
        if (!synced.ok) return;
        const snapshot = JSON.parse(JSON.stringify(state));
        pruneStateForPersistence(snapshot);
        if (!lock.isOwned()) return;
        await commitWithFence(trackerFile, snapshot, lock);
        refreshDiskSig();
      } finally {
        lock.release();
      }
    });
    mutationQueue = task.catch(() => {});
    return mutationQueue;
  }

  function ensureAccountIn(targetState, accountKey) {
    const key = normalizeAccountId(accountKey);
    if (!key) return null;
    if (!isPlainObject(targetState.accounts[key])) {
      targetState.accounts[key] = { budget: null, budgetUpdatedAtMs: 0, resetAtMs: 0, resetEpoch: 0, groups: {}, calibration: {} };
    }
    const acct = targetState.accounts[key];
    if (!isPlainObject(acct.groups)) acct.groups = {};
    if (!isPlainObject(acct.calibration)) acct.calibration = {};
    if (!Number.isInteger(acct.resetEpoch)) acct.resetEpoch = 0;
    return acct;
  }

  function resolveAccountBudget(acct) {
    if (isPlainObject(acct?.budget)) {
      const fb = acct.budget.enabled === undefined ? { ...DEFAULT_FAMILY_BUDGET, enabled: true } : DEFAULT_FAMILY_BUDGET;
      return normalizeFamilyBudget(acct.budget, fb);
    }
    return { ...DEFAULT_FAMILY_BUDGET };
  }

  const peekCalibrationBucket = (acct, planTierKey, groupKey, windowKind) => {
    const cal = acct?.calibration?.[`${planTierKey}:${groupKey}:${windowKind}`];
    return isPlainObject(cal) ? cal : null;
  };

  function recordCalibrationSample(acct, planTierKey, groupKey, windowKind, deltaDropPct, localWorkUsd, atMs) {
    if (deltaDropPct < MIN_MEANINGFUL_DROP_PCT || localWorkUsd < MIN_WORK_FOR_CALIBRATION) return;
    const ratio = deltaDropPct / localWorkUsd;
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 10_000) return;
    const calKey = `${planTierKey}:${groupKey}:${windowKind}`;
    if (!isPlainObject(acct.calibration[calKey])) acct.calibration[calKey] = { rateSamples: [], pctPerUsd: null, updatedAtMs: 0 };
    const cal = acct.calibration[calKey];
    if (!Array.isArray(cal.rateSamples)) cal.rateSamples = [];
    cal.rateSamples.push(round4(ratio));
    if (cal.rateSamples.length > MAX_RATE_SAMPLES) cal.rateSamples = cal.rateSamples.slice(-MAX_RATE_SAMPLES);
    if (cal.rateSamples.length >= 4) {
      const med = computeMedian(cal.rateSamples);
      if (med > 0) {
        const filtered = cal.rateSamples.filter((v) => v >= med * 0.25 && v <= med * 4);
        if (filtered.length >= 2) cal.rateSamples = filtered;
      }
    }
    const nextMed = computeMedian(cal.rateSamples);
    cal.pctPerUsd = nextMed !== null ? round4(nextMed) : null;
    cal.updatedAtMs = Math.max(toPositiveMs(cal.updatedAtMs, 0) + 1, toPositiveMs(atMs, now()));
  }

  function normalizeConsumedStepRecords(win, fallbackTs) {
    const map = new Map();
    for (const rec of Array.isArray(win?.reconciledStepRecords) ? win.reconciledStepRecords : []) {
      if (rec && typeof rec.id === 'string' && rec.id) {
        const ts = toPositiveMs(rec.ts, fallbackTs);
        if (ts >= (map.get(rec.id) || 0)) map.set(rec.id, ts);
      }
    }
    for (const id of Array.isArray(win?.reconciledStepIds) ? win.reconciledStepIds : []) {
      if (typeof id === 'string' && id && !map.has(id)) map.set(id, fallbackTs);
    }
    return map;
  }

  function recordAndPruneConsumedSteps(win, newEntries, refFetchedAtMs) {
    const fallbackTs = toPositiveMs(refFetchedAtMs, toPositiveMs(win?.lastFetchedAtMs, 0));
    const map = normalizeConsumedStepRecords(win, fallbackTs);
    for (const entry of Array.isArray(newEntries) ? newEntries : []) {
      const id = typeof entry === 'string' ? entry : entry?.id;
      if (!id) continue;
      const ts = typeof entry === 'string' ? fallbackTs : toPositiveMs(entry.ts, fallbackTs);
      if (ts >= (map.get(id) || 0)) map.set(id, ts);
    }
    let earliestRelevant = fallbackTs;
    for (const d of Array.isArray(win?.unsettledDrops) ? win.unsettledDrops : []) {
      const p = toPositiveMs(d?.prevFetchAtMs, 0);
      if (p > 0 && p < earliestRelevant) earliestRelevant = p;
    }
    const cutoffMs = Math.max(0, earliestRelevant - LATE_STEP_LOOKBACK_MS - 1_000);
    const retained = [];
    for (const [id, ts] of map.entries()) if (ts >= cutoffMs) retained.push({ id, ts });
    let overflowTs = toPositiveMs(win?.reconciledOverflowTsMs, 0);
    if (retained.length > MAX_RECONCILED_STEP_RECORDS) {
      retained.sort((a, b) => a.ts - b.ts);
      const evictCount = retained.length - MAX_RECONCILED_STEP_RECORDS;
      for (let i = 0; i < evictCount; i += 1) if (retained[i].ts > overflowTs) overflowTs = retained[i].ts;
      retained.splice(0, evictCount);
    }
    win.reconciledStepRecords = retained;
    win.reconciledStepIds = retained.map((r) => r.id);
    win.reconciledOverflowTsMs = overflowTs;
  }

  function collectPendingStepEntries(workEntry, pendingSinceMs, fallbackTs) {
    const out = [];
    const seen = new Set();
    const push = (id, ts) => { if (id && !seen.has(id)) { seen.add(id); out.push({ id, ts: toPositiveMs(ts, fallbackTs) }); } };
    for (const st of Array.isArray(workEntry?.pendingSteps) ? workEntry.pendingSteps : []) push(st?.id, st?.ts);
    for (const st of Array.isArray(workEntry?.reconcileSteps) ? workEntry.reconcileSteps : []) if (st?.ts > pendingSinceMs) push(st.id, st.ts);
    for (const sid of Array.isArray(workEntry?.pendingStepIds) ? workEntry.pendingStepIds : []) push(sid, fallbackTs);
    return out;
  }

  function settleUnsettledDrop(win, d) {
    if (!win || !d) return;
    const remDrop = Math.max(0, toFiniteNumber(d.remainingDrop, 0));
    if (remDrop < 0.001) return;
    const originalDrop = Math.max(remDrop, toFiniteNumber(d.originalDrop, remDrop));
    const hasMatchedLocal = Boolean(d.hasMatchedLocal);
    const matchedExpectedPct = Math.max(0, toFiniteNumber(d.matchedExpectedPct, 0));
    const softCeiling = matchedExpectedPct * CONCURRENT_MULTIPLIER + CONCURRENT_BASE_TOLERANCE_PCT;
    if (!hasMatchedLocal || (matchedExpectedPct > 0 && originalDrop > softCeiling)) {
      const settleAmt = Math.min(remDrop, toFiniteNumber(win.unattributedUsedPct, 0));
      if (settleAmt > 0) {
        win.unattributedUsedPct = round4(Math.max(0, toFiniteNumber(win.unattributedUsedPct, 0) - settleAmt));
        win.otherUsedPct = round4(clampPct(toFiniteNumber(win.otherUsedPct, 0) + settleAmt));
      }
    }
  }

  function capUnsettledDropsWithEviction(win, list) {
    const arr = Array.isArray(list) ? list : [];
    if (arr.length <= MAX_UNSETTLED_DROPS) return arr;
    const evictCount = arr.length - MAX_UNSETTLED_DROPS;
    for (let i = 0; i < evictCount; i += 1) {
      settleUnsettledDrop(win, arr[i]);
    }
    return arr.slice(evictCount);
  }

  function reconcileUnsettledDrops(win, acct, planTierKey, groupKey, calKind, workEntry, nowCheckMs, expectedPoolSig = '') {
    if (!win || !Array.isArray(win.unsettledDrops) || !win.unsettledDrops.length) return false;
    const dbOk = workEntry?.dbOk !== false;
    const steps = Array.isArray(workEntry?.reconcileSteps) ? workEntry.reconcileSteps : [];
    const refSnapTs = toPositiveMs(win.lastFetchedAtMs, nowCheckMs);
    const consumedMap = normalizeConsumedStepRecords(win, refSnapTs);
    const overflowTs = toPositiveMs(win.reconciledOverflowTsMs, 0);
    const cal = peekCalibrationBucket(acct, planTierKey, groupKey, calKind);
    const hasCal = Boolean(cal && cal.pctPerUsd !== null && (cal.rateSamples?.length || 0) >= 2);
    const curPoolSig = String(expectedPoolSig || win.poolSignature || '');
    let changed = false;
    const stillPending = [];
    const newlyConsumed = [];

    for (const d of win.unsettledDrops) {
      if (!d || Number(d.remainingDrop || 0) < 0.001) continue;
      let remDrop = Number(d.remainingDrop);
      if (d.poolSignature && curPoolSig && d.poolSignature !== curPoolSig) { changed = true; continue; }

      const originalDrop = Math.max(remDrop, toFiniteNumber(d.originalDrop, remDrop));
      let hasMatchedLocal = Boolean(d.hasMatchedLocal);
      let matchedExpectedPct = Math.max(0, toFiniteNumber(d.matchedExpectedPct, 0));

      if (nowCheckMs >= toPositiveMs(d.expiresAtMs, 0)) {
        settleUnsettledDrop(win, { remainingDrop: remDrop, originalDrop, hasMatchedLocal, matchedExpectedPct });
        changed = true;
        continue;
      }

      if (dbOk && steps.length > 0) {
        const minTs = Math.max(toPositiveMs(win.trackedSinceMs, 0), toPositiveMs(d.prevFetchAtMs, 0) - LATE_STEP_LOOKBACK_MS);
        const maxTs = toPositiveMs(d.dropAtMs, nowCheckMs);
        let matchedWork = 0;
        const matchedEntries = [];
        for (const st of steps) {
          if (!st?.id || consumedMap.has(st.id) || (overflowTs > 0 && st.ts <= overflowTs)) continue;
          if (st.ts >= minTs && st.ts <= maxTs) {
            matchedWork += resolveWorkUnitFromFields(st.costUsd, st.weightedTokens);
            matchedEntries.push({ id: st.id, ts: toPositiveMs(st.ts, maxTs) });
          }
        }
        if (matchedWork > 0) {
          hasMatchedLocal = true;
          for (const entry of matchedEntries) { consumedMap.set(entry.id, entry.ts); newlyConsumed.push(entry); }
          let claimed = remDrop;
          if (hasCal) {
            const expected = matchedWork * cal.pctPerUsd;
            matchedExpectedPct = round4(matchedExpectedPct + expected);
            claimed = Math.min(remDrop, expected);
          }
          const move = Math.min(claimed, toFiniteNumber(win.unattributedUsedPct, 0));
          if (move > 0) {
            win.unattributedUsedPct = round4(Math.max(0, toFiniteNumber(win.unattributedUsedPct, 0) - move));
            win.myUsedPct = round4(clampPct(toFiniteNumber(win.myUsedPct, 0) + move));
            remDrop = round4(Math.max(0, remDrop - move));
            win.hasEstimatedSegments = true;
            win.lastAttributionMode = 'late_reconciled';
            changed = true;
          }
        }
      }

      if (remDrop >= 0.001) {
        stillPending.push({ ...d, remainingDrop: remDrop, originalDrop: round4(originalDrop), matchedExpectedPct: round4(matchedExpectedPct), hasMatchedLocal });
      }
    }

    win.unsettledDrops = capUnsettledDropsWithEviction(win, stillPending);
    recordAndPruneConsumedSteps(win, newlyConsumed, refSnapTs);
    if (changed) win.windowRev = Math.max(1, Math.round(Number(win.windowRev) || 1)) + 1;
    return changed;
  }

  function recordUpwardCalibrationProbe(acct, accountKey, planTierKey, groupKey, calKind, cal, deltaDrop, effectiveWork, fetchedAtMs) {
    if (effectiveWork < MIN_WORK_FOR_CALIBRATION || !cal || !(cal.pctPerUsd > 0)) return;
    const ratio = deltaDrop / effectiveWork;
    if (!Number.isFinite(ratio) || ratio <= cal.pctPerUsd || ratio > 10_000) return;
    const probeKey = `${accountKey}:${planTierKey}:${groupKey}:${calKind}`;
    const prev = Array.isArray(upwardProbesByCalKey.get(probeKey)) ? upwardProbesByCalKey.get(probeKey) : [];
    const next = prev.filter((p) => p.atMs <= fetchedAtMs && fetchedAtMs - p.atMs <= UPWARD_RECAL_MAX_WINDOW_MS);
    next.push({ work: effectiveWork, ratio, atMs: fetchedAtMs });
    if (next.length >= UPWARD_RECAL_MIN_PROBES) {
      const recent = next.slice(-UPWARD_RECAL_MIN_PROBES);
      const works = recent.map((p) => p.work);
      const ratios = recent.map((p) => p.ratio);
      const minW = Math.min(...works);
      const maxW = Math.max(...works);
      const minR = Math.min(...ratios);
      const maxR = Math.max(...ratios);
      const medR = computeMedian(ratios);
      if (
        minW > 0 &&
        maxW / minW >= UPWARD_RECAL_MIN_WORK_SPREAD &&
        medR !== null &&
        medR > cal.pctPerUsd &&
        (maxR - minR) / medR <= UPWARD_RECAL_MAX_REL_SPREAD
      ) {
        if (Array.isArray(cal.rateSamples) && cal.rateSamples.length > 2) {
          cal.rateSamples = cal.rateSamples.slice(-2);
        }
        for (const p of recent) {
          recordCalibrationSample(acct, planTierKey, groupKey, calKind, p.ratio * p.work, p.work, p.atMs);
        }
        upwardProbesByCalKey.delete(probeKey);
        return;
      }
    }
    upwardProbesByCalKey.set(probeKey, next.slice(-6));
  }

  function attributeDrop({
    acct, accountKey = '', planTierKey, groupKey, calKind, deltaDrop, effectiveWork, dbOk,
    latestPendingStepAtMs, prevFetchedAtMs, fetchedAtMs, accountSwitched,
    idlePollsSinceStep, allowDeferUnsettled = true,
  }) {
    const res = (myDelta, otherDelta, unattrDelta, consumedWork, estimated, mode, unsettledDrop = null) =>
      ({ myDelta, otherDelta, unattrDelta, consumedWork, unsettledDrop, estimated, mode });
    if (deltaDrop < MIN_MEANINGFUL_DROP_PCT) return res(0, 0, 0, 0, false, 'no_drop');
    if (accountSwitched) return res(0, deltaDrop, 0, 0, false, 'other_account_switch');
    if (!dbOk) return res(0, 0, deltaDrop, 0, true, 'db_unavailable');
    if (effectiveWork <= 0) {
      return allowDeferUnsettled
        ? res(0, 0, deltaDrop, 0, false, 'pending_reconcile', {
            dropAtMs: fetchedAtMs, prevFetchAtMs: prevFetchedAtMs,
            remainingDrop: round4(deltaDrop), expiresAtMs: fetchedAtMs + LATE_STEP_GRACE_MS,
          })
        : res(0, deltaDrop, 0, 0, false, 'other_only');
    }

    const cal = peekCalibrationBucket(acct, planTierKey, groupKey, calKind);
    const hasCal = Boolean(cal && cal.pctPerUsd !== null && (cal.rateSamples?.length || 0) >= 2);
    const probeKey = `${accountKey}:${planTierKey}:${groupKey}:${calKind}`;
    const isStaleIdleWork =
      prevFetchedAtMs > 0 && latestPendingStepAtMs > 0 && latestPendingStepAtMs < prevFetchedAtMs &&
      idlePollsSinceStep >= 2 && fetchedAtMs - latestPendingStepAtMs > STALE_PENDING_IDLE_MS;

    if (hasCal) {
      const expected = effectiveWork * cal.pctPerUsd;
      const softCeiling = expected * CONCURRENT_MULTIPLIER + CONCURRENT_BASE_TOLERANCE_PCT;
      if (!isStaleIdleWork && deltaDrop <= expected + 0.0001) {
        upwardProbesByCalKey.delete(probeKey);
        const matchedWork = cal.pctPerUsd > 0 ? Math.min(effectiveWork, deltaDrop / cal.pctPerUsd) : effectiveWork;
        const isPartialSplit = expected >= deltaDrop * 1.4 && effectiveWork - matchedWork >= MIN_WORK_FOR_CALIBRATION;
        if (!isPartialSplit && deltaDrop >= expected * DOWNWARD_CALIBRATION_FLOOR_RATIO) {
          recordCalibrationSample(acct, planTierKey, groupKey, calKind, deltaDrop, effectiveWork, fetchedAtMs);
        }
        return res(deltaDrop, 0, 0, isPartialSplit ? matchedWork : effectiveWork, isPartialSplit, isPartialSplit ? 'solo_split_hop' : 'solo');
      }
      const estMy = Math.min(deltaDrop, expected);
      const excess = Math.max(0, deltaDrop - estMy);
      if (!isStaleIdleWork && deltaDrop <= softCeiling) {
        recordUpwardCalibrationProbe(acct, accountKey, planTierKey, groupKey, calKind, cal, deltaDrop, effectiveWork, fetchedAtMs);
        return res(estMy, 0, excess, effectiveWork, true, 'ambiguous_excess');
      }
      upwardProbesByCalKey.delete(probeKey);
      return res(estMy, excess, 0, effectiveWork, true, 'concurrent_est');
    }

    if (isStaleIdleWork) return res(0, 0, deltaDrop, effectiveWork, true, 'uncalibrated_stale_work');
    recordCalibrationSample(acct, planTierKey, groupKey, calKind, deltaDrop, effectiveWork, fetchedAtMs);
    return res(deltaDrop, 0, 0, effectiveWork, true, 'solo_cold');
  }

  function formatWindowView(acct, planTierKey, groupKey, windowKind, bucket, win, workEntry, capPct) {
    const remPct = getRemainingPctFloat(bucket);
    if (remPct === null) return null;
    const b = normalizeWindowBreakdown(remPct, {
      myUsedPct: win ? win.myUsedPct : 0,
      preExistingUsedPct: win ? win.preExistingUsedPct : clampPct(100 - remPct),
      unattributedUsedPct: win ? win.unattributedUsedPct : 0,
      otherUsedPct: win ? win.otherUsedPct : 0,
    });
    const cal = peekCalibrationBucket(acct, planTierKey, groupKey, windowKind);
    const budgetEval = evaluateBudgetStatus(b.myUsedPct, capPct);
    return {
      ...b,
      capPct: budgetEval.capPct,
      budgetRatioPct: budgetEval.ratioPct,
      budgetStatus: budgetEval.status,
      estimated: Boolean(win?.hasEstimatedSegments),
      calibrationSamples: Array.isArray(cal?.rateSamples) ? cal.rateSamples.length : 0,
      pctPerUsd: cal?.pctPerUsd ?? null,
      localCalls: Number(workEntry?.calls || 0),
      localCostUsd: round4(Number(workEntry?.costUsd || 0)),
      trackedSinceMs: Number(win?.trackedSinceMs || 0),
      lastAttributionMode: win?.lastAttributionMode || 'baseline',
    };
  }

  function observeAndEnrich(quotaSummary, detailedPools = [], tsOverride = null, { observeOnly = false, readOnlyView = false, prefetchedWork = null } = {}) {
    syncFromDiskIfChanged();
    const nowMs = toPositiveMs(tsOverride, 0) || now();
    const pools = Array.isArray(detailedPools) ? detailedPools : [];

    if (!quotaSummary || !quotaSummary.ok || quotaSummary.disabled) {
      const fbKey = resolveAccountKeyFromSummary(quotaSummary);
      return {
        detailedPools: pools,
        familyQuota: { accountKey: fbKey, identityReady: Boolean(fbKey), budget: resolveAccountBudget(fbKey ? state.accounts[fbKey] : null), overallBudgetStatus: 'ok', maxBudgetRatioPct: 0 },
      };
    }

    const accountKey = resolveAccountKeyFromSummary(quotaSummary);
    const fetchedAtMs = toPositiveMs(quotaSummary.fetchedAtMs, nowMs);
    if (!accountKey) {
      if (!quotaSummary.stale && !readOnlyView) {
        observedAnySnapshot = true;
        const prevSnapTs = toPositiveMs(state.activeAccountLastSnapshotMs, 0);
        if (fetchedAtMs >= prevSnapTs) {
          const shouldPersist = !onlyTrackWhenBudgetEnabled || hasExistingTrackerFile();
          if (state.activeAccountKey) {
            state.activeAccountKey = '';
            state.activeAccountSinceMs = 0;
            state.activeAccountLastSnapshotMs = Math.max(fetchedAtMs, prevSnapTs + 1);
            state.activeAccountEpoch = Math.max(0, Math.round(Number(state.activeAccountEpoch) || 0)) + 1;
            state.updatedAtMs = nowMs;
            if (shouldPersist) void scheduleBackgroundPersist();
          } else if (fetchedAtMs > prevSnapTs) {
            state.activeAccountLastSnapshotMs = fetchedAtMs;
            state.updatedAtMs = nowMs;
            if (shouldPersist) void scheduleBackgroundPersist();
          }
        }
      }
      return observeOnly ? null : {
        detailedPools: pools,
        familyQuota: { accountKey: '', identityReady: false, budget: { ...DEFAULT_FAMILY_BUDGET }, overallBudgetStatus: 'ok', maxBudgetRatioPct: 0 },
      };
    }

    if (!quotaSummary.stale && !readOnlyView) observedAnySnapshot = true;
    const planTierKey = normalizePlanTierKey(quotaSummary);
    const effectiveReadOnly = Boolean(readOnlyView) || isResetInFlight(accountKey);
    const existingAcct = state.accounts[accountKey] || null;
    const preBudget = resolveAccountBudget(existingAcct);
    const skipTrackingBecauseDisabled = Boolean(onlyTrackWhenBudgetEnabled) && !preBudget.enabled;
    const acct = effectiveReadOnly || skipTrackingBecauseDisabled
      ? existingAcct || { budget: null, resetAtMs: 0, resetEpoch: 0, groups: {}, calibration: {} }
      : ensureAccountIn(state, accountKey);
    const budget = resolveAccountBudget(acct);
    const isStale = Boolean(quotaSummary.stale) || effectiveReadOnly;
    const acctResetAtMs = toPositiveMs(acct.resetAtMs, 0);
    const acctResetEpoch = Math.max(0, Math.round(Number(acct.resetEpoch) || 0));

    const prevActiveSnapMs = toPositiveMs(state.activeAccountLastSnapshotMs, 0);
    const isChronological = fetchedAtMs >= prevActiveSnapMs;
    const accountSwitched = !isStale && isChronological && Boolean(state.activeAccountKey) && state.activeAccountKey !== accountKey;

    let dirty = false;
    if (!isStale && isChronological) {
      if (!state.activeAccountKey || accountSwitched) {
        state.activeAccountKey = accountKey;
        state.activeAccountSinceMs = fetchedAtMs;
        state.activeAccountEpoch = Math.max(0, Math.round(Number(state.activeAccountEpoch) || 0)) + 1;
        dirty = true;
      }
      if (fetchedAtMs > prevActiveSnapMs) { state.activeAccountLastSnapshotMs = fetchedAtMs; dirty = true; }
    }

    if (skipTrackingBecauseDisabled) {
      if (dirty && !effectiveReadOnly && hasExistingTrackerFile()) {
        state.updatedAtMs = nowMs;
        void scheduleBackgroundPersist();
      }
      return observeOnly ? null : {
        detailedPools: pools,
        familyQuota: { accountKey, identityReady: true, budget, overallBudgetStatus: 'ok', maxBudgetRatioPct: 0 },
      };
    }

    const activeAccountSinceMs = toPositiveMs(state.activeAccountSinceMs, 0);
    const groupToPools = buildGroupToLocalPoolsMap(pools);
    const upstreamBuckets = new Map();
    for (const p of pools) {
      const gKey = resolveEffectiveGroupKeyForPool(p);
      for (const windowKind of ['fiveHour', 'weekly']) {
        const bucket = p?.[windowKind] || null;
        const specKey = `${gKey}:${windowKind}`;
        if (getRemainingPctFloat(bucket) !== null && !upstreamBuckets.has(specKey)) {
          upstreamBuckets.set(specKey, { groupKey: gKey, windowKind, bucket });
        }
      }
    }

    const windowPlans = [];
    let needsSqliteScan = false;
    for (const [specKey, { groupKey, windowKind, bucket }] of upstreamBuckets.entries()) {
      const remPct = getRemainingPctFloat(bucket);
      if (remPct === null) continue;
      if (!effectiveReadOnly && !isPlainObject(acct.groups[groupKey])) acct.groups[groupKey] = {};
      const prevWin = acct.groups[groupKey]?.[windowKind] || null;
      const includePools = [...(groupToPools.get(groupKey) || [])].sort();
      const poolSignature = includePools.join(',');
      const currResetMs = toPositiveMs(bucket?.resetTimeMs, 0);
      const isFull = Boolean(bucket?.isFull);
      const calKind = windowKind === 'fiveHour' ? '5h' : 'weekly';
      const winDur = windowKind === 'fiveHour' ? FIVE_HOUR_MS : WEEKLY_MS;

      let action = 'noop';
      let resetAmbiguous = false;
      let sinceMs = Math.max(prevWin?.trackedSinceMs || fetchedAtMs, acctResetAtMs);
      let pendingSinceMs = Math.max(prevWin ? toPositiveMs(prevWin.lastDropAtMs, prevWin.trackedSinceMs) : fetchedAtMs, acctResetAtMs);
      let reconcileSinceMs = 0;

      const snapshotBeforeReset = acctResetAtMs > 0 && fetchedAtMs <= acctResetAtMs;
      const hasUnsettled = Boolean(prevWin?.unsettledDrops?.length);
      const poolChanged = Boolean(prevWin?.poolSignature && prevWin.poolSignature !== poolSignature);
      const calcReconcileSince = (baseSince) => {
        const earliest = Math.min(...prevWin.unsettledDrops.map((d) => toPositiveMs(d?.prevFetchAtMs, fetchedAtMs)));
        return Math.max(baseSince, earliest - LATE_STEP_LOOKBACK_MS);
      };

      if (!isStale && !snapshotBeforeReset) {
        if (!prevWin) {
          action = 'baseline';
          sinceMs = pendingSinceMs = Math.max(fetchedAtMs, acctResetAtMs);
        } else if (fetchedAtMs > toPositiveMs(prevWin.lastFetchedAtMs, 0)) {
          const resetCheck = classifyWindowReset(prevWin, remPct, currResetMs, isFull, calKind, fetchedAtMs);
          if (resetCheck.reset) {
            action = 'reset';
            resetAmbiguous = resetCheck.ambiguous;
            const prevReset = toPositiveMs(prevWin.resetTimeMs, 0);
            const candidateSince = Math.max(
              currResetMs > winDur ? currResetMs - winDur : 0,
              prevReset > 0 && prevReset <= fetchedAtMs ? prevReset : 0,
              toPositiveMs(prevWin.lastFetchedAtMs, 0),
              activeAccountSinceMs,
              acctResetAtMs,
            );
            sinceMs = remPct >= 99.9 || resetAmbiguous ? Math.max(fetchedAtMs, acctResetAtMs) : Math.min(fetchedAtMs, candidateSince || fetchedAtMs);
            pendingSinceMs = Math.max(sinceMs, acctResetAtMs);
          } else {
            action = 'update';
            sinceMs = Math.max(prevWin.trackedSinceMs, acctResetAtMs);
            pendingSinceMs = poolChanged
              ? Math.max(fetchedAtMs, acctResetAtMs)
              : Math.max(toPositiveMs(prevWin.lastDropAtMs, prevWin.trackedSinceMs), activeAccountSinceMs, acctResetAtMs);
            if (hasUnsettled) reconcileSinceMs = calcReconcileSince(sinceMs);
          }
        } else if (hasUnsettled) {
          action = 'reconcile';
          reconcileSinceMs = calcReconcileSince(sinceMs);
        }
      }

      const workCacheKey = `${accountKey}|${specKey}|${fetchedAtMs}|${poolSignature}`;
      const actionNeedsScan = action !== 'noop' && !(observeOnly && action === 'baseline');
      if (actionNeedsScan || (!observeOnly && !effectiveReadOnly && !cachedWorkByKey.has(workCacheKey))) needsSqliteScan = true;
      windowPlans.push({ specKey, workCacheKey, groupKey, windowKind, calKind, bucket, remPct, currResetMs, prevWin, action, resetAmbiguous, poolChanged, poolSignature, sinceMs, pendingSinceMs, reconcileSinceMs, includePools });
    }

    if (observeOnly && windowPlans.every((wp) => wp.action === 'noop')) {
      if (dirty) { state.updatedAtMs = nowMs; void scheduleBackgroundPersist(); }
      return null;
    }

    let workBySpec = {};
    let queryFailed = false;
    if (cacheDbPath && needsSqliteScan && windowPlans.length > 0) {
      const specsToQuery = windowPlans.filter((wp) => {
        const needs = wp.action !== 'noop' && !(observeOnly && wp.action === 'baseline');
        return needs || (!observeOnly && !cachedWorkByKey.has(wp.workCacheKey));
      });
      if (specsToQuery.length > 0) {
        try {
          const specPayload = specsToQuery.map((wp) => ({ key: wp.specKey, sinceMs: wp.sinceMs, pendingSinceMs: wp.pendingSinceMs, reconcileSinceMs: wp.reconcileSinceMs, includePools: wp.includePools }));
          workBySpec = prefetchedWork
            ? queryLocalWorkFn(cacheDbPath, specPayload, fetchedAtMs, { prefetched: prefetchedWork })
            : queryLocalWorkFn(cacheDbPath, specPayload, fetchedAtMs);
          for (const wp of specsToQuery) {
            if (workBySpec[wp.specKey]) {
              cachedWorkByKey.set(wp.workCacheKey, workBySpec[wp.specKey]);
              if (cachedWorkByKey.size > 64) cachedWorkByKey.delete(cachedWorkByKey.keys().next().value);
            }
          }
        } catch {
          queryFailed = true;
          workBySpec = {};
        }
      }
    }

    const viewBySpec = new Map();
    const expiryClockMs = Math.max(nowMs, fetchedAtMs);
    for (const wp of windowPlans) {
      const gState = acct.groups[wp.groupKey] || {};
      const workEntry = workBySpec[wp.specKey] || cachedWorkByKey.get(wp.workCacheKey) || { dbOk: !queryFailed, costUsd: 0, weightedTokens: 0, tokens: 0, calls: 0, pendingCostUsd: 0, pendingWeightedTokens: 0, latestPendingStepAtMs: 0, reconcileSteps: [], byPool: {} };
      const dbOk = !queryFailed && workEntry.dbOk !== false;
      const pendingWork = resolvePendingWorkUnit(workEntry);
      const latestPendingStepAtMs = toPositiveMs(workEntry.latestPendingStepAtMs, 0);

      if (wp.action === 'baseline') {
        gState[wp.windowKind] = createWindowRecord({
          trackedSinceMs: wp.sinceMs, lastFetchedAtMs: fetchedAtMs, lastDropAtMs: wp.sinceMs,
          lastRemainingPct: wp.remPct, resetTimeMs: wp.currResetMs, resetEpoch: acctResetEpoch,
          poolSignature: wp.poolSignature, preExistingUsedPct: clampPct(100 - wp.remPct), lastAttributionMode: 'baseline',
        });
        dirty = true;
      } else if (wp.action === 'reset') {
        const initialDrop = clampPct(100 - wp.remPct);
        if (wp.resetAmbiguous) {
          gState[wp.windowKind] = createWindowRecord({
            trackedSinceMs: wp.sinceMs, lastFetchedAtMs: fetchedAtMs, lastDropAtMs: wp.sinceMs,
            lastRemainingPct: wp.remPct, resetTimeMs: wp.currResetMs, resetEpoch: acctResetEpoch,
            poolSignature: wp.poolSignature, preExistingUsedPct: initialDrop, lastAttributionMode: 'reset_ambiguous_baseline',
          });
        } else {
          const attr = attributeDrop({
            acct, accountKey, planTierKey, groupKey: wp.groupKey, calKind: wp.calKind, deltaDrop: initialDrop,
            effectiveWork: pendingWork, dbOk, latestPendingStepAtMs, prevFetchedAtMs: wp.sinceMs,
            fetchedAtMs, accountSwitched, idlePollsSinceStep: 0, allowDeferUnsettled: false,
          });
          const leftover = Math.max(0, pendingWork - (attr.consumedWork || 0));
          const newWin = createWindowRecord({
            trackedSinceMs: wp.sinceMs, lastFetchedAtMs: fetchedAtMs,
            lastDropAtMs: initialDrop >= MIN_MEANINGFUL_DROP_PCT ? Math.max(fetchedAtMs, latestPendingStepAtMs) : wp.sinceMs,
            lastRemainingPct: wp.remPct, resetTimeMs: wp.currResetMs, resetEpoch: acctResetEpoch,
            poolSignature: wp.poolSignature, myUsedPct: attr.myDelta, otherUsedPct: attr.otherDelta, unattributedUsedPct: attr.unattrDelta,
            carryLocalWork: leftover >= MIN_WORK_FOR_CALIBRATION ? leftover : 0,
            carryLocalWorkExpiresAtMs: leftover >= MIN_WORK_FOR_CALIBRATION ? fetchedAtMs + CARRY_WORK_TTL_MS : 0,
            hasEstimatedSegments: attr.estimated, lastAttributionMode: initialDrop >= MIN_MEANINGFUL_DROP_PCT ? attr.mode : 'reset',
          });
          if (attr.consumedWork > 0) recordAndPruneConsumedSteps(newWin, collectPendingStepEntries(workEntry, wp.pendingSinceMs, fetchedAtMs), fetchedAtMs);
          gState[wp.windowKind] = newWin;
        }
        dirty = true;
      } else if (wp.action === 'reconcile' && wp.prevWin) {
        if (reconcileUnsettledDrops(wp.prevWin, acct, planTierKey, wp.groupKey, wp.calKind, workEntry, expiryClockMs, wp.poolSignature)) dirty = true;
      } else if (wp.action === 'update' && wp.prevWin) {
        const win = wp.prevWin;
        const prevAccountedRem = toFiniteNumber(win.lastAccountedRemainingPct, toFiniteNumber(win.lastRemainingPct, wp.remPct));
        const prevFetchTs = toPositiveMs(win.lastFetchedAtMs, 0);
        if (wp.poolChanged) {
          win.poolSignature = wp.poolSignature;
          win.lastDropAtMs = Math.max(toPositiveMs(win.lastDropAtMs, 0), fetchedAtMs);
          win.carryLocalWork = 0;
          win.carryLocalWorkExpiresAtMs = 0;
          win.unsettledDrops = [];
        }
        reconcileUnsettledDrops(win, acct, planTierKey, wp.groupKey, wp.calKind, workEntry, expiryClockMs, wp.poolSignature);

        let carryWork = toFiniteNumber(win.carryLocalWork, 0);
        if (carryWork > 0 && fetchedAtMs > toPositiveMs(win.carryLocalWorkExpiresAtMs, 0)) {
          carryWork = win.carryLocalWork = win.carryLocalWorkExpiresAtMs = 0;
        }

        if (wp.remPct > prevAccountedRem + 0.0001) {
          win.reboundCreditPct = round4(toFiniteNumber(win.reboundCreditPct, 0) + (wp.remPct - prevAccountedRem));
          win.lastAccountedRemainingPct = round4(wp.remPct);
        } else if (wp.remPct <= prevAccountedRem) {
          const rawDrop = Math.max(0, prevAccountedRem - wp.remPct);
          if (rawDrop >= MIN_MEANINGFUL_DROP_PCT) {
            const reboundCredit = Math.max(0, toFiniteNumber(win.reboundCreditPct, 0));
            const offsetAmt = Math.min(rawDrop, reboundCredit);
            if (offsetAmt > 0) win.reboundCreditPct = round4(Math.max(0, reboundCredit - offsetAmt));
            const netDrop = round4(Math.max(0, rawDrop - offsetAmt));
            if (netDrop >= MIN_MEANINGFUL_DROP_PCT) {
              const effectiveWork = pendingWork + carryWork;
              const attr = attributeDrop({
                acct, accountKey, planTierKey, groupKey: wp.groupKey, calKind: wp.calKind, deltaDrop: netDrop,
                effectiveWork, dbOk, latestPendingStepAtMs, prevFetchedAtMs: prevFetchTs, fetchedAtMs,
                accountSwitched, idlePollsSinceStep: Number(win.idlePollsSinceStep || 0), allowDeferUnsettled: true,
              });
              win.myUsedPct = round4(clampPct(toFiniteNumber(win.myUsedPct, 0) + attr.myDelta));
              win.otherUsedPct = round4(clampPct(toFiniteNumber(win.otherUsedPct, 0) + attr.otherDelta));
              win.unattributedUsedPct = round4(clampPct(toFiniteNumber(win.unattributedUsedPct, 0) + attr.unattrDelta));
              if (attr.consumedWork > 0) recordAndPruneConsumedSteps(win, collectPendingStepEntries(workEntry, wp.pendingSinceMs, fetchedAtMs), fetchedAtMs);
              if (attr.unsettledDrop) {
                win.unsettledDrops = capUnsettledDropsWithEviction(win, [
                  ...(Array.isArray(win.unsettledDrops) ? win.unsettledDrops : []),
                  { ...attr.unsettledDrop, poolSignature: win.poolSignature },
                ]);
              }
              if (attr.estimated) win.hasEstimatedSegments = true;
              win.idlePollsSinceStep = 0;
              win.lastAttributionMode = attr.mode;
              win.lastDropAtMs = Math.max(fetchedAtMs, latestPendingStepAtMs);
              const leftover = Math.max(0, effectiveWork - (attr.consumedWork || 0));
              win.carryLocalWork = leftover >= MIN_WORK_FOR_CALIBRATION ? round4(leftover) : 0;
              win.carryLocalWorkExpiresAtMs = leftover >= MIN_WORK_FOR_CALIBRATION ? fetchedAtMs + CARRY_WORK_TTL_MS : 0;
              win.lastAccountedRemainingPct = round4(wp.remPct);
            } else if (offsetAmt > 0) {
              win.lastAccountedRemainingPct = round4(Math.max(wp.remPct, prevAccountedRem - offsetAmt));
            }
          } else if (accountSwitched) {
            win.lastDropAtMs = Math.max(toPositiveMs(win.lastDropAtMs, 0), fetchedAtMs);
            win.idlePollsSinceStep = 0;
          } else {
            win.idlePollsSinceStep = pendingWork > 0 ? (latestPendingStepAtMs > prevFetchTs ? 0 : Number(win.idlePollsSinceStep || 0) + 1) : 0;
          }
        }

        win.lastRemainingPct = round4(wp.remPct);
        win.lastFetchedAtMs = fetchedAtMs;
        win.windowRev = Math.max(1, Math.round(Number(win.windowRev) || 1)) + 1;
        if (wp.currResetMs > 0) win.resetTimeMs = wp.currResetMs;
        dirty = true;
      }

      viewBySpec.set(wp.specKey, {
        view: formatWindowView(acct, planTierKey, wp.groupKey, wp.calKind, wp.bucket, gState[wp.windowKind], workEntry, wp.windowKind === 'fiveHour' ? budget.fiveHourCapPct : budget.weeklyCapPct),
        workEntry,
      });
    }

    if (dirty && !effectiveReadOnly) { state.updatedAtMs = nowMs; void scheduleBackgroundPersist(); }

    let maxBudgetRatioPct = 0;
    let overallBudgetStatus = 'ok';
    const rank = { ok: 0, warn: 1, over: 2 };
    const subSharePct = (we, key) => {
      const uTot = Number(we?.costUsd || 0);
      if (uTot > 0) return round1((Number(we?.byPool?.[key]?.costUsd || 0) / uTot) * 100);
      const tTot = Number(we?.tokens || 0);
      return tTot > 0 ? round1((Number(we?.byPool?.[key]?.tokens || 0) / tTot) * 100) : 0;
    };

    const enrichedPools = pools.map((pool) => {
      const effGroup = resolveEffectiveGroupKeyForPool(pool);
      const e5 = getRemainingPctFloat(pool.fiveHour) !== null ? viewBySpec.get(`${effGroup}:fiveHour`) || null : null;
      const eW = getRemainingPctFloat(pool.weekly) !== null ? viewBySpec.get(`${effGroup}:weekly`) || null : null;
      for (const w of [e5?.view, eW?.view]) {
        if (!w) continue;
        if (w.budgetRatioPct > maxBudgetRatioPct) maxBudgetRatioPct = w.budgetRatioPct;
        if (rank[w.budgetStatus] > rank[overallBudgetStatus]) overallBudgetStatus = w.budgetStatus;
      }
      return {
        ...pool,
        personalShare: {
          effectiveGroupKey: effGroup,
          sharedWithParent: Boolean(pool.isSharedPool),
          subShare5hPct: subSharePct(e5?.workEntry, pool.key),
          subShareWeeklyPct: subSharePct(eW?.workEntry, pool.key),
          fiveHour: e5?.view || null,
          weekly: eW?.view || null,
        },
      };
    });

    return {
      detailedPools: enrichedPools,
      familyQuota: {
        accountKey,
        identityReady: true,
        budget,
        overallBudgetStatus: budget.enabled ? overallBudgetStatus : 'ok',
        maxBudgetRatioPct: budget.enabled ? round1(maxBudgetRatioPct) : 0,
      },
    };
  }

  function assertLockedAccountAuthorized(candidate, { accountKey = '', expectedIdentityEpoch = null, requireActiveMatch = false } = {}) {
    const reqKey = accountKey ? normalizeAccountId(accountKey) : '';
    const activeKey = candidate.activeAccountKey ? normalizeAccountId(candidate.activeAccountKey) : '';
    const curEpoch = Math.max(0, Math.round(Number(candidate.activeAccountEpoch) || 0));
    const hasObserved = observedAnySnapshot || toPositiveMs(candidate.activeAccountLastSnapshotMs, 0) > 0;

    if (expectedIdentityEpoch !== null && expectedIdentityEpoch !== undefined && curEpoch !== Math.max(0, Math.round(Number(expectedIdentityEpoch) || 0))) {
      throw makeCodedError(activeKey ? 'account_changed' : 'missing_account', activeKey ? '当前账号已切换，请刷新配额后再操作' : '当前账号身份已失效，请刷新后再操作');
    }
    if (hasObserved && !activeKey) throw makeCodedError('missing_account', '当前账号身份已撤销，无法提交操作');
    if (requireActiveMatch && activeKey && reqKey && reqKey !== activeKey) throw makeCodedError('account_changed', '当前账号已切换，请刷新配额后再操作');
    const resolvedKey = reqKey || activeKey;
    if (!resolvedKey) throw makeCodedError('missing_account', '未识别到当前账号，无法提交操作');
    return resolvedKey;
  }

  return {
    observeAndEnrich,
    getActiveAccountKey: () => { syncFromDiskIfChanged(); return state.activeAccountKey || ''; },
    getAuthoritativeIdentity: () => {
      syncFromDiskIfChanged();
      return {
        accountKey: state.activeAccountKey || '',
        identityEpoch: Math.max(0, Math.round(Number(state.activeAccountEpoch) || 0)),
        lastSnapshotMs: toPositiveMs(state.activeAccountLastSnapshotMs, 0),
        observedLive: observedAnySnapshot || toPositiveMs(state.activeAccountLastSnapshotMs, 0) > 0,
      };
    },
    hasObservedLiveSnapshot: () => { syncFromDiskIfChanged(); return observedAnySnapshot || toPositiveMs(state.activeAccountLastSnapshotMs, 0) > 0; },
    getDiskGuardError: () => { syncFromDiskIfChanged(); return diskGuardError; },
    isOnlyTrackWhenEnabled: () => Boolean(onlyTrackWhenBudgetEnabled),
    hasAnyEnabledBudget: () => {
      syncFromDiskIfChanged();
      return Object.values(state.accounts || {}).some((acct) => resolveAccountBudget(acct).enabled);
    },
    hasTrackedGroups: (accountKey = '') => {
      syncFromDiskIfChanged();
      const key = accountKey ? normalizeAccountId(accountKey) : state.activeAccountKey || '';
      const groups = key ? state.accounts[key]?.groups : null;
      return Boolean(groups && Object.keys(groups).length > 0);
    },
    getBudget: (accountKey = '') => {
      syncFromDiskIfChanged();
      const key = accountKey ? normalizeAccountId(accountKey) : state.activeAccountKey || '';
      return resolveAccountBudget(key ? state.accounts[key] : null);
    },
    updateBudget: (patch = {}, opts = {}) => runExclusiveMutation((candidate) => {
      const targetKey = assertLockedAccountAuthorized(candidate, opts);
      const acct = ensureAccountIn(candidate, targetKey);
      const ts = Math.max(now(), toPositiveMs(acct.budgetUpdatedAtMs, 0) + 1);
      const next = normalizeFamilyBudget(patch, resolveAccountBudget(acct));
      acct.budget = next;
      acct.budgetUpdatedAtMs = ts;
      candidate.updatedAtMs = Math.max(toPositiveMs(candidate.updatedAtMs, 0), ts);
      return { accountKey: targetKey, budget: next };
    }),
    resetCurrentTracking: (opts = {}) => {
      syncFromDiskIfChanged();
      const preResolved = opts.accountKey ? normalizeAccountId(opts.accountKey) : state.activeAccountKey || '';
      return runExclusiveMutation((candidate) => {
        const resolvedKey = assertLockedAccountAuthorized(candidate, opts);
        const acct = ensureAccountIn(candidate, resolvedKey);
        const ts = Math.max(now(), toPositiveMs(acct.resetAtMs, 0) + 1);
        acct.groups = {};
        acct.resetAtMs = ts;
        acct.resetEpoch = Math.max(0, Math.round(Number(acct.resetEpoch) || 0)) + 1;
        candidate.updatedAtMs = Math.max(toPositiveMs(candidate.updatedAtMs, 0), ts);
        return { ok: true, accountKey: resolvedKey, budget: resolveAccountBudget(acct) };
      }, { resetAccountKey: preResolved });
    },
    flush: async () => { await mutationQueue; },
  };
}
