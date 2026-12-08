import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { buildDetailedQuotaPools, normalizeQuotaSummary } from '../sidecars/agy_monitor/backend/quota.mjs';
import {
  createFamilyQuotaTracker,
  DEFAULT_FAMILY_BUDGET,
  normalizeAccountId,
  normalizeFamilyBudget,
  validateBudgetInput,
} from '../sidecars/agy_monitor/backend/family_quota_tracker.mjs';
import { buildFrontendBundle } from '../sidecars/agy_monitor/backend/bundle_builder.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';
import { createTranslator } from '../sidecars/agy_monitor/frontend/i18n.js';
import { createQuotaCards } from '../sidecars/agy_monitor/frontend/components/quota_cards.js';

const TRACKER_MOD_URL = pathToFileURL(
  path.resolve(import.meta.dirname, '..', 'sidecars', 'agy_monitor', 'backend', 'family_quota_tracker.mjs'),
).href;
const FRONTEND_DIR = path.resolve(import.meta.dirname, '..', 'sidecars', 'agy_monitor', 'frontend');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r4 = (v) => Math.round(v * 10000) / 10000;
const r6 = (v) => Math.round(v * 1000000) / 1000000;
const gemFh = (out) => out.detailedPools.find((p) => p.key === 'gemini_standard').personalShare.fiveHour;

function makeGate() {
  let resolve;
  return { promise: new Promise((r) => { resolve = r; }), release: () => resolve?.() };
}

