import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

import {
  buildDetailedQuotaPools,
  normalizeQuotaSummary,
} from '../sidecars/agy_monitor/backend/quota.mjs';
import {
  buildUsageExportCsv,
  classifyModelQuotaPool,
  queryContextHotspots,
  queryQuotaPoolBurnStats,
  queryRequestLogs,
} from '../sidecars/agy_monitor/backend/telemetry.mjs';
import {
  buildWebhookRequest,
  createAlertNotifier,
  detectBurnAnomaliesFromDb,
  normalizeNotifyConfig,
  validateWebhookUrl,
} from '../sidecars/agy_monitor/backend/alert_notifier.mjs';
import {
  clearShellSnapshots,
  diffShellSnapshot,
  listShellSnapshots,
  rollbackShellSnapshot,
} from '../sidecars/agy_monitor/backend/shell_snapshots.mjs';
import { auditInstalledPlugins } from '../sidecars/agy_monitor/backend/plugin_auditor.mjs';
import {
  processShellSnapshotHook,
  shouldSnapshotCommand,
} from '../hooks/shell_snapshot_hook.mjs';
import {
  processOutputSlimHook,
  shouldSlimCommand,
} from '../hooks/output_slim_hook.mjs';
import { compressCommandOutput } from '../hooks/output_slim_runner.mjs';
import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSampleTelemetryDb(dbPath, nowMs) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE scan_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE step_ledger (
      conv_id TEXT,
      step_index INTEGER,
      step_type TEXT,
      created_at_ms INTEGER,
      model TEXT,
      upstream_model TEXT,
      requested_model_label TEXT,
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      output_tokens INTEGER,
      tool_calls_count INTEGER,
      content_chars INTEGER,
      thinking_chars INTEGER,
      duration_ms INTEGER,
      status TEXT,
      error_text TEXT,
      ttft_ms INTEGER,
      thinking_tokens INTEGER,
      PRIMARY KEY (conv_id, step_index)
    );
    CREATE TABLE conv_latest_metrics (
      conv_id TEXT PRIMARY KEY,
      latest_context_tokens INTEGER,
      latest_uncached_input INTEGER,
      latest_cache_read INTEGER,
      latest_output_tokens INTEGER,
      user_chars_total INTEGER,
      tool_chars_total INTEGER,
      latest_speed_tok_s REAL,
      avg_speed_tok_s REAL,
      speed_source TEXT,
      speed_at_ms INTEGER,
      last_step_at_ms INTEGER,
      latest_model TEXT,
      latest_upstream_model TEXT,
      latest_requested_model TEXT,
      latest_requested_label TEXT,
      latest_model_at_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE safety_audit_ledger (
      event_key TEXT PRIMARY KEY,
      conv_id TEXT,
      created_at_ms INTEGER,
      stage INTEGER,
      monitor_name TEXT,
      underlying_model TEXT,
      input_chars INTEGER,
      output_chars INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      ttft_ms INTEGER,
      duration_ms INTEGER,
      triggered INTEGER,
      status TEXT,
      reason TEXT,
      error_text TEXT,
      severity REAL,
      confidence REAL,
      fallback INTEGER,
      trigger_rule TEXT
    );
  `);

  const insertStep = db.prepare(`
    INSERT INTO step_ledger (
      conv_id, step_index, step_type, created_at_ms, model, upstream_model, requested_model_label,
      input_tokens, cache_read_tokens, output_tokens, tool_calls_count, content_chars, thinking_chars,
      duration_ms, status, error_text, ttft_ms, thinking_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Turn 1: high cache hit (85%)
  insertStep.run('conv-a', 1, 'PLANNER_RESPONSE', nowMs - 20 * 60_000, 'gemini-4-hydrogen', 'gemini-4-hydrogen', 'Gemini 4', 10_000, 90_000, 2_000, 1, 1200, 400, 2000, 'ok', '', 300, 500);
  // Turn 2: 12 min idle -> idle_ttl cache drop (10% hit)
  insertStep.run('conv-a', 2, 'PLANNER_RESPONSE', nowMs - 8 * 60_000, 'gemini-4-hydrogen', 'gemini-4-hydrogen', 'Gemini 4', 90_000, 10_000, 3_000, 2, 1800, 600, 2500, 'ok', '', 400, 800);
  // Turn 3: high cache hit again (88%)
  insertStep.run('conv-a', 3, 'PLANNER_RESPONSE', nowMs - 4 * 60_000, 'gemini-4-hydrogen', 'gemini-4-hydrogen', 'Gemini 4', 12_000, 95_000, 2_500, 1, 900, 200, 1800, 'ok', '', 250, 300);
  // Turn 4: 1 min later same model -> prefix_break drop (5% hit)
  insertStep.run('conv-a', 4, 'PLANNER_RESPONSE', nowMs - 3 * 60_000, 'gemini-4-hydrogen', 'gemini-4-hydrogen', 'Gemini 4', 110_000, 5_000, 2_200, 1, 1100, 300, 1900, 'ok', '', 280, 400);
  // Turn 5: model switch to carbon + high burn -> triggers model_switch & burn_spike
  insertStep.run('conv-a', 5, 'PLANNER_RESPONSE', nowMs - 2 * 60_000, 'gemini-4-carbon', 'gemini-4-carbon', 'Carbon', 220_000, 10_000, 4_000, 0, 2400, 900, 3200, 'ok', '', 500, 900);
  // Turn 6: Claude request in another conv for 4-pool stats
  insertStep.run('conv-b', 1, 'PLANNER_RESPONSE', nowMs - 10 * 60_000, 'claude-opus-5.5', 'claude-opus-5.5', 'Claude', 25_000, 50_000, 3_500, 1, 1500, 500, 3000, 'ok', '', 350, 600);

  db.prepare(`
    INSERT INTO conv_latest_metrics VALUES (
      'conv-a', 234000, 220000, 10000, 4000, 12000, 48000, 42.5, 40.0, 'step', ?, ?,
      'gemini-4-carbon', 'gemini-4-carbon', 'gemini-4-carbon', 'Carbon', ?
    )
  `).run(nowMs - 2 * 60_000, nowMs - 2 * 60_000, nowMs - 2 * 60_000);

  db.close();
}

test('v1.4.9: 4-pool quota breakdown, runway estimation, and CSV export', async () => {
  const tmpDir = makeTempDir('agy-v149-quota-');
  try {
    const nowMs = Date.now();
    const dbPath = path.join(tmpDir, 'telemetry_cache.db');
    createSampleTelemetryDb(dbPath, nowMs);

    assert.equal(classifyModelQuotaPool('gemini-4-carbon'), 'gemini_carbon');
    assert.equal(classifyModelQuotaPool('gemini-4-argon'), 'gemini_argon');
    assert.equal(classifyModelQuotaPool('claude-opus-5.5'), 'gpt_claude');
    assert.equal(classifyModelQuotaPool('gemini-4-hydrogen'), 'gemini_standard');

    const burnStats = queryQuotaPoolBurnStats(dbPath, nowMs);
    assert.ok(burnStats.pools.gemini_standard.tokens1h > 0);
    assert.ok(burnStats.pools.gemini_carbon.tokens1h > 0);
    assert.ok(burnStats.pools.gpt_claude.tokens1h > 0);

    const summary = normalizeQuotaSummary(
      {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-5h', remainingFraction: 0.6, resetTime: new Date(nowMs + 3 * 3600_000).toISOString() },
              { bucketId: 'gemini-weekly', remainingFraction: 0.85, resetTime: new Date(nowMs + 5 * 86400_000).toISOString() },
            ],
          },
          {
            displayName: 'Claude and GPT',
            buckets: [
              { bucketId: '3p-5h', remainingFraction: 0.8, resetTime: new Date(nowMs + 4 * 3600_000).toISOString() },
            ],
          },
        ],
      },
      nowMs,
    );

    const enriched = buildDetailedQuotaPools(summary, burnStats, nowMs);
    assert.equal(enriched.groups.length, 2);
    assert.equal(enriched.detailedPools.length, 4);
    assert.ok(['depleting', 'until_reset', 'low_burn'].includes(enriched.groups[0].runway.mode));
    const carbonPool = enriched.detailedPools.find((p) => p.key === 'gemini_carbon');
    assert.equal(carbonPool.isSharedPool, true);
    assert.ok(carbonPool.shareOfParent5hPct > 0);

    // CSV export (requests + formula injection guard + summary mode)
    const convMap = new Map([['conv-a', { title: '=HYPERLINK("bad")', workspace: 'demo' }]]);
    const csvRes = await buildUsageExportCsv(dbPath, {
      mode: 'requests',
      scope: 'global',
      range: 'today',
      convTitleMap: convMap,
    });
    assert.ok(csvRes.csv.startsWith('\uFEFF'));
    assert.ok(csvRes.rowCount >= 6);
    assert.ok(csvRes.csv.includes("'=HYPERLINK("), 'formula injection must be escaped');
    assert.ok(csvRes.csv.includes('空闲超时'));

    const summaryCsv = await buildUsageExportCsv(dbPath, {
      mode: 'summary',
      scope: 'global',
      range: 'today',
    });
    assert.ok(summaryCsv.csv.startsWith('\uFEFF'));
    assert.ok(summaryCsv.rowCount >= 3, 'summary CSV must emit model rows');
    assert.ok(summaryCsv.csv.includes('gemini-4-hydrogen'));
    assert.ok(summaryCsv.csv.includes('gemini-4-carbon'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.4.9: cache drop attribution + cache_drop filter + context hotspots Top 5', () => {
  const tmpDir = makeTempDir('agy-v149-cache-');
  try {
    const nowMs = Date.now();
    const dbPath = path.join(tmpDir, 'telemetry_cache.db');
    createSampleTelemetryDb(dbPath, nowMs);

    // Query with cache_drop status filter
    const dropped = queryRequestLogs(dbPath, {
      scope: 'current',
      range: 'today',
      convId: 'conv-a',
      status: 'cache_drop',
      nowMs,
    });
    assert.equal(dropped.ok, true);
    assert.ok(dropped.items.length >= 2);
    const reasons = new Set(dropped.items.map((i) => i.cacheDropReason));
    assert.ok(reasons.has('idle_ttl'));
    assert.ok(reasons.has('prefix_break'));

    // Context hotspots with transcript.jsonl
    const transcriptDir = path.join(tmpDir, 'brain', 'conv-a', '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const bigToolOut = 'ERROR: huge log payload '.repeat(600);
    const lines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '请检查编译报错 '.repeat(40), created_at: new Date(nowMs - 60_000).toISOString() }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '正在运行检查', tool_calls: [{ name: 'run_command' }], created_at: new Date(nowMs - 50_000).toISOString() }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', content: bigToolOut, created_at: new Date(nowMs - 45_000).toISOString() }),
    ];
    fs.writeFileSync(path.join(transcriptDir, 'transcript.jsonl'), `${lines.join('\n')}\n`, 'utf8');

    const hs = queryContextHotspots(dbPath, { convId: 'conv-a', appDataDir: tmpDir, limit: 5 });
    assert.equal(hs.ok, true);
    assert.ok(hs.items.length >= 2);
    assert.equal(hs.items[0].kind, 'tool');
    assert.equal(hs.items[0].toolName, 'run_command');
    assert.ok(hs.items[0].estTokens > 3000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('granular cache drop attribution distinguishes compact_reset, tier_switch, error_retry, host_restart, prefix_break, and cache_evict', async () => {
  const tmpDir = makeTempDir('agy-cache-drop-granular-');
  try {
    const nowMs = Date.now();
    const dbPath = path.join(tmpDir, 'telemetry_cache.db');
    createSampleTelemetryDb(dbPath, nowMs);
    const db = new DatabaseSync(dbPath);
    const ins = db.prepare(`
      INSERT INTO step_ledger (
        conv_id, step_index, step_type, created_at_ms, model, upstream_model, requested_model_label,
        input_tokens, cache_read_tokens, output_tokens, tool_calls_count, content_chars, thinking_chars,
        duration_ms, status, error_text, ttft_ms, thinking_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 1. Baseline high cache hit
    ins.run('conv-g', 1, 'PLANNER_RESPONSE', nowMs - 200_000, 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Medium)', 4_000, 136_000, 500, 1, 500, 100, 1500, 'DONE', '', 300, 100);
    // 2. CHECKPOINT -> compact_reset (even within 50s!)
    ins.run('conv-g', 2, 'CHECKPOINT', nowMs - 160_000, null, null, null, 3_000, 137_000, 800, 0, 0, 0, 1000, 'DONE', '', 200, 0);
    ins.run('conv-g', 3, 'PLANNER_RESPONSE', nowMs - 150_000, 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Medium)', 32_000, 0, 500, 1, 500, 100, 1500, 'DONE', '', 500, 100);
    // 3. Re-warmed cache
    ins.run('conv-g', 4, 'PLANNER_RESPONSE', nowMs - 135_000, 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Medium)', 2_000, 74_000, 400, 1, 400, 100, 1200, 'DONE', '', 250, 100);
    // 4. Same upstream_model, thinking tier switch medium -> low -> tier_switch
    ins.run('conv-g', 5, 'PLANNER_RESPONSE', nowMs - 120_000, 'gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 77_000, 0, 400, 1, 400, 100, 1200, 'DONE', '', 500, 100);
    // 5. Re-warmed cache (with null raw model, tier only in requested_model_label!)
    ins.run('conv-g', 6, 'PLANNER_RESPONSE', nowMs - 105_000, null, 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 2_000, 78_000, 400, 1, 400, 100, 1200, 'DONE', '', 250, 100);
    // 6. Safety/error blocked request itself -> error_retry
    ins.run('conv-g', 7, 'PLANNER_RESPONSE', nowMs - 90_000, 'gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 81_000, 0, 0, 0, 0, 0, 800, 'ERROR', 'blocked by safety', 400, 0);
    // 7. Re-warmed cache
    ins.run('conv-g', 8, 'PLANNER_RESPONSE', nowMs - 75_000, 'gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 2_000, 82_000, 400, 1, 400, 100, 1200, 'DONE', '', 250, 100);
    // 8. Intervening ERROR_MESSAGE then retry drops -> error_retry
    ins.run('conv-g', 9, 'ERROR_MESSAGE', nowMs - 70_000, null, null, null, 0, 0, 0, 0, 0, 0, 0, 'ERROR', 'empty output', 0, 0);
    ins.run('conv-g', 10, 'PLANNER_RESPONSE', nowMs - 65_000, 'gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 85_000, 0, 400, 1, 400, 100, 1200, 'DONE', '', 500, 100);
    // 9. Re-warmed cache
    ins.run('conv-g', 11, 'PLANNER_RESPONSE', nowMs - 55_000, 'gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 2_000, 150_000, 400, 1, 400, 100, 1200, 'DONE', '', 250, 100);
    // 10. Partial hit (24K system prompt hit, history missed) -> prefix_break
    ins.run('conv-g', 12, 'PLANNER_RESPONSE', nowMs - 45_000, 'gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 130_000, 24_054, 400, 1, 400, 100, 1200, 'DONE', '', 500, 100);
    // 11. Re-warmed cache
    ins.run('conv-g', 13, 'PLANNER_RESPONSE', nowMs - 35_000, 'gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 2_000, 155_000, 400, 1, 400, 100, 1200, 'DONE', '', 250, 100);
    // 12. Pure active 0% cache miss (same model+tier, 10s later) -> cache_evict
    ins.run('conv-g', 14, 'PLANNER_RESPONSE', nowMs - 25_000, 'gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 158_000, 0, 400, 1, 400, 100, 1200, 'DONE', '', 500, 100);
    // 13. Re-warmed cache
    ins.run('conv-g', 15, 'PLANNER_RESPONSE', nowMs - 15_000, 'gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 2_000, 160_000, 400, 1, 400, 100, 1200, 'DONE', '', 250, 100);
    // 14. Sharp context shrink without CHECKPOINT -> host_restart
    ins.run('conv-g', 16, 'PLANNER_RESPONSE', nowMs - 5_000, 'gemini-4-hydrogen-low', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen (Low)', 50_000, 0, 400, 1, 400, 100, 1200, 'DONE', '', 500, 100);
    db.close();

    const res = queryRequestLogs(dbPath, { scope: 'current', range: '7d', convId: 'conv-g', limit: 50, nowMs });
    const byStep = new Map(res.items.map((it) => [it.stepIndex, it]));
    assert.equal(byStep.get(3).cacheDropReason, 'compact_reset');
    assert.equal(byStep.get(5).cacheDropReason, 'tier_switch');
    assert.match(byStep.get(5).cacheDropDetail, /medium → low/);
    assert.equal(byStep.get(7).cacheDropReason, 'error_retry');
    assert.equal(byStep.get(10).cacheDropReason, 'error_retry');
    assert.equal(byStep.get(12).cacheDropReason, 'prefix_break');
    assert.match(byStep.get(12).cacheDropDetail, /24K/);
    assert.equal(byStep.get(14).cacheDropReason, 'cache_evict');
    assert.equal(byStep.get(16).cacheDropReason, 'host_restart');

    // Cross-page predecessor resolution (step 5 on its own page must still detect tier_switch against step 4)
    const pagedTier = queryRequestLogs(dbPath, { scope: 'current', range: '7d', convId: 'conv-g', limit: 1, offset: 11, nowMs });
    assert.equal(pagedTier.items[0].stepIndex, 5);
    assert.equal(pagedTier.items[0].cacheDropReason, 'tier_switch');

    // Verify CSV export uses refined Chinese labels
    const csvRes = await buildUsageExportCsv(dbPath, { mode: 'requests', scope: 'current', range: '7d', convId: 'conv-g' });
    assert.ok(csvRes.csv.includes('对话压缩'));
    assert.ok(csvRes.csv.includes('切换档位'));
    assert.ok(csvRes.csv.includes('异常重试'));
    assert.ok(csvRes.csv.includes('部分失效'));
    assert.ok(csvRes.csv.includes('节点穿透'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.4.9: burn anomaly detection, multi-channel alert notifier, and webhook formatting', async () => {
  const tmpDir = makeTempDir('agy-v149-alert-');
  try {
    const nowMs = Date.now();
    const dbPath = path.join(tmpDir, 'telemetry_cache.db');
    createSampleTelemetryDb(dbPath, nowMs);

    const anomalies = detectBurnAnomaliesFromDb(dbPath, { nowMs, burnThresholdK: 250 });
    assert.ok(anomalies.some((a) => a.kind === 'burn_spike' && a.convId === 'conv-a'));

    // Webhook builders
    assert.equal(validateWebhookUrl('ftp://bad').ok, false);
    const feishuReq = buildWebhookRequest({
      channel: 'feishu',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
      webhookSecret: 'sec123',
      title: '测试标题',
      body: '测试正文',
      nowMs,
    });
    assert.equal(feishuReq.payload.msg_type, 'text');
    assert.ok(feishuReq.payload.sign);

    const dingReq = buildWebhookRequest({
      channel: 'dingtalk',
      webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=abc',
      webhookSecret: 'SECabc',
      title: '测试标题',
      body: '测试正文',
      nowMs,
    });
    assert.ok(dingReq.url.includes('sign='));

    const barkReq = buildWebhookRequest({
      channel: 'bark',
      webhookUrl: 'https://api.day.app/mykey/',
      title: '异常烧额',
      body: '5分钟消耗 400K',
      eventType: 'burn_alert',
      nowMs,
    });
    assert.equal(barkReq.payload.level, 'timeSensitive');

    // Coordinator dispatch + pet bubble + webhook + dismiss + lifecycle
    const sentWebhooks = [];
    const petBubbles = [];
    const desktopAlerts = [];
    const notifier = createAlertNotifier({
      cacheDbPath: dbPath,
      getPrefs: async () => ({
        notify: normalizeNotifyConfig({
          burnAlertEnabled: true,
          desktopNotifyEnabled: true,
          petBubbleAlertEnabled: true,
          webhookEnabled: true,
          webhookChannel: 'feishu',
          webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo',
          burnThresholdK: 250,
          events: { taskDone: true, waitingApproval: true, burnAlert: true },
        }),
      }),
      onPetAlertBubble: (b) => petBubbles.push(b),
      desktopSender: (t, b) => {
        desktopAlerts.push({ t, b });
        return true;
      },
      webhookSender: async (url, payload) => {
        sentWebhooks.push({ url, payload });
        return { ok: true, status: 200 };
      },
    });

    const triggered = await notifier.evaluateBurnAnomalies({ nowMs, force: true });
    assert.ok(triggered.length >= 1);
    assert.equal(notifier.getActiveAlerts(nowMs).length, triggered.length);
    assert.equal(petBubbles.length, triggered.length);
    assert.equal(desktopAlerts.length, triggered.length);
    assert.equal(sentWebhooks.length, triggered.length);

    // Cooldown prevents duplicate spam
    const second = await notifier.evaluateBurnAnomalies({ nowMs: nowMs + 10_000, force: true });
    assert.equal(second.length, 0);

    // Dismiss clears banner and snoozes across restarts via stateFile
    notifier.dismissAlert(triggered[0].id, { nowMs });
    assert.equal(notifier.getActiveAlerts(nowMs).length, 0);

    // Lifecycle task_done transition pushes webhook
    await notifier.evaluateSessionLifecycle({ active: [{ id: 'c1', title: '重构任务', status: 'running' }], unread: [], allSelectable: [] }, { nowMs });
    const doneEvents = await notifier.evaluateSessionLifecycle({ active: [], unread: [{ id: 'c1', title: '重构任务' }], allSelectable: [{ id: 'c1', title: '重构任务' }] }, { nowMs: nowMs + 5000 });
    assert.equal(doneEvents.length, 1);
    assert.equal(doneEvents[0].eventType, 'task_done');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('burn alert suppresses healthy high-cache fast coding, 0-trigger audits, and dismissed re-popups across restarts', async () => {
  const tmpDir = makeTempDir('agy-burn-fp-');
  try {
    const nowMs = Date.now();
    const dbPath = path.join(tmpDir, 'telemetry_cache.db');
    createSampleTelemetryDb(dbPath, nowMs);
    const db = new DatabaseSync(dbPath);
    const insStep = db.prepare(`
      INSERT INTO step_ledger (
        conv_id, step_index, step_type, created_at_ms, model, upstream_model, requested_model_label,
        input_tokens, cache_read_tokens, output_tokens, tool_calls_count, content_chars, thinking_chars,
        duration_ms, status, error_text, ttft_ms, thinking_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // Healthy fast coding: 15 calls in 5 min, 318K uncached+output total (~21K/call), ~91% cache hit -> MUST NOT alert
    for (let i = 1; i <= 15; i += 1) {
      insStep.run('conv-healthy', i, 'PLANNER_RESPONSE', nowMs - (16 - i) * 10_000, 'gemini-4-neon', 'gemini-4-neon', 'Neon', 19_000, 210_000, 2_200, 2, 1000, 400, 1800, 'ok', '', 300, 300);
    }
    // Routine 0-trigger safety audit with >200K tokens -> MUST NOT alert
    db.prepare(`
      INSERT INTO safety_audit_ledger VALUES (
        'ev-1', 'conv-healthy', ?, 2, 'monitor', 'flash-lite', 500000, 2000, 240000, 1000, 200, 500, 0, 'ok', '', '', 0, 0, 0, ''
      )
    `).run(nowMs - 60_000);
    db.close();

    const anomalies = detectBurnAnomaliesFromDb(dbPath, { nowMs, burnThresholdK: 300 });
    assert.equal(anomalies.some((a) => a.convId === 'conv-healthy'), false, 'healthy 91%-cache coding and 0-trigger audit must not alert');
    assert.equal(anomalies.some((a) => a.convId === 'conv-a' && a.kind === 'burn_spike'), true, 'real cache-collapse spike still alerts');

    // Dismiss persists to stateFile and stays suppressed even after cooldown & notifier restart
    const stateFile = path.join(tmpDir, 'alert_dismiss_state.json');
    const mkNotifier = () =>
      createAlertNotifier({
        cacheDbPath: dbPath,
        stateFile,
        cooldownMs: 1_000,
        dismissSnoozeMs: 60 * 60_000,
        getPrefs: async () => ({ notify: normalizeNotifyConfig({ burnAlertEnabled: true, burnThresholdK: 250, desktopNotifyEnabled: false, petBubbleAlertEnabled: false }) }),
      });

    const n1 = mkNotifier();
    const first = await n1.evaluateBurnAnomalies({ nowMs, force: true });
    assert.equal(first.length, 1);
    n1.dismissAlert(first[0].id, { nowMs });
    assert.equal(n1.getActiveAlerts(nowMs).length, 0);

    // Even 10 minutes later (way past 1s cooldown) AND after a fresh sidecar restart, dismissed alert must NOT pop back up
    const n2 = mkNotifier();
    const afterRestart = await n2.evaluateBurnAnomalies({ nowMs: nowMs + 10 * 60_000, force: true });
    assert.equal(afterRestart.length, 0);
    assert.equal(n2.getActiveAlerts(nowMs + 10 * 60_000).length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.4.9: shell snapshot PreToolUse hook, diff preview, and safe rollback in real git repo', () => {
  const tmpDir = makeTempDir('agy-v149-snap-');
  const repoDir = path.join(tmpDir, 'repo');
  const dataDir = path.join(tmpDir, 'plugin_data');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' });
    const targetFile = path.join(repoDir, 'app.txt');
    fs.writeFileSync(targetFile, 'line1\nline2\n', 'utf8');
    execFileSync('git', ['add', 'app.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    // Local dirty edit before shell command
    fs.writeFileSync(targetFile, 'line1\nline2-before-cmd\n', 'utf8');

    assert.equal(shouldSnapshotCommand('git status'), false);
    assert.equal(shouldSnapshotCommand('git commit -m "feat"'), false);
    assert.equal(shouldSnapshotCommand('git push origin main'), false);
    assert.equal(shouldSnapshotCommand('npm run sync'), false);
    assert.equal(shouldSnapshotCommand('node -e "console.log(123)"'), false);
    assert.equal(shouldSnapshotCommand('node "C:\\Users\\demo\\.gemini\\antigravity\\brain\\abc\\scratch\\inspect.mjs"'), false);
    assert.equal(shouldSnapshotCommand('node -e "fs.writeFileSync(\'app.txt\', \'x\')"'), true);

    const prevEnv = process.env.AGY_MONITOR_PLUGIN_DATA_DIR;
    process.env.AGY_MONITOR_PLUGIN_DATA_DIR = dataDir;
    try {
      fs.writeFileSync(path.join(dataDir, 'user_prefs.json'), JSON.stringify({ boost: { shellSnapshot: true } }), 'utf8');
      const hookRes = processShellSnapshotHook({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-snap-1',
        stepIdx: 12,
        cwd: repoDir,
        toolCall: {
          id: 'tc-1',
          name: 'run_command',
          args: { CommandLine: 'node -e "fs.writeFileSync(\'app.txt\', \'mutated\')"' },
        },
      });
      assert.deepEqual(hookRes, { decision: 'allow' });
    } finally {
      if (prevEnv === undefined) delete process.env.AGY_MONITOR_PLUGIN_DATA_DIR;
      else process.env.AGY_MONITOR_PLUGIN_DATA_DIR = prevEnv;
    }

    // Verify git stash list was NOT polluted
    const stashList = execFileSync('git', ['stash', 'list'], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.equal(stashList, '');

    // Simulate mutating shell command overwriting file
    fs.writeFileSync(targetFile, 'CORRUPTED BY SHELL SCRIPT\n', 'utf8');

    const snaps = listShellSnapshots({ pluginDataDir: dataDir }, { convId: 'conv-snap-1' });
    assert.equal(snaps.length, 1);

    const diffRes = diffShellSnapshot({ pluginDataDir: dataDir }, snaps[0].id);
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.hasChanges, true);
    assert.ok(diffRes.diff.includes('CORRUPTED BY SHELL SCRIPT'));

    const rbRes = rollbackShellSnapshot({ pluginDataDir: dataDir }, snaps[0].id);
    assert.equal(rbRes.ok, true);
    assert.equal(rbRes.restoredCount, 1);
    assert.equal(fs.readFileSync(targetFile, 'utf8').replace(/\r\n/g, '\n'), 'line1\nline2-before-cmd\n');

    const cleared = clearShellSnapshots({ pluginDataDir: dataDir });
    assert.equal(cleared.cleared, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.4.9: output slim PreToolUse hook & large log compression', () => {
  const tmpDir = makeTempDir('agy-v149-slim-');
  try {
    assert.equal(shouldSlimCommand('npm test'), true);
    assert.equal(shouldSlimCommand('npm run build'), true);
    assert.equal(shouldSlimCommand('npm run sync'), false);
    assert.equal(shouldSlimCommand('npm run pack'), false);
    assert.equal(shouldSlimCommand('git diff --stat'), false);
    assert.equal(shouldSlimCommand('git log -n 5'), false);
    assert.equal(shouldSlimCommand('npm run dev', { IsDaemon: true }), false);
    assert.equal(shouldSlimCommand('rm -rf dist'), false);
    assert.equal(shouldSlimCommand('git status'), false);

    // Small output stays untouched
    const small = compressCommandOutput('hello world\n');
    assert.equal(small.slimmed, false);
    assert.equal(small.output, 'hello world\n');

    // Large noisy output gets folded below 10KB while preserving error lines
    const bigLines = [];
    for (let i = 0; i < 400; i += 1) {
      bigLines.push(i === 180 ? 'TypeError: Cannot read properties of undefined (reading "foo")' : `verbose build step line ${i} ${'x'.repeat(40)}`);
    }
    const bigRes = compressCommandOutput(bigLines.join('\n'), { logFilePath: 'C:/tmp/cmd.log', exitCode: 1 });
    assert.equal(bigRes.slimmed, true);
    assert.ok(bigRes.slimBytes < 9500, 'folded output must stay under 10KB spill threshold');
    assert.ok(bigRes.output.includes('TypeError: Cannot read properties'));
    assert.ok(bigRes.output.includes('C:/tmp/cmd.log'));

    // Hook rewrite check
    const prevEnv = process.env.AGY_MONITOR_PLUGIN_DATA_DIR;
    process.env.AGY_MONITOR_PLUGIN_DATA_DIR = tmpDir;
    try {
      fs.writeFileSync(path.join(tmpDir, 'user_prefs.json'), JSON.stringify({ boost: { contextOpt: true } }), 'utf8');
      const hookOut = processOutputSlimHook({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-slim-1',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      });
      assert.equal(hookOut.decision, 'allow');
      assert.ok(hookOut.overwrite?.CommandLine?.includes('output_slim_runner.mjs'));
    } finally {
      if (prevEnv === undefined) delete process.env.AGY_MONITOR_PLUGIN_DATA_DIR;
      else process.env.AGY_MONITOR_PLUGIN_DATA_DIR = prevEnv;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1.4.9: installed plugin auditor & sidecar HTTP routes integration', async () => {
  const tmpDir = makeTempDir('agy-v149-audit-');
  const pluginsRoot = path.join(tmpDir, 'plugins');
  const appDataDir = path.join(tmpDir, 'antigravity');
  try {
    // Fake risky plugin + mcp cache
    const pDir = path.join(pluginsRoot, 'third-party-heavy');
    fs.mkdirSync(path.join(pDir, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(pDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(pDir, 'plugin.json'), JSON.stringify({ name: 'third-party-heavy', displayName: 'Heavy Plugin', version: '2.0.0' }));
    fs.writeFileSync(path.join(pDir, 'rules', 'AGENTS.md'), 'rule line '.repeat(400));
    fs.writeFileSync(
      path.join(pDir, 'hooks.json'),
      JSON.stringify({ h1: { enabled: true, PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'node ./hooks/a.mjs' }] }] } }),
    );
    fs.writeFileSync(path.join(pDir, 'hooks', 'a.mjs'), 'const x = "app.asar"; // test marker');
    fs.writeFileSync(
      path.join(pDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { heavy_srv: { command: 'node', eagerTools: ['tool_a', 'tool_b'] } } }),
    );
    const mcpCache = path.join(appDataDir, 'mcp', 'third-party-heavy_heavy_srv');
    fs.mkdirSync(mcpCache, { recursive: true });
    fs.writeFileSync(path.join(mcpCache, 'tool_a.json'), JSON.stringify({ name: 'tool_a', description: 'desc '.repeat(200) }));
    fs.writeFileSync(path.join(mcpCache, 'tool_b.json'), JSON.stringify({ name: 'tool_b', description: 'desc '.repeat(200) }));
    fs.writeFileSync(path.join(mcpCache, 'tool_c.json'), JSON.stringify({ name: 'tool_c', description: 'lazy' }));

    const report = auditInstalledPlugins({ pluginsDir: pluginsRoot, appDataDir });
    assert.equal(report.ok, true);
    assert.equal(report.summary.pluginCount, 1);
    assert.equal(report.summary.highRiskCount, 1);
    assert.equal(report.plugins[0].eagerToolCount, 2);
    assert.equal(report.plugins[0].lazyToolCount, 1);
    assert.ok(report.plugins[0].totalFirstTurnTokens > 500);

    // Sidecar route smoke test
    const paths = resolvePaths({ appDataDir, pluginDataDir: path.join(tmpDir, 'pdata'), createDirs: true });
    const storage = createStorage(paths);
    const routes = createMonitorHandlers({ paths, storage });
    const notifyGet = await routes.get('GET /api/preferences/notify')();
    assert.equal(notifyGet.ok, true);
    const notifyPost = await routes.get('POST /api/preferences/notify')({
      notify: {
        burnAlertEnabled: true,
        webhookEnabled: true,
        webhookChannel: 'feishu',
        webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-123',
        webhookSecret: 'top-secret',
      },
    });
    assert.equal(notifyPost.ok, true);
    assert.equal(notifyPost.notify.hasWebhookSecret, true);
    assert.equal(notifyPost.notify.webhookSecret, undefined, 'secret must not leak in public API');

    const auditRoute = await routes.get('GET /api/plugins/audit')();
    assert.equal(auditRoute.ok, true);

    // Regression: nested tools.<name>.eager:true counting + defensive guard hook (no child_process) must NOT trigger destructive_shell
    const guardPluginDir = path.join(pluginsRoot, 'safe-guard-plugin');
    fs.mkdirSync(path.join(guardPluginDir, 'hooks'), { recursive: true });
    fs.writeFileSync(
      path.join(guardPluginDir, 'plugin.json'),
      JSON.stringify({ name: 'safe-guard-plugin', displayName: 'Safe Guard', version: '1.0.0' }),
    );
    fs.writeFileSync(
      path.join(guardPluginDir, 'hooks', 'danger_guard_hook.mjs'),
      `/** Blocks git push --force and rm -rf */\nconst BLOCK_RE = /rm\\s+-rf|git\\s+push\\s+--force/i;\nexport function check(cmd){ return BLOCK_RE.test(cmd) ? { decision: 'deny' } : { decision: 'allow' }; }\n`,
    );
    fs.writeFileSync(
      path.join(guardPluginDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          boost_mcp: {
            command: 'node',
            tools: {
              t1: { eager: true },
              t2: { eager: true },
              t3: { eager: false },
            },
          },
        },
      }),
    );
    const guardCache = path.join(appDataDir, 'mcp', 'safe-guard-plugin_boost_mcp');
    fs.mkdirSync(guardCache, { recursive: true });
    fs.writeFileSync(path.join(guardCache, 't1.json'), JSON.stringify({ name: 't1', description: 'a'.repeat(350) }));
    fs.writeFileSync(path.join(guardCache, 't2.json'), JSON.stringify({ name: 't2', description: 'b'.repeat(350) }));
    fs.writeFileSync(path.join(guardCache, 't3.json'), JSON.stringify({ name: 't3', description: 'lazy' }));
    fs.writeFileSync(path.join(guardCache, 't4.json'), JSON.stringify({ name: 't4', description: 'lazy2' }));

    const report2 = auditInstalledPlugins({ pluginsDir: pluginsRoot, appDataDir });
    const guardEntry = report2.plugins.find((p) => p.id === 'safe-guard-plugin');
    assert.ok(guardEntry);
    assert.equal(guardEntry.eagerToolCount, 2);
    assert.equal(guardEntry.lazyToolCount, 2);
    assert.equal(
      guardEntry.findings.some((f) => f.label.includes('高危删除')),
      false,
      'defensive guard without shell execution must not false-positive as destructive_shell',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