function createTestEnv(prefix, baseMs = Date.UTC(2026, 11, 8, 10, 0, 0)) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmpDir, 'telemetry_cache.db');
  const trackerFile = path.join(tmpDir, 'family_quota_tracker.json');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE step_ledger (
    conv_id TEXT NOT NULL, step_index INTEGER NOT NULL, step_type TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL, model TEXT, upstream_model TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (conv_id, step_index)
  );`);
  const ins = db.prepare(`INSERT INTO step_ledger
    (conv_id, step_index, step_type, created_at_ms, model, upstream_model, input_tokens, cache_read_tokens, output_tokens)
    VALUES (?, ?, 'PLANNER_RESPONSE', ?, ?, ?, ?, ?, ?)`);
  let seq = 0;
  const reset5h = baseMs + 5 * 3600_000;
  const resetWk = baseMs + 7 * 24 * 3600_000;
  const trackers = [];

  const insertStep = (tsMs, model, inputTok, outputTok, { convId = 'c1', stepIndex = null, cacheTok = 0 } = {}) => {
    const idx = stepIndex ?? (seq += 1);
    ins.run(convId, idx, tsMs, model, model, inputTok, cacheTok, outputTok);
  };
  const makeTracker = (opts = {}) => {
    const tr = createFamilyQuotaTracker({ trackerFile, cacheDbPath: dbPath, ...opts });
    trackers.push(tr);
    return tr;
  };
  const obs = (tr, opts, atMs = opts.fetchedAtMs, extra = undefined) => {
    const s = makeQuotaSummary({ reset5hMs: reset5h, resetWkMs: resetWk, ...opts });
    return tr.observeAndEnrich(s, buildDetailedQuotaPools(s, null, atMs).detailedPools, atMs, extra);
  };
  const cleanup = async () => {
    await Promise.all(trackers.map((tr) => tr.flush().catch(() => {})));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { tmpDir, dbPath, trackerFile, db, baseMs, reset5h, resetWk, insertStep, makeTracker, obs, cleanup };
}

function assertConserved(winView, label = '') {
  assert.ok(winView, `${label}: window view should exist`);
  const sum = Math.round((winView.myUsedPct + winView.otherUsedPct + winView.preExistingUsedPct + (winView.unattributedUsedPct || 0)) * 10) / 10;
  assert.equal(sum, winView.poolUsedPct, `${label}: conservation mismatch (${sum} !== ${winView.poolUsedPct})`);
}

function makeQuotaSummary({
  fetchedAtMs, gem5h, gemWk, claude5h = 1.0, claudeWk = 1.0, argon5h = null, argonWk = null,
  reset5hMs, resetWkMs, email = 'me@example.com', planTier = 'Ultra', source = 'official_local_ls',
}) {
  const mkBuckets = (prefix, r5, rw) => [
    ...(r5 !== null ? [{ bucketId: `${prefix}-5h`, window: '5h', remainingFraction: r5, resetTime: reset5hMs ? new Date(reset5hMs).toISOString() : '' }] : []),
    ...(rw !== null ? [{ bucketId: `${prefix}-weekly`, window: 'weekly', remainingFraction: rw, resetTime: resetWkMs ? new Date(resetWkMs).toISOString() : '' }] : []),
  ];
  const groups = [
    { displayName: 'Gemini Models', buckets: mkBuckets('gemini', gem5h, gemWk) },
    { displayName: 'Claude and GPT models', buckets: mkBuckets('3p', claude5h, claudeWk) },
    ...(argon5h !== null || argonWk !== null ? [{ displayName: 'Argon', buckets: mkBuckets('argon', argon5h, argonWk) }] : []),
  ];
  const norm = normalizeQuotaSummary({ groups }, fetchedAtMs, { source });
  if (email) norm[source === 'official_statusline' ? 'email' : 'userEmail'] = email;
  if (planTier) norm.planTier = planTier;
  return norm;
}

function holdCrossProcessLock(lockDbPath) {
  return new Promise((resolve, reject) => {
    const code = [
      "const { DatabaseSync } = require('node:sqlite');",
      'const db = new DatabaseSync(process.argv[1]);',
      "db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS _lock (id INTEGER PRIMARY KEY);');",
      "process.stdout.write('LOCKED\\n');",
      'process.stdin.resume();',
      "process.stdin.on('data', () => { try { db.exec('COMMIT;'); db.close(); } catch {} process.exit(0); });",
    ].join('\n');
    const child = spawn(process.execPath, ['-e', code, lockDbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const waitClose = (fn) => new Promise((r) => { child.once('close', () => r()); fn(); });
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('LOCKED')) {
        resolve({
          release: () => waitClose(() => { try { child.stdin.write('go\n'); } catch { child.kill('SIGKILL'); } }),
          crash: () => waitClose(() => child.kill('SIGKILL')),
        });
      }
    });
    child.once('exit', (codeExit) => reject(new Error(`lock holder exited early (${codeExit})`)));
  });
}

function runChildWriter(trackerFile, dbPath, acctKey, patchObj) {
  return new Promise((resolve, reject) => {
    const script = `import { createFamilyQuotaTracker } from ${JSON.stringify(TRACKER_MOD_URL)};
      const tr = createFamilyQuotaTracker({ trackerFile: ${JSON.stringify(trackerFile)}, cacheDbPath: ${JSON.stringify(dbPath)} });
      await tr.updateBudget(${JSON.stringify(patchObj)}, { accountKey: ${JSON.stringify(acctKey)} });
      process.stdout.write('OK\\n');`;
    const c = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => (code === 0 && out.includes('OK') ? resolve() : reject(new Error(`child writer failed (${code}): ${err || out}`))));
  });
}

async function assertCorruptFilePreserved(env, filename, rawJson, sInit, observeAtMs, acctKey, expectedCode) {
  const file = path.join(env.tmpDir, filename);
  fs.writeFileSync(file, rawJson, 'utf8');
  const tr = env.makeTracker({ trackerFile: file });
  tr.observeAndEnrich(sInit, buildDetailedQuotaPools(sInit, null).detailedPools, observeAtMs);
  await tr.flush();
  assert.equal(fs.readFileSync(file, 'utf8'), rawJson, `observeAndEnrich must preserve ${filename}`);
  await assert.rejects(tr.updateBudget({ fiveHourCapPct: 25 }, { accountKey: acctKey }), (e) => e?.code === expectedCode);
  assert.equal(fs.readFileSync(file, 'utf8'), rawJson, `rejected mutation must preserve ${filename}`);
}

function makeMockEl(tag, id = '') {
  const listeners = new Map(), attrs = new Map(), classes = new Set();
  let _text = '';
  const detach = (child) => {
    const idx = child.parentNode?.children?.indexOf(child) ?? -1;
    if (idx >= 0) child.parentNode.children.splice(idx, 1);
  };
  return {
    tagName: tag.toUpperCase(), id, hidden: false, title: '', value: '', type: '', innerHTML: '',
    scrollHeight: 360, parentNode: null, nextSibling: null, children: [], style: {},
    get textContent() { return _text; },
    set textContent(v) { _text = String(v ?? ''); this.children.length = 0; },
    classList: {
      add: (...c) => c.forEach((x) => x && classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, f) => { const next = f === undefined ? !classes.has(c) : Boolean(f); next ? classes.add(c) : classes.delete(c); return next; },
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    hasAttribute: (k) => attrs.has(k),
    appendChild(child) { detach(child); child.parentNode = this; this.children.push(child); return child; },
    insertBefore(child, ref) {
      detach(child); child.parentNode = this;
      const idx = this.children.indexOf(ref);
      idx >= 0 ? this.children.splice(idx, 0, child) : this.children.push(child);
      return child;
    },
    contains(node) { for (let c = node; c; c = c.parentNode) if (c === this) return true; return false; },
    closest: () => null,
    querySelectorAll() {
      const out = [];
      const walk = (n) => { for (const c of n.children || []) { if ((c.tagName === 'BUTTON' || c.tagName === 'INPUT') && !c.hidden) out.push(c); walk(c); } };
      walk(this);
      return out;
    },
    addEventListener(evt, fn) { (listeners.get(evt) || listeners.set(evt, []).get(evt)).push(fn); },
    removeEventListener(evt, fn) { const a = listeners.get(evt) || []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); },
    dispatch(evt, payload = {}) { const e = { stopPropagation() {}, preventDefault() {}, target: this, ...payload }; for (const fn of [...(listeners.get(evt) || [])]) fn(e); },
    focus() { globalThis.document.activeElement = this; },
    getBoundingClientRect() { return this._rect || { left: 40, right: 100, top: 60, bottom: 80, width: 60, height: 20 }; },
  };
}

function walkTree(root) {
  const out = [];
  const visit = (n) => { if (!n) return; out.push(n); for (const c of n.children || []) visit(c); };
  visit(root);
  return out;
}

test('strict budget validator rejects booleans/arrays/hex, opaque account hash rejects empty/default', () => {
  assert.deepEqual(normalizeFamilyBudget(null), DEFAULT_FAMILY_BUDGET);
  assert.equal(DEFAULT_FAMILY_BUDGET.enabled, false);
  assert.deepEqual(normalizeFamilyBudget({ memberCount: 6 }), { enabled: false, memberCount: 6, fiveHourCapPct: 16, weeklyCapPct: 16 });
  assert.deepEqual(normalizeFamilyBudget({ enabled: true, memberCount: 4 }), { enabled: true, memberCount: 4, fiveHourCapPct: 25, weeklyCapPct: 25 });

  for (const bad of [
    null, [], {}, { enabled: 'true' }, { enabled: 1 }, { fiveHourCapPct: true }, { fiveHourCapPct: [15] },
    { fiveHourCapPct: '0x10' }, { fiveHourCapPct: '1e2' }, { fiveHourCapPct: 0 }, { fiveHourCapPct: 101 },
    { weeklyCapPct: 'abc' }, { fiveHourCapPct: 25.5 }, { memberCount: false }, { memberCount: 13 },
  ]) {
    assert.equal(validateBudgetInput(bad).ok, false, `Expected invalid: ${JSON.stringify(bad)}`);
  }
  assert.equal(validateBudgetInput({ enabled: false }).ok, true);
  assert.equal(validateBudgetInput({ enabled: true }).ok, true);
  assert.equal(validateBudgetInput({ memberCount: 3, fiveHourCapPct: '33', weeklyCapPct: 30 }).ok, true);

  const hashed = normalizeAccountId('Alice@Example.com');
  assert.match(hashed, /^acct_[a-f0-9]{16}$/);
  assert.equal(normalizeAccountId(hashed), hashed);
  assert.equal(normalizeAccountId(''), '');
  assert.equal(normalizeAccountId('default'), '');
});

test('two independent trackers with overlapping writes preserve budget, reset, and richer calibration via lockfile', async () => {
  const env = createTestEnv('agy-family-xinst-');
  try {
    let t = env.baseMs;
    const t1Gate = makeGate(), t1Entered = makeGate();
    let t1Writes = 0;
    const inst1 = env.makeTracker({
      now: () => t,
      writeJsonFn: async (file, data) => {
        if (++t1Writes === 2) { t1Entered.release(); await t1Gate.promise; }
        fs.writeFileSync(file, JSON.stringify(data, null, 2));
      },
    });
    const inst2 = env.makeTracker({ now: () => t });

    env.obs(inst1, { fetchedAtMs: t, gem5h: 1.0, gemWk: 1.0 });
    await inst1.flush();
    inst2.getBudget('me@example.com');

    // Overlapping writes: inst1 sets 5h=12% (paused inside lock), inst2 sets weekly=40%
    t += 5_000;
    const p1 = inst1.updateBudget({ fiveHourCapPct: 12 }, { accountKey: 'me@example.com' });
    await t1Entered.promise;
    const p2 = inst2.updateBudget({ weeklyCapPct: 40 }, { accountKey: 'me@example.com' });
    t1Gate.release();
    await Promise.all([p1, p2]);

    const acctId = normalizeAccountId('me@example.com');
    const disk = JSON.parse(fs.readFileSync(env.trackerFile, 'utf8'));
    assert.equal(disk.accounts[acctId].budget.fiveHourCapPct, 12);
    assert.equal(disk.accounts[acctId].budget.weeklyCapPct, 40);

    // 2 calibration samples on inst1 -> inst1 resets -> inst2 updates budget -> reset + calibration must survive
    for (let i = 0; i < 2; i += 1) {
      env.insertStep(t + 10_000, 'gemini-4-neon', 200_000, 100_000);
      t += 30_000;
      env.obs(inst1, { fetchedAtMs: t, gem5h: 1.0 - (i + 1) * 0.05, gemWk: 1.0 - (i + 1) * 0.02 });
    }
    await inst1.flush();
    t += 10_000;
    await inst1.resetCurrentTracking({ accountKey: 'me@example.com' });
    await inst2.updateBudget({ memberCount: 3 }, { accountKey: 'me@example.com' });
    const after = JSON.parse(fs.readFileSync(env.trackerFile, 'utf8')).accounts[acctId];
    assert.ok(after.resetAtMs > 0);
    assert.equal(Object.keys(after.groups || {}).length, 0);
    assert.equal(after.calibration['ultra:gemini:5h'].rateSamples.length, 2, 'Richer disk calibration must never regress');
  } finally {
    await env.cleanup();
  }
});

test('observation arriving during a paused same-instance reset never resurrects pre-reset usage', async () => {
  const env = createTestEnv('agy-family-rst-race-');
  try {
    let t = env.baseMs, pauseNext = false;
    const gate = makeGate(), entered = makeGate();
    const tracker = env.makeTracker({
      now: () => t,
      writeJsonFn: async (file, data) => {
        if (pauseNext) { pauseNext = false; entered.release(); await gate.promise; }
        fs.writeFileSync(file, JSON.stringify(data, null, 2));
      },
    });

    env.obs(tracker, { fetchedAtMs: t, gem5h: 1.0, gemWk: 1.0 });
    env.insertStep(t + 10_000, 'gemini-4-neon', 200_000, 100_000);
    t += 30_000;
    assert.equal(gemFh(env.obs(tracker, { fetchedAtMs: t, gem5h: 0.95, gemWk: 0.98 })).myUsedPct, 5);
    await tracker.flush();

    t += 10_000;
    pauseNext = true;
    const resetP = tracker.resetCurrentTracking({ accountKey: 'me@example.com' });
    await entered.promise;

    const midTs = t + 5_000;
    env.obs(tracker, { fetchedAtMs: midTs, gem5h: 0.95, gemWk: 0.98 });
    gate.release();
    await resetP;

    const afterFh = gemFh(env.obs(tracker, { fetchedAtMs: midTs + 5_000, gem5h: 0.95, gemWk: 0.98 }));
    assert.equal(afterFh.myUsedPct, 0, 'Pre-reset 5% must NEVER resurrect');
    assert.ok(afterFh.trackedSinceMs >= t);
  } finally {
    await env.cleanup();
  }
});

test('late-step grace reconciliation, two-hop split deduction, steady concurrent non-recalibration, precision, rebound offset, deadline extension, Argon switch, and readOnlyView purity', async () => {
  const env = createTestEnv('agy-family-math-');
  try {
    let t = env.baseMs, queryCalls = 0;
    const { queryQuotaLocalWorkBySpecs } = await import('../sidecars/agy_monitor/backend/telemetry.mjs');
    const tr = env.makeTracker({
      now: () => t,
      queryLocalWorkFn: (p, specs, nowMs) => { queryCalls += 1; return queryQuotaLocalWorkBySpecs(p, specs, nowMs); },
    });

    // 1. Late-step grace reconciliation
    env.obs(tr, { fetchedAtMs: t, gem5h: 1.0, gemWk: 1.0 });
    const lateTs = t + 5_000;
    t += 10_000;
    let fh = gemFh(env.obs(tr, { fetchedAtMs: t, gem5h: 0.95, gemWk: 0.98 }));
    assert.equal(fh.otherUsedPct, 0);
    assert.equal(fh.unattributedUsedPct, 5);
    env.insertStep(lateTs, 'gemini-4-neon', 200_000, 100_000);
    fh = gemFh(env.obs(tr, { fetchedAtMs: t, gem5h: 0.95, gemWk: 0.98 }, (t += 2_000)));
    assert.equal(fh.myUsedPct, 5);
    assert.equal(fh.unattributedUsedPct, 0);
    assert.equal(fh.otherUsedPct, 0);

    // 2. Future +6min deadline extension does NOT reset cycle
    const extReset5h = env.reset5h + 6 * 60_000;
    t += 30_000;
    assert.equal(gemFh(env.obs(tr, { fetchedAtMs: t, gem5h: 0.95, gemWk: 0.98, reset5hMs: extReset5h })).myUsedPct, 5);

    // 3. Calibrate (~1.0 %/$) + two-hop split deduction ($10.50 -> 5% + 5%)
    for (let i = 0; i < 2; i += 1) {
      env.insertStep(t + 5_000, 'gemini-4-neon', 200_000, 100_000);
      t += 20_000;
      env.obs(tr, { fetchedAtMs: t, gem5h: r4(0.95 - (i + 1) * 0.021), gemWk: 0.97, reset5hMs: extReset5h });
    }
    env.insertStep(t + 5_000, 'gemini-4-neon', 1_000_000, 500_000);
    t += 20_000;
    env.obs(tr, { fetchedAtMs: t, gem5h: 0.858, gemWk: 0.95, reset5hMs: extReset5h });
    t += 20_000;
    fh = gemFh(env.obs(tr, { fetchedAtMs: t, gem5h: 0.808, gemWk: 0.93, reset5hMs: extReset5h }));
    assert.equal(fh.otherUsedPct, 0);
    assert.equal(fh.myUsedPct, 19.2);

    // 4. Fixed remote (+4%) + varying local (1%, 1.5%, 2%) must NOT spike calibrated rate
    let curRem = 0.808;
    for (const [inTok, outTok, drop] of [[100_000, 50_000, 0.05], [150_000, 75_000, 0.055], [200_000, 100_000, 0.06]]) {
      env.insertStep(t + 5_000, 'gemini-4-neon', inTok, outTok);
      t += 20_000;
      curRem = r4(curRem - drop);
      fh = gemFh(env.obs(tr, { fetchedAtMs: t, gem5h: curRem, gemWk: 0.90, reset5hMs: extReset5h }));
    }
    assert.ok(fh.pctPerUsd < 1.3, `Rate must not spike; got ${fh.pctPerUsd}`);
    assert.ok(fh.otherUsedPct >= 11);

    // 5. Rebound offset (90->88->92->88) & precision (10x0.06 + 10x0.04 = 1.0%)
    let pt = t + 100_000;
    const pTr = env.makeTracker({ trackerFile: path.join(env.tmpDir, 'precision.json'), now: () => pt });
    env.obs(pTr, { fetchedAtMs: pt, gem5h: 0.9, gemWk: 0.9 });
    env.insertStep(pt + 2_000, 'gemini-4-neon', 200_000, 100_000);
    env.obs(pTr, { fetchedAtMs: (pt += 10_000), gem5h: 0.88, gemWk: 0.9 });
    assertConserved(gemFh(env.obs(pTr, { fetchedAtMs: (pt += 10_000), gem5h: 0.92, gemWk: 0.9 })), 'at 92% rebound');
    assert.equal(gemFh(env.obs(pTr, { fetchedAtMs: (pt += 10_000), gem5h: 0.88, gemWk: 0.9 })).myUsedPct, 2);

    let pRem = 0.88;
    for (const [stepDrop, expectedMy] of [[0.0006, 2.6], [0.0004, 3]]) {
      let lastFh;
      for (let i = 0; i < 10; i += 1) {
        env.insertStep(pt + 1_000, 'gemini-4-neon', 10_000, 5_000);
        pRem = r6(pRem - stepDrop);
        lastFh = gemFh(env.obs(pTr, { fetchedAtMs: (pt += 5_000), gem5h: pRem, gemWk: 0.9 }));
      }
      assert.equal(lastFh.myUsedPct, expectedMy);
    }

    // 6. Argon independent -> shared switch truncates pre-switch Argon step
    let at = pt + 100_000;
    const aTr = env.makeTracker({ trackerFile: path.join(env.tmpDir, 'argon_switch.json'), now: () => at });
    env.obs(aTr, { fetchedAtMs: at, gem5h: 1.0, gemWk: 1.0, argon5h: 1.0 });
    env.insertStep(at + 5_000, 'gemini-4-argon', 200_000, 100_000);
    assert.equal(gemFh(env.obs(aTr, { fetchedAtMs: (at += 15_000), gem5h: 0.95, gemWk: 0.98, argon5h: null })).myUsedPct, 0);

    // 7. readOnlyView MUST NOT scan SQLite or leak calibration buckets; v999 ignored
    await tr.flush();
    const queriesBefore = queryCalls;
    env.obs(tr, { fetchedAtMs: t, gem5h: curRem, gemWk: 0.90, reset5hMs: extReset5h, planTier: 'ProbeTestTier' }, t, { readOnlyView: true });
    assert.equal(queryCalls, queriesBefore);
    await tr.updateBudget({ fiveHourCapPct: 20 }, { accountKey: 'me@example.com' });
    assert.equal(fs.readFileSync(env.trackerFile, 'utf8').includes('probetesttier'), false);

    const badVerFile = path.join(env.tmpDir, 'bad_ver.json');
    fs.writeFileSync(badVerFile, JSON.stringify({ version: 999, accounts: { acct_1111111111111111: {} } }));
    assert.equal(env.makeTracker({ trackerFile: badVerFile }).getActiveAccountKey(), '');
  } finally {
    await env.cleanup();
  }
});

test('LS vs statusLine identity conflict, no cross-source email borrowing, stale GET vs Save race, focused-editor account switch, passiveOnly cleanup, and 110x100 wrapping', async () => {
  const env = createTestEnv('agy-family-e2e-', Date.UTC(2026, 11, 8, 12, 0, 0));
  try {
    let t = env.baseMs;
    const lsCachedEmail = 'alice@example.com';
    let curSummary = makeQuotaSummary({ fetchedAtMs: t, gem5h: 0.92, gemWk: 0.88, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: lsCachedEmail });
    const routes = createMonitorHandlers({
      paths: resolvePaths({ appDataDir: path.join(env.tmpDir, 'appdata'), cacheDbPath: env.dbPath }),
      quotaClient: {
        async getQuotaSummary() { return curSummary; },
        getCachedUserEmail() { return lsCachedEmail; },
        getComplianceStatus() { return { quotaQueryEnabled: true }; },
      },
    });
    const getQuota = routes.get('GET /api/quota');
    const postBudget = routes.get('POST /api/quota/family-budget');
    const postReset = routes.get('POST /api/quota/family-reset');

    // 1. LS Alice -> statusLine Bob supersedes stale LS Alice
    const qAlice = await getQuota({});
    const aliceKey = qAlice.familyQuota.accountKey;
    assert.equal(qAlice.familyQuota.identityReady, true);

    curSummary = makeQuotaSummary({ fetchedAtMs: (t += 60_000), gem5h: 0.85, gemWk: 0.80, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: 'bob@example.com', source: 'official_statusline' });
    const qBob = await getQuota({});
    const bobKey = qBob.familyQuota.accountKey;
    assert.notEqual(bobKey, aliceKey);
    assert.equal((await postBudget({ accountKey: bobKey, memberCount: 2, fiveHourCapPct: 50, weeklyCapPct: 50 })).ok, true);
    assert.equal((await postReset({ accountKey: aliceKey })).status, 409);

    // 2. Anonymous statusLine must NOT borrow LS Alice and must revoke previous Bob binding for BOTH POSTs
    curSummary = makeQuotaSummary({ fetchedAtMs: (t += 60_000), gem5h: 0.70, gemWk: 0.70, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: '', source: 'official_statusline' });
    const qAnon = await getQuota({});
    assert.equal(qAnon.familyQuota.identityReady, false);
    assert.equal(qAnon.familyQuota.accountKey, '');
    const anonB = await postBudget({ memberCount: 3, fiveHourCapPct: 33, weeklyCapPct: 33 });
    assert.equal(anonB.status, 400);
    assert.equal(JSON.parse(anonB.body).errorCode, 'missing_account');
    const staleR = await postReset({ accountKey: bobKey });
    assert.equal(staleR.status, 400);
    assert.equal(JSON.parse(staleR.body).errorCode, 'missing_account');

    // 3. POST re-enrichment reuses cached detailedPools without re-scanning SQLite burn stats
    t += 60_000;
    env.insertStep(t - 5_000, 'gemini-3-pro', 120_000, 10_000, { convId: 'perf-c1', stepIndex: 1 });
    curSummary = makeQuotaSummary({ fetchedAtMs: t, gem5h: 0.68, gemWk: 0.68, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: 'bob@example.com', source: 'official_statusline' });
    const gemBefore = (await getQuota({})).detailedPools.find((p) => p.key === 'gemini_standard');
    assert.ok(gemBefore.tokens5h >= 130_000);
    env.db.exec('DELETE FROM step_ledger');
    const postNoScan = await postBudget({ accountKey: bobKey, memberCount: 5, fiveHourCapPct: 20, weeklyCapPct: 20 });
    assert.equal(postNoScan.ok, true);
    const gemAfter = postNoScan.detailedPools.find((p) => p.key === 'gemini_standard');
    assert.equal(gemAfter.tokens5h, gemBefore.tokens5h);
    assert.equal(gemAfter.personalShare.fiveHour.capPct, 20);

    // 4. Compiled frontend bundle parses cleanly
    new Function(await buildFrontendBundle(FRONTEND_DIR));

    // 5. Frontend DOM harness (110x100 ultra-narrow, races, inline/tooltip slim UX, toggle-off, passiveOnly)
    const { document: origDoc, window: origWin, requestAnimationFrame: origRaf } = globalThis;
    try {
      const body = makeMockEl('body');
      const ids = ['quotaFooterBar', 'quotaCardsStrip', 'quotaPoolsToggleBtn', 'quotaPoolsPopover', 'quotaPoolsGrid', 'quotaPoolsCloseBtn', 'quotaFamilyCfgBtn', 'quotaFamilySummary', 'quotaFamilyEditor'];
      const els = Object.fromEntries(ids.map((id) => [id, makeMockEl(id.endsWith('Btn') ? 'button' : 'div', id)]));
      els.quotaPoolsPopover.hidden = true;
      els.quotaFamilyEditor.hidden = true;
      for (const k of ['quotaFamilyCfgBtn', 'quotaPoolsCloseBtn', 'quotaFamilySummary', 'quotaFamilyEditor', 'quotaPoolsGrid']) els.quotaPoolsPopover.appendChild(els[k]);
      for (const k of ['quotaCardsStrip', 'quotaPoolsToggleBtn', 'quotaPoolsPopover']) els.quotaFooterBar.appendChild(els[k]);
      body.appendChild(els.quotaFooterBar);

      globalThis.document = {
        body, activeElement: els.quotaPoolsToggleBtn, visibilityState: 'visible',
        documentElement: { clientWidth: 110, clientHeight: 100 },
        getElementById: (id) => els[id] || null, querySelector: () => null,
        createElement: (tag) => makeMockEl(tag), createElementNS: (_ns, tag) => makeMockEl(tag),
        createTextNode: (text) => ({ tagName: '#TEXT', textContent: String(text), children: [] }),
        addEventListener: () => {}, removeEventListener: () => {},
      };
      globalThis.window = { innerWidth: 110, innerHeight: 100, addEventListener: () => {}, removeEventListener: () => {} };
      globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };

      const mkGet = (acctKey, cap5, members, enabled = true) => ({
        ok: true, source: 'official_local_ls', fetchedAtMs: t, groups: qAlice.groups, detailedPools: qAlice.detailedPools,
        familyQuota: { accountKey: acctKey, identityReady: true, budget: { enabled, memberCount: members, fiveHourCapPct: cap5, weeklyCapPct: cap5 }, overallBudgetStatus: 'ok', maxBudgetRatioPct: 0 },
      });
      let nextGet = mkGet(aliceKey, 25, 4, true), holdGet = null, holdPost = null;
      const sentPosts = [];
      const findCtrl = (fk) => els.quotaFamilyEditor.querySelectorAll().find((el) => el.getAttribute?.('data-focus-key') === fk);

      const cards = createQuotaCards({
        apiFetch: async (url, opts) => {
          if (url.startsWith('/api/quota/family-budget')) {
            const p = JSON.parse(opts.body || '{}');
            sentPosts.push(p);
            if (holdPost) { const g = holdPost; holdPost = null; await g.promise; }
            const budget = { enabled: p.enabled ?? true, memberCount: p.memberCount || 4, fiveHourCapPct: p.fiveHourCapPct || 25, weeklyCapPct: p.weeklyCapPct || 25 };
            return { ok: true, status: 200, json: async () => ({ ok: true, accountKey: p.accountKey, budget, detailedPools: qAlice.detailedPools, familyQuota: { accountKey: p.accountKey, identityReady: true, budget, overallBudgetStatus: 'ok', maxBudgetRatioPct: 0 } }) };
          }
          if (holdGet) { const g = holdGet; holdGet = null; await g.promise; }
          return { ok: true, status: 200, json: async () => nextGet };
        },
        t: createTranslator('en'),
        deferStart: true,
      });

      await cards.refresh({ force: false });
      els.quotaPoolsToggleBtn.dispatch('click');
      assert.equal(els.quotaPoolsPopover.classList.contains('is-ultra-narrow'), true);
      els.quotaFamilyCfgBtn.dispatch('click');

      // Focused editor discards stale Account A draft when switching to Account B
      const aliceInp5 = findCtrl('cap-5h');
      aliceInp5.focus();
      aliceInp5.value = '15';
      nextGet = mkGet(bobKey, 50, 2);
      await cards.refresh({ force: false });
      assert.equal(findCtrl('cap-5h').value, '50');
      assert.equal(sentPosts.length, 0);

      // Stale GET (15%) vs Save (35%) race
      nextGet = mkGet(bobKey, 15, 4);
      const getGate = makeGate();
      holdGet = getGate;
      const slowGet = cards.refresh({ force: false });
      findCtrl('cap-5h').value = '35';
      findCtrl('cap-weekly').value = '35';
      findCtrl('save').dispatch('click');
      await sleep(15);
      assert.ok(els.quotaFamilySummary.children[0].textContent.includes('35%'));
      getGate.release();
      await slowGet;
      assert.ok(els.quotaFamilySummary.children[0].textContent.includes('35%'));

      // Delayed Account B POST (36%) after GET switch to Account A (25%) must NOT overwrite A
      const postGate = makeGate();
      holdPost = postGate;
      findCtrl('cap-5h').value = '36';
      findCtrl('cap-weekly').value = '36';
      findCtrl('save').dispatch('click');
      await sleep(10);
      nextGet = mkGet(aliceKey, 25, 4);
      await cards.refresh({ force: false });
      assert.ok(els.quotaFamilySummary.children[0].textContent.includes('25%'));
      postGate.release();
      await sleep(20);
      assert.ok(els.quotaFamilySummary.children[0].textContent.includes('25%'));
      assert.equal(els.quotaFamilySummary.children[0].textContent.includes('36%'), false);

      // Inline personal rows omit Others/Unattr and hover tooltip is <= 2 lines
      const boxesBefore = walkTree(els.quotaPoolsGrid).filter((el) => el.className === 'quota-pool-personal');
      assert.ok(boxesBefore.length > 0);
      const gridText = walkTree(els.quotaPoolsGrid).map((el) => el.textContent || '').join(' ');
      assert.equal(gridText.includes('Others '), false);
      assert.equal(gridText.includes('Unattr '), false);
      assert.ok(boxesBefore[0].title.split('\n').length <= 2);

      // Turning off shared budget collapses editor, restores focus to cfgBtn, hides personal rows
      findCtrl('toggle-enabled').dispatch('click');
      await sleep(20);
      assert.equal(els.quotaFamilyEditor.hidden, true);
      assert.equal(globalThis.document.activeElement, els.quotaFamilyCfgBtn);
      assert.equal(walkTree(els.quotaPoolsGrid).filter((el) => el.className === 'quota-pool-personal').length, 0);

      // passiveOnly closes popover
      nextGet = { ok: false, passiveOnly: true, source: 'anti_ban_passive', error: 'passive', groups: [] };
      await cards.refresh({ force: false });
      assert.equal(els.quotaPoolsPopover.hidden, true);
      cards.destroy();
    } finally {
      globalThis.document = origDoc;
      globalThis.window = origWin;
      globalThis.requestAnimationFrame = origRaf;
    }
  } finally {
    await env.cleanup();
  }
});

test('round-4 persistence: fenced lock loss, same-snapshot windowRev merge, and unsupported-version preservation', async () => {
  const env = createTestEnv('agy-family-r4-persist-', Date.UTC(2026, 11, 8, 6, 0, 0));
  try {
    const base = env.baseMs, acctKey = normalizeAccountId('r4@example.com');
    const tA = env.makeTracker(), tB = env.makeTracker();
    env.obs(tA, { fetchedAtMs: base, gem5h: 1.0, gemWk: 1.0, email: 'r4@example.com' });
    await tA.flush();

    // 1. Same-fetchedAtMs windowRev merge: A reconciles 5%, B holds pre-reconcile T1 and saves budget
    const t1 = base + 60_000;
    env.obs(tA, { fetchedAtMs: t1, gem5h: 0.95, gemWk: 0.95, email: 'r4@example.com' });
    await tA.flush();
    assert.equal(gemFh(env.obs(tB, { fetchedAtMs: t1, gem5h: 0.95, gemWk: 0.95, email: 'r4@example.com' }, t1, { readOnlyView: true })).myUsedPct, 0);

    env.insertStep(t1 - 5_000, 'gemini-3-pro', 250_000, 50_000, { convId: 'r4-rev', stepIndex: 1 });
    assert.equal(gemFh(env.obs(tA, { fetchedAtMs: t1, gem5h: 0.95, gemWk: 0.95, email: 'r4@example.com' }, t1 + 10_000)).myUsedPct, 5);
    await tA.flush();

    await tB.updateBudget({ fiveHourCapPct: 30, weeklyCapPct: 40 }, { accountKey: acctKey });
    const merged = JSON.parse(fs.readFileSync(env.trackerFile, 'utf8')).accounts[acctKey];
    assert.equal(merged.budget.fiveHourCapPct, 30);
    assert.equal(merged.budget.weeklyCapPct, 40);
    assert.equal(merged.groups.gemini.fiveHour.myUsedPct, 5);

    // 2. In-process exclusive lock: active slow writer blocks competitor cleanly with lock_timeout
    const slowGate = makeGate(), slowEntered = makeGate();
    const trSlow = env.makeTracker({
      writeJsonFn: async (file, data) => { slowEntered.release(); await slowGate.promise; fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8'); },
    });
    const trWait = env.makeTracker({ lockWaitTimeoutMs: 80 });
    const slowP = trSlow.updateBudget({ weeklyCapPct: 25 }, { accountKey: acctKey });
    await slowEntered.promise;
    await assert.rejects(trWait.updateBudget({ weeklyCapPct: 55 }, { accountKey: acctKey }), (e) => e?.code === 'lock_timeout');
    slowGate.release();
    await slowP;
    assert.equal(JSON.parse(fs.readFileSync(env.trackerFile, 'utf8')).accounts[acctKey].budget.weeklyCapPct, 25);

    // 3. Unsupported future state version (v99) preserved untouched
    const s1 = makeQuotaSummary({ fetchedAtMs: t1, gem5h: 0.95, gemWk: 0.95, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: 'r4@example.com' });
    await assertCorruptFilePreserved(env, 'future_v99.json', JSON.stringify({ version: 99, futureField: 'preserve-me', accounts: {} }, null, 2), s1, t1, acctKey, 'unsupported_state_version');
  } finally {
    await env.cleanup();
  }
});

test('round-4 attribution: step dedupe, grace expiry order, concurrency calibration guard, rebound precision, future deadline+rebound, and cross-pool isolation', async () => {
  const env = createTestEnv('agy-family-r4-attr-', Date.UTC(2026, 11, 8, 8, 0, 0));
  try {
    const base = env.baseMs;

    // A. Consumed step not reused; +33s expired drop settles to other BEFORE matching
    const tA = env.makeTracker();
    let ts = base;
    env.obs(tA, { fetchedAtMs: ts, gem5h: 1.0, gemWk: 1.0, email: 'a@example.com' });
    env.insertStep(ts + 5_000, 'gemini-3-pro', 200_000, 10_000, { convId: 'dedupe', stepIndex: 1 });
    assert.equal(gemFh(env.obs(tA, { fetchedAtMs: (ts += 10_000), gem5h: 0.95, gemWk: 0.95, email: 'a@example.com' })).myUsedPct, 5);
    env.obs(tA, { fetchedAtMs: (ts += 5_000), gem5h: 0.90, gemWk: 0.90, email: 'a@example.com' });
    const fhNoDup = gemFh(env.obs(tA, { fetchedAtMs: ts, gem5h: 0.90, gemWk: 0.90, email: 'a@example.com' }, ts + 5_000));
    assert.equal(fhNoDup.myUsedPct, 5);
    assert.equal(fhNoDup.unattributedUsedPct, 5);
    assertConserved(fhNoDup, 'dedupe-reconcile');

    env.insertStep(ts - 1_000, 'gemini-3-pro', 200_000, 10_000, { convId: 'dedupe', stepIndex: 2 });
    const fhExp = gemFh(env.obs(tA, { fetchedAtMs: ts, gem5h: 0.90, gemWk: 0.90, email: 'a@example.com' }, ts + 33_000));
    assert.equal(fhExp.myUsedPct, 5);
    assert.equal(fhExp.otherUsedPct, 5);
    assert.equal(fhExp.unattributedUsedPct, 0);
    assertConserved(fhExp, 'grace-expired');

    // B. Tolerance-bounded concurrency (local 1% + remote 1% x3) must NOT inflate calibrated rate
    const tB = env.makeTracker({ trackerFile: path.join(env.tmpDir, 'cal.json') });
    let tb = base + 10 * 60_000, fhB;
    env.obs(tB, { fetchedAtMs: tb, gem5h: 1.0, gemWk: 1.0, email: 'b@example.com' });
    for (let i = 1; i <= 2; i += 1) {
      env.insertStep(tb + 10_000, 'gemini-3-pro', 150_000, 0, { convId: 'cal-solo', stepIndex: i });
      fhB = gemFh(env.obs(tB, { fetchedAtMs: (tb += 30_000), gem5h: 1.0 - i * 0.01, gemWk: 1.0 - i * 0.01, email: 'b@example.com' }));
    }
    const baseRate = fhB.pctPerUsd;
    assert.ok(baseRate > 3.0 && baseRate < 3.6);
    for (let i = 1, rem = 0.98; i <= 3; i += 1) {
      env.insertStep(tb + 10_000, 'gemini-3-pro', 150_000, 0, { convId: 'cal-conc', stepIndex: i });
      rem = r4(rem - 0.02);
      fhB = gemFh(env.obs(tB, { fetchedAtMs: (tb += 30_000), gem5h: rem, gemWk: rem, email: 'b@example.com' }));
    }
    assert.equal(fhB.pctPerUsd, baseRate);
    assert.equal(fhB.myUsedPct, 5);
    assert.equal(fhB.unattributedUsedPct, 3);
    assertConserved(fhB, 'tolerance-concurrency');

    // C. Interleaved sub-threshold + rebound (90 -> 89.96 -> 90 -> 89.92)
    const tC = env.makeTracker({ trackerFile: path.join(env.tmpDir, 'rebound.json') });
    let tc = base + 20 * 60_000;
    env.obs(tC, { fetchedAtMs: tc, gem5h: 0.90, gemWk: 0.90, email: 'c@example.com' });
    env.obs(tC, { fetchedAtMs: (tc += 10_000), gem5h: 0.8996, gemWk: 0.8996, email: 'c@example.com' });
    env.obs(tC, { fetchedAtMs: (tc += 10_000), gem5h: 0.90, gemWk: 0.90, email: 'c@example.com' });
    env.insertStep(tc + 5_000, 'gemini-3-pro', 50_000, 5_000, { convId: 'reb-sub', stepIndex: 1 });
    const fhReb = gemFh(env.obs(tC, { fetchedAtMs: (tc += 10_000), gem5h: 0.8992, gemWk: 0.8992, email: 'c@example.com' }));
    assert.equal(fhReb.myUsedPct, 0.1);
    assertConserved(fhReb, 'rebound-subthreshold');

    // D. Future deadline +6 min with +0.6% wobble stays in same cycle
    const tD = env.makeTracker({ trackerFile: path.join(env.tmpDir, 'deadline.json') });
    let td = base + 30 * 60_000;
    env.obs(tD, { fetchedAtMs: td, gem5h: 1.0, gemWk: 1.0, email: 'd@example.com' });
    env.insertStep(td + 5_000, 'gemini-3-pro', 200_000, 20_000, { convId: 'dl-1', stepIndex: 1 });
    assert.equal(gemFh(env.obs(tD, { fetchedAtMs: (td += 30_000), gem5h: 0.95, gemWk: 0.95, email: 'd@example.com' })).myUsedPct, 5);
    const shiftReset = env.reset5h + 6 * 60_000;
    const fhShift = gemFh(env.obs(tD, { fetchedAtMs: (td += 60_000), gem5h: 0.956, gemWk: 0.95, reset5hMs: shiftReset, email: 'd@example.com' }));
    assert.ok(fhShift.myUsedPct >= 4.4);
    assertConserved(fhShift, 'future-deadline-wobble');
    assert.equal(gemFh(env.obs(tD, { fetchedAtMs: (td += 60_000), gem5h: 0.95, gemWk: 0.95, reset5hMs: shiftReset, email: 'd@example.com' })).myUsedPct, 5);

    // E. Argon independent -> shared merge must NOT let old Argon step claim pre-switch Gemini unsettled drop
    const tE = env.makeTracker({ trackerFile: path.join(env.tmpDir, 'argon.json') });
    let te = base + 40 * 60_000;
    env.obs(tE, { fetchedAtMs: te, gem5h: 1.0, gemWk: 1.0, argon5h: 1.0, argonWk: 1.0, email: 'e@example.com' });
    env.insertStep(te + 5_000, 'gemini-4-argon', 250_000, 30_000, { convId: 'argon-indep', stepIndex: 1 });
    const preMerge = gemFh(env.obs(tE, { fetchedAtMs: (te += 10_000), gem5h: 0.95, gemWk: 0.95, argon5h: 0.96, argonWk: 0.96, email: 'e@example.com' }));
    assert.equal(preMerge.myUsedPct, 0);
    assert.equal(preMerge.unattributedUsedPct, 5);
    const postMerge = gemFh(env.obs(tE, { fetchedAtMs: (te += 5_000), gem5h: 0.95, gemWk: 0.95, argon5h: null, argonWk: null, email: 'e@example.com' }));
    assert.equal(postMerge.myUsedPct, 0);
    assert.equal(postMerge.unattributedUsedPct, 5);
    assertConserved(postMerge, 'argon-pool-merge-unsettled');
  } finally {
    await env.cleanup();
  }
});

test('round-5 & round-6 persistence, multi-process kernel lock, queued auth revocation, and strict window schema validation', async () => {
  const env = createTestEnv('agy-family-r5-lock-');
  try {
    const base = env.baseMs, acctKey = normalizeAccountId('r5@example.com');
    const liveFile = path.join(env.tmpDir, 'live_lock.json');
    const liveTracker = env.makeTracker({ trackerFile: liveFile, lockWaitTimeoutMs: 150 });
    const sInit = makeQuotaSummary({ fetchedAtMs: base, gem5h: 0.9, gemWk: 0.9, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: 'r5@example.com' });
    liveTracker.observeAndEnrich(sInit, buildDetailedQuotaPools(sInit, null).detailedPools, base);
    await liveTracker.flush();

    // 1. Live cross-process kernel lock -> lock_timeout; after SIGKILL, 2 concurrent child writers preserve both fields
    const holder = await holdCrossProcessLock(`${liveFile}.lockdb`);
    await assert.rejects(liveTracker.updateBudget({ weeklyCapPct: 55 }, { accountKey: acctKey }), (e) => e?.code === 'lock_timeout');
    await holder.crash();
    await Promise.all([
      runChildWriter(liveFile, env.dbPath, acctKey, { fiveHourCapPct: 33 }),
      runChildWriter(liveFile, env.dbPath, acctKey, { weeklyCapPct: 55 }),
    ]);
    const diskMulti = JSON.parse(fs.readFileSync(liveFile, 'utf8')).accounts[acctKey].budget;
    assert.equal(diskMulti.fiveHourCapPct, 33);
    assert.equal(diskMulti.weeklyCapPct, 55);

    // 2. Queued reset rejected (400 missing_account) after anonymous revocation; queued budget rejected (409 account_changed) after A->B switch
    const testPaths = resolvePaths({ appDataDir: path.join(env.tmpDir, 'appdata-revoked'), cacheDbPath: env.dbPath });
    let t = base;
    let curSummary = makeQuotaSummary({ fetchedAtMs: t, gem5h: 0.90, gemWk: 0.90, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: 'alice-r5@example.com', source: 'official_statusline' });
    const routes = createMonitorHandlers({
      paths: testPaths,
      quotaClient: {
        async getQuotaSummary() { return curSummary; },
        getCachedUserEmail() { return 'alice-r5@example.com'; },
        getComplianceStatus() { return { quotaQueryEnabled: true }; },
      },
    });
    const getQuota = routes.get('GET /api/quota');
    const postReset = routes.get('POST /api/quota/family-reset');
    const postBudget = routes.get('POST /api/quota/family-budget');

    const q1 = await getQuota({});
    const aliceR5Key = q1.familyQuota.accountKey;
    assert.equal(q1.familyQuota.identityReady, true);
    await sleep(50);

    const routeLockDb = `${testPaths.familyQuotaTrackerFile}.lockdb`;
    const h1 = await holdCrossProcessLock(routeLockDb);
    const queuedReset = postReset({ accountKey: aliceR5Key });
    await sleep(40);
    curSummary = makeQuotaSummary({ fetchedAtMs: (t += 60_000), gem5h: 0.88, gemWk: 0.88, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: '', source: 'official_statusline' });
    assert.equal((await getQuota({})).familyQuota.identityReady, false);
    await h1.release();
    const resetResp = await queuedReset;
    assert.equal(resetResp.status, 400);
    assert.equal(JSON.parse(resetResp.body).errorCode, 'missing_account');
    await sleep(60);
    const diskRevoked = JSON.parse(fs.readFileSync(testPaths.familyQuotaTrackerFile, 'utf8'));
    assert.equal(diskRevoked.activeAccountKey, '');
    assert.equal(Number(diskRevoked.accounts[aliceR5Key]?.resetAtMs || 0), 0);

    curSummary = makeQuotaSummary({ fetchedAtMs: (t += 60_000), gem5h: 0.86, gemWk: 0.86, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: 'alice-r5@example.com', source: 'official_statusline' });
    await getQuota({});
    await sleep(50);
    const h2 = await holdCrossProcessLock(routeLockDb);
    const queuedBudget = postBudget({ accountKey: aliceR5Key, fiveHourCapPct: 42, weeklyCapPct: 42 });
    await sleep(40);
    curSummary = makeQuotaSummary({ fetchedAtMs: (t += 60_000), gem5h: 0.80, gemWk: 0.80, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: 'bob-r5@example.com', source: 'official_statusline' });
    await getQuota({});
    await h2.release();
    const budgetResp = await queuedBudget;
    assert.equal(budgetResp.status, 409);
    assert.equal(JSON.parse(budgetResp.body).errorCode, 'account_changed');

    // 3. Structurally corrupt v4 files preserved byte-for-byte (both non-object accounts AND bad window timestamp)
    await assertCorruptFilePreserved(
      env, 'bad_struct_v4.json',
      JSON.stringify({ version: 4, activeAccountKey: '', accounts: 'broken-string' }, null, 2),
      sInit, base, acctKey, 'corrupt_state_file',
    );
    const badWinTsRaw = JSON.stringify({
      version: 4, activeAccountKey: acctKey, activeAccountSinceMs: base, activeAccountLastSnapshotMs: base, activeAccountEpoch: 1,
      accounts: {
        [acctKey]: {
          budget: { memberCount: 4, fiveHourCapPct: 25, weeklyCapPct: 25 }, budgetUpdatedAtMs: base, resetAtMs: 0, resetEpoch: 0,
          groups: { gemini: { fiveHour: { trackedSinceMs: base, lastFetchedAtMs: 'not-a-timestamp', lastRemainingPct: 85, myUsedPct: 15, windowRev: 2 } } },
          calibration: {}, history: [],
        },
      },
      updatedAtMs: base,
    }, null, 2);
    await assertCorruptFilePreserved(env, 'bad_win_ts_v4.json', badWinTsRaw, sInit, base + 60_000, acctKey, 'corrupt_state_file');
  } finally {
    await env.cleanup();
  }
});

test('round-5..7 attribution: 49-step & >512-step dedupe, delayed-delivery update expiry clock, small-concurrency cap, and late-reconciled excess expiry', async () => {
  const env = createTestEnv('agy-family-r5-attr-', Date.UTC(2026, 11, 8, 14, 0, 0));
  try {
    const base = env.baseMs;

    // A & B: 49-step and 520-step bursts stay deduped on next remote 5% drop
    for (const [tag, count, stepDt, offsetMin, inTok, outTok] of [
      ['burst49', 49, 100, 0, 10_000, 1_000],
      ['burst520', 520, 10, 10, 1_000, 100],
    ]) {
      const tr = env.makeTracker({ trackerFile: path.join(env.tmpDir, `${tag}.json`) });
      let t = base + offsetMin * 60_000;
      const email = `${tag}@example.com`;
      env.obs(tr, { fetchedAtMs: t, gem5h: 1.0, gemWk: 1.0, email });
      for (let i = 1; i <= count; i += 1) env.insertStep(t + i * stepDt, 'gemini-3-pro', inTok, outTok, { convId: tag, stepIndex: i });
      assert.equal(gemFh(env.obs(tr, { fetchedAtMs: (t += 6_000), gem5h: 0.95, gemWk: 0.95, email })).myUsedPct, 5);
      env.obs(tr, { fetchedAtMs: (t += 4_000), gem5h: 0.90, gemWk: 0.90, email });
      const fh = gemFh(env.obs(tr, { fetchedAtMs: t, gem5h: 0.90, gemWk: 0.90, email }, t + 2_000));
      assert.equal(fh.myUsedPct, 5, `${tag} must never reuse consumed steps`);
      assert.equal(fh.unattributedUsedPct, 5);
      assertConserved(fh, tag);
    }

    // C. Delayed-delivery snapshot in `update` branch (sampled +30s, processed +34s > +31s expiry) settles to other
    const tDel = env.makeTracker({ trackerFile: path.join(env.tmpDir, 'delay.json') });
    const tStart = base + 20 * 60_000;
    env.obs(tDel, { fetchedAtMs: tStart, gem5h: 1.0, gemWk: 1.0, email: 'delay@example.com' }, tStart);
    env.obs(tDel, { fetchedAtMs: tStart + 1_000, gem5h: 0.95, gemWk: 0.95, email: 'delay@example.com' }, tStart + 1_000);
    env.insertStep(tStart + 500, 'gemini-3-pro', 200_000, 10_000, { convId: 'delay-late', stepIndex: 1 });
    const fhDelay = gemFh(env.obs(tDel, { fetchedAtMs: tStart + 30_000, gem5h: 0.95, gemWk: 0.95, email: 'delay@example.com' }, tStart + 34_000));
    assert.equal(fhDelay.myUsedPct, 0);
    assert.equal(fhDelay.otherUsedPct, 5);
    assert.equal(fhDelay.unattributedUsedPct, 0);
    assertConserved(fhDelay, 'delayed-update-expiry');

    // Helper: calibrate 2x solo 1% steps ($0.30 -> ~3.3333 pct/$)
    const setupCalibrated = (name, offsetMin) => {
      const file = path.join(env.tmpDir, `${name}.json`);
      const tr = env.makeTracker({ trackerFile: file });
      const email = `${name}@example.com`;
      let t = base + offsetMin * 60_000, fh;
      env.obs(tr, { fetchedAtMs: t, gem5h: 1.0, gemWk: 1.0, email });
      for (let i = 1; i <= 2; i += 1) {
        env.insertStep(t + 5_000, 'gemini-3-pro', 150_000, 0, { convId: `${name}-solo`, stepIndex: i });
        fh = gemFh(env.obs(tr, { fetchedAtMs: (t += 20_000), gem5h: 1.0 - i * 0.01, gemWk: 1.0 - i * 0.01, email }));
      }
      assert.ok(fh.pctPerUsd > 3.0 && fh.pctPerUsd < 3.6);
      return { file, tr, email, t, baseRate: fh.pctPerUsd };
    };

    // D. Small concurrency: 3x (1% + 0.3%) and 3x (1% + 0.06%) cap strictly at expected 5.0%
    for (const [name, offsetMin, drop, expectedUnattr] of [
      ['smallcal', 30, 0.013, 0.9],
      ['tinycal', 40, 0.0106, 0.2],
    ]) {
      const ctx = setupCalibrated(name, offsetMin);
      let t = ctx.t, rem = 0.98, fh;
      for (let i = 1; i <= 3; i += 1) {
        env.insertStep(t + 5_000, 'gemini-3-pro', 150_000, 0, { convId: `${name}-conc`, stepIndex: i });
        rem = r4(rem - drop);
        fh = gemFh(env.obs(ctx.tr, { fetchedAtMs: (t += 20_000), gem5h: rem, gemWk: rem, email: ctx.email }));
      }
      assert.equal(fh.pctPerUsd, ctx.baseRate);
      assert.equal(fh.myUsedPct, 5);
      assert.equal(fh.unattributedUsedPct, expectedUnattr);
      assertConserved(fh, name);
    }

    // E (Round 7): Late-reconciled 3x (1.06%) after 30s grace expiry retains 0.18% as unattributed (NOT otherUsedPct)
    const late = setupCalibrated('late006', 50);
    let tl = late.t, remLate = 0.98;
    for (let i = 1; i <= 3; i += 1) {
      const dropTs = tl + 20_000;
      remLate = r4(remLate - 0.0106);
      env.obs(late.tr, { fetchedAtMs: dropTs, gem5h: remLate, gemWk: remLate, email: late.email }, dropTs);
      env.insertStep(dropTs - 2_000, 'gemini-3-pro', 150_000, 0, { convId: 'lc-late', stepIndex: i });
      env.obs(late.tr, { fetchedAtMs: dropTs, gem5h: remLate, gemWk: remLate, email: late.email }, dropTs + 5_000);
      tl = dropTs;
    }
    const fhLate = gemFh(env.obs(late.tr, { fetchedAtMs: tl, gem5h: remLate, gemWk: remLate, email: late.email }, tl + 40_000));
    await late.tr.flush();
    assert.equal(fhLate.pctPerUsd, late.baseRate);
    assert.equal(fhLate.myUsedPct, 5);
    assert.equal(fhLate.otherUsedPct, 0);
    assert.equal(fhLate.unattributedUsedPct, 0.2);
    assertConserved(fhLate, 'late-reconcile-excess-expiry');
    const lateWin = JSON.parse(fs.readFileSync(late.file, 'utf8')).accounts[normalizeAccountId(late.email)].groups.gemini.fiveHour;
    assert.equal(lateWin.otherUsedPct, 0);
    assert.equal(lateWin.unattributedUsedPct, 0.18);
    assert.equal(lateWin.unsettledDrops.length, 0);
  } finally {
    await env.cleanup();
  }
});

test('review fixes: opt-in zero-disk/zero-scan when disabled, prefetched SQLite reuse, upward recalibration, unsettled overflow eviction, and frontend closePools/disabled-when-anonymous', async () => {
  const env = createTestEnv('agy-family-review-fixes-', Date.UTC(2026, 11, 8, 16, 0, 0));
  try {
    const { queryQuotaPoolBurnStats, queryQuotaLocalWorkBySpecs } = await import('../sidecars/agy_monitor/backend/telemetry.mjs');
    let t = env.baseMs;

    // 1. onlyTrackWhenBudgetEnabled: disabled account performs zero SQLite scans and creates no files
    let optInQueries = 0;
    const optInFile = path.join(env.tmpDir, 'opt_in_only.json');
    const optInTr = env.makeTracker({
      trackerFile: optInFile,
      onlyTrackWhenBudgetEnabled: true,
      now: () => t,
      queryLocalWorkFn: (p, specs, nowMs, opts) => { optInQueries += 1; return queryQuotaLocalWorkBySpecs(p, specs, nowMs, opts); },
    });
    const outDisabled = env.obs(optInTr, { fetchedAtMs: t, gem5h: 0.9, gemWk: 0.9, email: 'optin@example.com' });
    await optInTr.flush();
    assert.equal(outDisabled.familyQuota.identityReady, true);
    assert.equal(outDisabled.familyQuota.budget.enabled, false);
    assert.equal(optInQueries, 0, 'Disabled opt-in tracker must not scan SQLite');
    assert.equal(fs.existsSync(optInFile), false, 'Disabled opt-in tracker must not create tracker file');
    assert.equal(fs.existsSync(`${optInFile}.lockdb`), false, 'Disabled opt-in tracker must not create lockdb');

    // Enabling budget immediately persists and tracks subsequent drops
    const optInKey = outDisabled.familyQuota.accountKey;
    await optInTr.updateBudget({ enabled: true, memberCount: 4, fiveHourCapPct: 25, weeklyCapPct: 25 }, { accountKey: optInKey });
    assert.equal(fs.existsSync(optInFile), true);
    env.obs(optInTr, { fetchedAtMs: (t += 10_000), gem5h: 0.9, gemWk: 0.9, email: 'optin@example.com' });
    env.insertStep(t + 2_000, 'gemini-3-pro', 150_000, 0, { convId: 'optin-1', stepIndex: 1 });
    const outEnabled = env.obs(optInTr, { fetchedAtMs: (t += 10_000), gem5h: 0.88, gemWk: 0.88, email: 'optin@example.com' });
    assert.equal(gemFh(outEnabled).myUsedPct, 2);

    // 2. Single-pass prefetched step rows avoid reopening SQLite
    const burn = queryQuotaPoolBurnStats(env.dbPath, t, { includeStepRows: true });
    assert.equal(burn.dbOk, true);
    const missingDb = path.join(env.tmpDir, 'nonexistent_cache.db');
    const prefetchedWork = queryQuotaLocalWorkBySpecs(
      missingDb,
      [{ key: 'gemini:fiveHour', sinceMs: t - 30_000, pendingSinceMs: t - 30_000, reconcileSinceMs: 0, includePools: ['gemini_standard'] }],
      t,
      { prefetched: burn },
    );
    assert.equal(prefetchedWork['gemini:fiveHour'].dbOk, true);
    assert.equal(prefetchedWork['gemini:fiveHour'].calls, 1);
    assert.ok(prefetchedWork['gemini:fiveHour'].costUsd > 0.25);

    // 3. Upward recalibration breaks one-way downward ratchet after 4 consistent variable-size solo drops
    let tu = env.baseMs + 30 * 60_000;
    const upTr = env.makeTracker({ trackerFile: path.join(env.tmpDir, 'upward_recal.json'), now: () => tu });
    env.obs(upTr, { fetchedAtMs: tu, gem5h: 1.0, gemWk: 1.0, email: 'up@example.com' });
    let remUp = 1.0;
    for (let i = 1; i <= 2; i += 1) {
      env.insertStep(tu + 5_000, 'gemini-3-pro', 150_000, 0, { convId: 'up-base', stepIndex: i });
      remUp = r4(remUp - 0.01);
      env.obs(upTr, { fetchedAtMs: (tu += 20_000), gem5h: remUp, gemWk: remUp, email: 'up@example.com' });
    }
    let fhUp = null;
    for (const [idx, inTok, drop] of [[1, 100_000, 0.01], [2, 200_000, 0.02], [3, 120_000, 0.012], [4, 240_000, 0.024]]) {
      env.insertStep(tu + 5_000, 'gemini-3-pro', inTok, 0, { convId: 'up-shift', stepIndex: idx });
      remUp = r4(remUp - drop);
      fhUp = gemFh(env.obs(upTr, { fetchedAtMs: (tu += 20_000), gem5h: remUp, gemWk: remUp, email: 'up@example.com' }));
    }
    assert.ok(fhUp.pctPerUsd > 4.5 && fhUp.pctPerUsd < 5.5, `Expected upward recalibration near 5.0; got ${fhUp.pctPerUsd}`);
    const unattrBefore = fhUp.unattributedUsedPct;
    const myBefore = fhUp.myUsedPct;
    env.insertStep(tu + 5_000, 'gemini-3-pro', 150_000, 0, { convId: 'up-shift', stepIndex: 5 });
    remUp = r4(remUp - 0.015);
    const fhAfterUp = gemFh(env.obs(upTr, { fetchedAtMs: (tu += 20_000), gem5h: remUp, gemWk: remUp, email: 'up@example.com' }));
    assert.equal(fhAfterUp.unattributedUsedPct, unattrBefore);
    assert.equal(r4(fhAfterUp.myUsedPct - myBefore), 1.5);
    assertConserved(fhAfterUp, 'upward-recal-after');

    // 4. Overflowing unsettledDrops (> 6 within grace window) settles evicted drops to otherUsedPct
    let to = env.baseMs + 60 * 60_000;
    const ovTr = env.makeTracker({ trackerFile: path.join(env.tmpDir, 'overflow.json'), now: () => to });
    env.obs(ovTr, { fetchedAtMs: to, gem5h: 1.0, gemWk: 1.0, email: 'ov@example.com' });
    let fhOv = null;
    for (let i = 1; i <= 8; i += 1) {
      to += 2_000;
      fhOv = gemFh(env.obs(ovTr, { fetchedAtMs: to, gem5h: r4(1.0 - i * 0.01), gemWk: r4(1.0 - i * 0.01), email: 'ov@example.com' }));
    }
    assert.equal(fhOv.otherUsedPct, 2, 'First 2 evicted unsettled drops must settle to otherUsedPct');
    assert.equal(fhOv.unattributedUsedPct, 6);
    assertConserved(fhOv, 'unsettled-overflow-eviction');

    // 5. Frontend: closePools() closes popover and identityReady=false disables editor buttons
    const { document: origDoc, window: origWin, requestAnimationFrame: origRaf } = globalThis;
    try {
      const body = makeMockEl('body');
      const ids = ['quotaFooterBar', 'quotaCardsStrip', 'quotaPoolsToggleBtn', 'quotaPoolsPopover', 'quotaPoolsGrid', 'quotaPoolsCloseBtn', 'quotaFamilyCfgBtn', 'quotaFamilySummary', 'quotaFamilyEditor'];
      const els = Object.fromEntries(ids.map((id) => [id, makeMockEl(id.endsWith('Btn') ? 'button' : 'div', id)]));
      els.quotaPoolsPopover.hidden = true;
      els.quotaFamilyEditor.hidden = true;
      for (const k of ['quotaFamilyCfgBtn', 'quotaPoolsCloseBtn', 'quotaFamilySummary', 'quotaFamilyEditor', 'quotaPoolsGrid']) els.quotaPoolsPopover.appendChild(els[k]);
      for (const k of ['quotaCardsStrip', 'quotaPoolsToggleBtn', 'quotaPoolsPopover']) els.quotaFooterBar.appendChild(els[k]);
      body.appendChild(els.quotaFooterBar);

      globalThis.document = {
        body, activeElement: els.quotaPoolsToggleBtn, visibilityState: 'visible',
        documentElement: { clientWidth: 480, clientHeight: 640 },
        getElementById: (id) => els[id] || null, querySelector: () => null,
        createElement: (tag) => makeMockEl(tag), createElementNS: (_ns, tag) => makeMockEl(tag),
        createTextNode: (text) => ({ tagName: '#TEXT', textContent: String(text), children: [] }),
        addEventListener: () => {}, removeEventListener: () => {},
      };
      globalThis.window = { innerWidth: 480, innerHeight: 640, addEventListener: () => {}, removeEventListener: () => {} };
      globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };

      let postHits = 0;
      const sampleSummary = makeQuotaSummary({ fetchedAtMs: t, gem5h: 0.9, gemWk: 0.9, reset5hMs: env.reset5h, resetWkMs: env.resetWk, email: '' });
      const cards = createQuotaCards({
        apiFetch: async (url) => {
          if (url.startsWith('/api/quota/family-')) { postHits += 1; return { ok: false, status: 400, json: async () => ({ errorCode: 'missing_account' }) }; }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              source: 'official_statusline',
              fetchedAtMs: t,
              groups: sampleSummary.groups,
              detailedPools: buildDetailedQuotaPools(sampleSummary, null).detailedPools,
              familyQuota: { accountKey: '', identityReady: false, budget: { ...DEFAULT_FAMILY_BUDGET }, overallBudgetStatus: 'ok', maxBudgetRatioPct: 0 },
            }),
          };
        },
        t: createTranslator('zh-CN'),
        deferStart: true,
      });

      await cards.refresh({ force: false });
      els.quotaPoolsToggleBtn.dispatch('click');
      assert.equal(els.quotaPoolsPopover.hidden, false);
      els.quotaFamilyCfgBtn.dispatch('click');
      const controls = els.quotaFamilyEditor.querySelectorAll();
      assert.ok(controls.length > 0);
      assert.ok(controls.every((el) => el.disabled === true), 'All editor controls must be disabled when identityReady=false');
      controls.find((el) => el.getAttribute?.('data-focus-key') === 'toggle-enabled')?.dispatch('click');
      await sleep(15);
      assert.equal(postHits, 0, 'Disabled controls must not issue POST requests');

      cards.closePools();
      assert.equal(els.quotaPoolsPopover.hidden, true, 'closePools() must close portaled popover on tab switch');
      cards.destroy();
    } finally {
      globalThis.document = origDoc;
      globalThis.window = origWin;
      globalThis.requestAnimationFrame = origRaf;
    }
  } finally {
    await env.cleanup();
  }
});
