import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  parseGenMetadataRecord,
  parseStepMetadataTiming,
  readConvDbStepTelemetry,
  scanOnce,
} from '../sidecars/agy_monitor/backend/scan_worker.mjs';
import {
  PRICING_PHASE_DEC_2026_MS,
  SAFETY_AUDIT_MODEL_ID,
  estimateModelCostUsd,
  estimateSafetyAuditCostUsd,
  queryBatchConvHudMetrics,
  queryRequestLogs,
  queryTelemetrySnapshot,
  queryUsageHeatmap,
} from '../sidecars/agy_monitor/backend/telemetry.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';
import {
  createMcpBackgroundScanner,
  isSidecarLeaderAlive,
} from '../sidecars/agy_monitor/backend/mcp_telemetry_daemon.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.resolve(__dirname, '../sidecars/agy_monitor/backend/scan_worker.mjs');

function createWorkerFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-monitor-idx-'));
  const brainDir = path.join(root, 'brain');
  const cacheDbPath = path.join(root, 'data', 'telemetry_cache.db');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(path.dirname(cacheDbPath), { recursive: true });

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, brainDir, cacheDbPath };
}

function writeConvLines(brainDir, convId, rawText) {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(filePath, rawText, 'utf8');
  return filePath;
}

test('scanOnce handles incremental byte-offset, incomplete trailing line, duplicate step_index, checkpoint, and truncation', async (t) => {
  const { brainDir, cacheDbPath } = createWorkerFixture(t);
  const convId = 'conv-worker-1';

  const line0 = JSON.stringify({
    step_index: 0,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'STREAMING',
    created_at: '2026-11-18T10:00:00Z',
    model: 'gemini-4-hydrogen-xhigh',
    input_tokens: 1000,
    cache_read_tokens: 0,
    output_tokens: 20,
  });
  const line0Done = JSON.stringify({
    step_index: 0,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-18T10:00:02Z',
    model: 'gemini-4-hydrogen-xhigh',
    input_tokens: 1000,
    cache_read_tokens: 0,
    output_tokens: 120,
  });
  const line1Partial = '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE",';
  const line1Rest = '"created_at":"2026-11-18T10:00:05Z","model":"gemini-4-hydrogen-xhigh","input_tokens":500,"cache_read_tokens":1050,"output_tokens":80}\n';

  // 1. Initial write with duplicate step_index=0 plus a half-written trailing line WITHOUT newline
  const transcriptPath = writeConvLines(brainDir, convId, `${line0}\n${line0Done}\n${line1Partial}`);
  const pass1 = await scanOnce(brainDir, cacheDbPath);
  assert.equal(pass1.etagChanged, true);
  assert.equal(pass1.updatedFiles, 1);

  let db = new DatabaseSync(cacheDbPath, { readOnly: true });
  let steps = db.prepare('SELECT * FROM step_ledger WHERE conv_id = ? ORDER BY step_index').all(convId);
  let wm = db.prepare('SELECT * FROM session_watermarks WHERE conv_id = ?').get(convId);
  db.close();

  assert.equal(steps.length, 1, 'duplicate step_index=0 must be deduplicated into 1 ledger row');
  assert.equal(steps[0].output_tokens, 120, 'latest DONE row output must win without summing STREAMING row');
  assert.equal(wm.byte_offset, Buffer.byteLength(`${line0}\n${line0Done}\n`, 'utf8'));

  // 2. Finish trailing line with newline -> incremental scan picks up step_index=1 cleanly
  fs.appendFileSync(transcriptPath, line1Rest, 'utf8');
  const pass2 = await scanOnce(brainDir, cacheDbPath);
  assert.equal(pass2.etagChanged, true);

  db = new DatabaseSync(cacheDbPath, { readOnly: true });
  steps = db.prepare('SELECT * FROM step_ledger WHERE conv_id = ? ORDER BY step_index').all(convId);
  db.close();
  assert.equal(steps.length, 2);
  assert.equal(steps[1].output_tokens, 80);

  // 3. CHECKPOINT compacts active context size without wiping earlier step burn records
  const checkpointLine = JSON.stringify({
    step_index: 2,
    source: 'SYSTEM',
    type: 'CHECKPOINT',
    status: 'DONE',
    created_at: '2026-11-18T10:01:00Z',
    input_tokens: 900,
    cache_read_tokens: 100,
    output_tokens: 300,
  });
  fs.appendFileSync(transcriptPath, `${checkpointLine}\n`, 'utf8');
  await scanOnce(brainDir, cacheDbPath);

  db = new DatabaseSync(cacheDbPath, { readOnly: true });
  const latestMetrics = db.prepare('SELECT * FROM conv_latest_metrics WHERE conv_id = ?').get(convId);
  wm = db.prepare('SELECT * FROM session_watermarks WHERE conv_id = ?').get(convId);
  const sumRow = db
    .prepare(
      "SELECT SUM(input_tokens + cache_read_tokens + output_tokens) AS total_burn FROM step_ledger WHERE conv_id = ? AND step_type = 'PLANNER_RESPONSE'",
    )
    .get(convId);
  db.close();
  assert.equal(latestMetrics.latest_context_tokens, 1000, 'checkpoint resets current ctx occupancy');
  assert.equal(sumRow.total_burn, 1120 + 1630, 'historical PLANNER_RESPONSE burn stays intact across checkpoint');

  // 4. Truncation / log replacement (size < previous byte_offset) resets old ledger & scans from 0
  const smallerResetLine = JSON.stringify({
    step_index: 0,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-18T11:00:00Z',
    model: 'gemini-3-8-flash',
    input_tokens: 42,
    cache_read_tokens: 0,
    output_tokens: 8,
  });
  fs.writeFileSync(transcriptPath, `${smallerResetLine}\n`, 'utf8');
  assert.ok(fs.statSync(transcriptPath).size < wm.byte_offset);
  await scanOnce(brainDir, cacheDbPath);

  db = new DatabaseSync(cacheDbPath, { readOnly: true });
  steps = db.prepare('SELECT * FROM step_ledger WHERE conv_id = ? ORDER BY step_index').all(convId);
  db.close();
  assert.equal(steps.length, 1);
  assert.equal(steps[0].input_tokens, 42);
  assert.equal(steps[0].model, 'gemini-3-8-flash');
});

test('forked scan_worker process scans on startup, processes IPC rescan, and exits cleanly on shutdown', async (t) => {
  const { brainDir, cacheDbPath } = createWorkerFixture(t);
  const convPath = writeConvLines(
    brainDir,
    'conv-ipc-1',
    `${JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-18T12:00:00Z',
      model: 'gemini-4-argon',
      input_tokens: 300,
      cache_read_tokens: 700,
      output_tokens: 50,
    })}\n`,
  );

  const child = fork(WORKER_SCRIPT, [], {
    env: {
      ...process.env,
      AGY_MONITOR_BRAIN_DIR: brainDir,
      AGY_MONITOR_CACHE_DB: cacheDbPath,
      AGY_MONITOR_SCAN_INTERVAL_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  t.after(() => {
    if (!child.killed) {
      child.kill();
    }
  });

  const messages = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('scan_worker IPC timeout')), 8000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('message', (msg) => {
      messages.push(msg);
      if (messages.length === 1 && msg?.type === 'updated') {
        fs.appendFileSync(
          convPath,
          `${JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-11-18T12:00:10Z',
            model: 'gemini-4-argon',
            input_tokens: 100,
            cache_read_tokens: 950,
            output_tokens: 25,
          })}\n`,
          'utf8',
        );
        child.send({ type: 'rescan' });
      } else if (messages.length >= 2 && msg?.type === 'updated') {
        child.send({ type: 'shutdown' });
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      assert.equal(code, 0);
      resolve();
    });
  });

  assert.equal(messages.length, 2);
  assert.equal(messages[0].type, 'updated');
  assert.equal(messages[1].type, 'updated');
  assert.equal(messages[1].newSteps, 1);
  assert.notEqual(messages[0].etag, messages[1].etag);
});

function encodeVarint(val) {
  let n = BigInt(val);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function encodeLenField(fieldNum, payloadBuf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payloadBuf.length), payloadBuf]);
}

function encodeTimestamp(sec, nanos = 0) {
  const parts = [encodeVarint((1 << 3) | 0), encodeVarint(sec)];
  if (nanos > 0) {
    parts.push(encodeVarint((2 << 3) | 0), encodeVarint(nanos));
  }
  return Buffer.concat(parts);
}

test('extracts exact TTFT and total duration (including final text turn) from conversations SQLite metadata', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });
  const convId = 'conv-exact-timing';

  const t0Sec = 1795335900;
  // Direct f1/f6/f7 timing test + corrupt buffer safety
  const directMeta = Buffer.concat([
    encodeLenField(1, encodeTimestamp(t0Sec, 100_000_000)),
    encodeLenField(6, encodeTimestamp(t0Sec + 5, 450_000_000)),
    encodeLenField(7, encodeTimestamp(t0Sec + 18, 940_000_000)),
  ]);
  const parsedDirect = parseStepMetadataTiming(directMeta);
  assert.equal(parsedDirect.ttftMs, 5350);
  assert.equal(parsedDirect.durationMs, 18840);
  assert.equal(parseStepMetadataTiming(Buffer.from([0xff, 0xff, 0xff])), null);

  // Write transcript with a tool step AND a final pure-text reply (tool_calls = 0)
  const lines = [
    JSON.stringify({
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(t0Sec * 1000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 1000,
      cache_read_tokens: 99000,
      output_tokens: 500,
      tool_calls: [{ name: 'read_file' }],
    }),
    JSON.stringify({
      step_index: 11,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: new Date((t0Sec + 11) * 1000).toISOString(),
      content: 'file contents',
    }),
    JSON.stringify({
      step_index: 12,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date((t0Sec + 20) * 1000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 1200,
      cache_read_tokens: 99800,
      output_tokens: 1676,
    }),
  ].join('\n') + '\n';
  writeConvLines(brainDir, convId, lines);

  // First scan WITHOUT conversations/<convId>.db (simulates legacy cache before backfill)
  await scanOnce(brainDir, cacheDbPath);
  let logs = await queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: '30d',
    nowMs: (t0Sec + 60) * 1000,
  });
  assert.equal(logs.items.length, 2);
  // Top row (step 12, pure text reply) had no next tool step -> durationMs/ttftMs null before conv db exists
  assert.equal(logs.items[0].stepIndex, 12);
  assert.equal(logs.items[0].ttftMs, null);
  assert.equal(logs.items[0].durationMs, null);

  // Now create conversations/<convId>.db with exact protobuf timings for BOTH step 10 and final step 12
  const convDbPath = path.join(conversationsDir, `${convId}.db`);
  const convDb = new DatabaseSync(convDbPath);
  convDb.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)`);
  const step10Meta = Buffer.concat([
    encodeLenField(1, encodeTimestamp(t0Sec, 0)),
    encodeLenField(6, encodeTimestamp(t0Sec + 8, 850_000_000)),
    encodeLenField(7, encodeTimestamp(t0Sec + 11, 860_000_000)),
  ]);
  const step12Meta = Buffer.concat([
    encodeLenField(1, encodeTimestamp(t0Sec + 20, 0)),
    encodeLenField(6, encodeTimestamp(t0Sec + 25, 350_000_000)),
    encodeLenField(7, encodeTimestamp(t0Sec + 38, 840_000_000)),
  ]);
  convDb.prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`).run(10, step10Meta);
  convDb.prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`).run(12, step12Meta);
  convDb.close();

  // Re-run scanOnce without modifying transcript.jsonl -> one-time backfill must populate BOTH rows!
  await scanOnce(brainDir, cacheDbPath);
  logs = await queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: '30d',
    nowMs: (t0Sec + 60) * 1000,
  });
  assert.equal(logs.items.length, 2);
  assert.equal(logs.items[0].stepIndex, 12);
  assert.equal(logs.items[0].ttftMs, 5350);
  assert.equal(logs.items[0].durationMs, 18840);
  assert.equal(logs.items[0].tokPerSec, 89.0);

  assert.equal(logs.items[1].stepIndex, 10);
  assert.equal(logs.items[1].ttftMs, 8850);
  assert.equal(logs.items[1].durationMs, 11860);
  assert.equal(logs.items[1].tokPerSec, 42.2);

  // Verify conv_latest_metrics also upgraded to exact speed from final step 12
  const cacheDb = new DatabaseSync(cacheDbPath, { readOnly: true });
  const latest = cacheDb.prepare(`SELECT latest_speed_tok_s, speed_source FROM conv_latest_metrics WHERE conv_id = ?`).get(convId);
  cacheDb.close();
  assert.equal(latest.latest_speed_tok_s, 89.0);
  assert.equal(latest.speed_source, 'conv_db_exact');
});

function encodeStrField(fieldNum, str) {
  return encodeLenField(fieldNum, Buffer.from(str, 'utf8'));
}

function encodeVarintField(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function encodeGenMetadataBlob({ stepIndices = [], responseModel = '', displayLabel = '', responseId = '' }) {
  const chatParts = [];
  if (responseId) {
    chatParts.push(encodeLenField(4, encodeStrField(11, responseId)));
  }
  if (responseModel) {
    chatParts.push(encodeStrField(19, responseModel));
  }
  if (displayLabel) {
    chatParts.push(encodeStrField(21, displayLabel));
  }
  const topParts = [];
  if (stepIndices.length > 0) {
    topParts.push(encodeLenField(2, Buffer.concat(stepIndices.map((n) => encodeVarint(n)))));
  }
  topParts.push(encodeLenField(1, Buffer.concat(chatParts)));
  return Buffer.concat(topParts);
}

function encodeStepMetaWithGenLink(sec, genIdx, responseId = '') {
  const parts = [encodeLenField(1, encodeTimestamp(sec, 0))];
  if (responseId) {
    parts.push(encodeLenField(9, encodeStrField(11, responseId)));
  }
  if (genIdx != null) {
    parts.push(encodeLenField(20, encodeVarintField(3, genIdx)));
  }
  return Buffer.concat(parts);
}

test('extracts authoritative upstream responseModel from gen_metadata.#1.#19 and avoids false downgrade against stale defaultModel', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gen-model-'));
  const pluginRoot = path.join(root, 'plugin');
  const appDataDir = path.join(root, 'antigravity');
  const geminiConfigDir = path.join(root, 'config');
  const conversationsDir = path.join(appDataDir, 'conversations');
  fs.mkdirSync(path.join(pluginRoot, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(appDataDir, 'brain'), { recursive: true });
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(geminiConfigDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const paths = resolvePaths({ pluginRoot, appDataDir, geminiConfigDir });
  const storage = createStorage(paths);
  // User's plugin defaultModel is stale (Hydrogen XHigh), while user intentionally picked Gemini 3.8 Flash in Antigravity
  await storage.updatePrefs({ defaultModel: { id: 'gemini-4-hydrogen-xhigh', tier: 'Extra' } });

  const convFlash = 'conv-flash-real';
  const convDowngraded = 'conv-true-downgrade';
  const t0Sec = 1795423000;

  // Verify direct protobuf record parser
  const sampleBlob = encodeGenMetadataBlob({
    stepIndices: [10, 11],
    responseModel: 'gemini-3.8-flash-n',
    displayLabel: 'Gemini 3.8 Flash (High)',
    responseId: 'resp-10',
  });
  const parsedSample = parseGenMetadataRecord(sampleBlob);
  assert.equal(parsedSample.responseModel, 'gemini-3.8-flash-n');
  assert.equal(parsedSample.displayLabel, 'Gemini 3.8 Flash (High)');
  assert.equal(parsedSample.responseId, 'resp-10');
  assert.deepEqual(parsedSample.stepIndices, [10, 11]);

  // 1. Normal Gemini 3.8 Flash conversation: step 10 has #19='gemini-3.8-flash-n', step 12 is a continuation turn omitting #19
  writeConvLines(
    paths.brainDir,
    convFlash,
    [
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0Sec * 1000).toISOString(),
        model: 'gemini-3.8-flash-high',
        input_tokens: 2200,
        cache_read_tokens: 46000,
        output_tokens: 1400,
      }),
      JSON.stringify({
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0Sec + 25) * 1000).toISOString(),
        model: 'gemini-3.8-flash-high',
        input_tokens: 1200,
        cache_read_tokens: 48000,
        output_tokens: 600,
      }),
    ].join('\n') + '\n',
  );

  const flashDb = new DatabaseSync(path.join(conversationsDir, `${convFlash}.db`));
  flashDb.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
  `);
  flashDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(10, encodeStepMetaWithGenLink(t0Sec, 0, 'resp-10'));
  flashDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(12, encodeStepMetaWithGenLink(t0Sec + 25, 1, 'resp-12'));
  flashDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      0,
      encodeGenMetadataBlob({
        stepIndices: [10],
        responseModel: 'gemini-3.8-flash-n',
        displayLabel: 'Gemini 3.8 Flash (High)',
        responseId: 'resp-10',
      }),
    );
  // Continuation row omits #19 (or carries generic routing label 'gemini-default') while keeping #21 displayLabel
  flashDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      1,
      encodeGenMetadataBlob({
        stepIndices: [12],
        responseModel: 'gemini-default',
        displayLabel: 'Gemini 3.8 Flash (High)',
        responseId: 'resp-12',
      }),
    );
  flashDb.close();

  // 2. Genuine server-side downgrade: requested Neon XHigh, upstream returned gemini-3.8-flash-n
  writeConvLines(
    paths.brainDir,
    convDowngraded,
    `${JSON.stringify({
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date((t0Sec + 50) * 1000).toISOString(),
      model: 'gemini-4-neon-xhigh',
      input_tokens: 3000,
      cache_read_tokens: 10000,
      output_tokens: 400,
    })}\n`,
  );
  const dgDb = new DatabaseSync(path.join(conversationsDir, `${convDowngraded}.db`));
  dgDb.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
  `);
  dgDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(5, encodeStepMetaWithGenLink(t0Sec + 50, 0, 'resp-dg-5'));
  dgDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      0,
      encodeGenMetadataBlob({
        stepIndices: [5],
        responseModel: 'gemini-3.8-flash-n',
        displayLabel: 'Gemini 4 Neon (XHigh)',
        responseId: 'resp-dg-5',
      }),
    );
  dgDb.close();

  await scanOnce(paths.brainDir, paths.telemetryCacheDb, { conversationsDir });

  // Assert Gemini 3.8 Flash turn reports real upstream ID 'gemini-3.8-flash-n' and status 'match'
  const snapFlash = await queryTelemetrySnapshot(paths.telemetryCacheDb, storage, paths, {
    convId: convFlash,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    nowMs: (t0Sec + 120) * 1000,
  });
  assert.equal(snapFlash.runtimeTelemetry.upstreamModelId, 'gemini-3.8-flash-n');
  assert.equal(snapFlash.runtimeTelemetry.upstreamModelStatus, 'match');
  assert.equal(snapFlash.runtimeTelemetry.upstreamModelSource, 'conv_db_gen_metadata');
  assert.equal(snapFlash.runtimeTelemetry.requestedModelId, 'gemini-3.8-flash-high');
  assert.equal(snapFlash.runtimeTelemetry.requestedModelLabel, 'Gemini 3.8 Flash (High)');

  // Request logs preserve requested model and expose upstreamModel on every step (including continuation turn)
  const flashLogs = queryRequestLogs(paths.telemetryCacheDb, {
    scope: 'current',
    convId: convFlash,
    range: '30d',
    nowMs: (t0Sec + 120) * 1000,
  });
  assert.equal(flashLogs.items.length, 2);
  assert.equal(flashLogs.items[0].stepIndex, 12);
  assert.equal(flashLogs.items[0].upstreamModel, 'gemini-3.8-flash-n');
  assert.equal(flashLogs.items[1].stepIndex, 10);
  assert.equal(flashLogs.items[1].upstreamModel, 'gemini-3.8-flash-n');

  // Batch HUD metrics also show real upstream model ID
  const hudList = queryBatchConvHudMetrics(paths.telemetryCacheDb, [{ id: convFlash, title: 'Flash', workspace: '' }]);
  assert.equal(hudList[0].upstreamModelId, 'gemini-3.8-flash-n');

  // Assert genuine server downgrade IS flagged as 'downgrade_suspected'
  const snapDg = await queryTelemetrySnapshot(paths.telemetryCacheDb, storage, paths, {
    convId: convDowngraded,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    nowMs: (t0Sec + 120) * 1000,
  });
  assert.equal(snapDg.runtimeTelemetry.upstreamModelId, 'gemini-3.8-flash-n');
  assert.equal(snapDg.runtimeTelemetry.upstreamModelStatus, 'downgrade_suspected');
});

test('conversation rewind reusing earlier step_index immediately purges dead branch tail and refreshes overwritten upstream_model/timing', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-monitor-rewind-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const pluginRoot = path.join(root, 'plugin');
  const appDataDir = path.join(root, 'agy');
  const geminiConfigDir = path.join(root, 'cfg');
  const conversationsDir = path.join(appDataDir, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });

  const paths = resolvePaths({ pluginRoot, appDataDir, geminiConfigDir });
  const storage = createStorage(paths);

  const convId = 'conv-rewind-branch';
  const logDir = path.join(paths.brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const trPath = path.join(logDir, 'transcript.jsonl');
  const dbPath = path.join(conversationsDir, `${convId}.db`);

  const tOld = 1795500000;
  // Branch 1: ran on gemini-3.8-flash-high up to step_index 2514
  fs.writeFileSync(
    trPath,
    [
      JSON.stringify({
        step_index: 2508,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(tOld * 1000).toISOString(),
        model: 'gemini-3.8-flash-high',
        input_tokens: 1000,
        cache_read_tokens: 50000,
        output_tokens: 116,
      }),
      JSON.stringify({
        step_index: 2514,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((tOld + 60) * 1000).toISOString(),
        model: 'gemini-3.8-flash-high',
        input_tokens: 1200,
        cache_read_tokens: 52000,
        output_tokens: 736,
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const encTimingAndGen = (cSec, fSec, eSec, genIdx) =>
    Buffer.concat([
      encodeLenField(1, encodeTimestamp(cSec, 0)),
      encodeLenField(6, encodeTimestamp(fSec, 0)),
      encodeLenField(7, encodeTimestamp(eSec, 0)),
      encodeLenField(20, encodeVarintField(3, genIdx)),
    ]);

  const cdb = new DatabaseSync(dbPath);
  cdb.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)`);
  cdb.exec(`CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)`);
  cdb.prepare(`INSERT INTO steps (idx, step_type, metadata) VALUES (?, 15, ?)`).run(
    2508,
    encTimingAndGen(tOld, tOld + 5, tOld + 6, 1),
  );
  cdb.prepare(`INSERT INTO steps (idx, step_type, metadata) VALUES (?, 15, ?)`).run(
    2514,
    encTimingAndGen(tOld + 60, tOld + 65, tOld + 70, 2),
  );
  cdb.prepare(`INSERT INTO gen_metadata (idx, data) VALUES (?, ?)`).run(
    1,
    encodeGenMetadataBlob({ stepIndices: [2508], responseModel: 'gemini-3.8-flash-n', displayLabel: 'Gemini 3.8 Flash (High)' }),
  );
  cdb.prepare(`INSERT INTO gen_metadata (idx, data) VALUES (?, ?)`).run(
    2,
    encodeGenMetadataBlob({ stepIndices: [2514], responseModel: 'gemini-3.8-flash-n', displayLabel: 'Gemini 3.8 Flash (High)' }),
  );
  cdb.close();

  await scanOnce(paths.brainDir, paths.telemetryCacheDb, { conversationsDir });
  const snap1 = await queryTelemetrySnapshot(paths.telemetryCacheDb, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    nowMs: (tOld + 100) * 1000,
  });
  assert.equal(snap1.runtimeTelemetry.upstreamModelId, 'gemini-3.8-flash-n');

  // Branch 2: user rewinds to step_index 2508 and switches to gemini-4-hydrogen-xhigh (note: 2508 < old 2514!)
  const tNew = tOld + 3600;
  fs.appendFileSync(
    trPath,
    JSON.stringify({
      step_index: 2508,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(tNew * 1000).toISOString(),
      model: 'gemini-4-hydrogen-xhigh',
      input_tokens: 5000,
      cache_read_tokens: 300000,
      output_tokens: 2400,
    }) + '\n',
    'utf8',
  );

  // Antigravity overwrites step 2508 in convDb with the new hydrogen run and removes 2514
  const cdb2 = new DatabaseSync(dbPath);
  cdb2.prepare(`DELETE FROM steps WHERE idx = 2514`).run();
  cdb2.prepare(`REPLACE INTO steps (idx, step_type, metadata) VALUES (?, 15, ?)`).run(
    2508,
    encTimingAndGen(tNew, tNew + 5, tNew + 25, 3),
  );
  cdb2.prepare(`REPLACE INTO gen_metadata (idx, data) VALUES (?, ?)`).run(
    3,
    encodeGenMetadataBlob({ stepIndices: [2508], responseModel: 'gemini-4-hydrogen', displayLabel: 'Gemini 4 Hydrogen (XHigh)' }),
  );
  cdb2.close();

  await scanOnce(paths.brainDir, paths.telemetryCacheDb, { conversationsDir });

  // Immediately on the VERY FIRST tick after rewind (even while step_index 2508 < old 2514):
  // - dead tail step 2514 is purged
  // - overwritten step 2508 clears stale flash-n & timing and picks up gemini-4-hydrogen (2400 / 25s = 96.0 tok/s)
  const snap2 = await queryTelemetrySnapshot(paths.telemetryCacheDb, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    nowMs: (tNew + 60) * 1000,
  });
  assert.equal(snap2.runtimeTelemetry.upstreamModelId, 'gemini-4-hydrogen');
  assert.equal(snap2.runtimeTelemetry.upstreamModelStatus, 'match');
  assert.equal(snap2.runtimeTelemetry.requestedModelLabel, 'Gemini 4 Hydrogen (XHigh)');
  assert.equal(snap2.runtimeTelemetry.latestTokPerSec, 96);

  const logsAfter = queryRequestLogs(paths.telemetryCacheDb, {
    scope: 'current',
    convId,
    range: '30d',
    nowMs: (tNew + 60) * 1000,
  });
  assert.equal(logsAfter.items.length, 1);
  assert.equal(logsAfter.items[0].stepIndex, 2508);
  assert.equal(logsAfter.items[0].upstreamModel, 'gemini-4-hydrogen');
  assert.equal(logsAfter.items[0].durationMs, 25000);
});

test('scan_worker runs cleanly inside node:worker_threads with node:sqlite, handles shrink/rescan, and exits cleanly on shutdown', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });

  const convPath = writeConvLines(
    brainDir,
    'conv-wt-1',
    `${JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-27T02:00:00Z',
      model: 'gemini-4-argon',
      input_tokens: 400,
      cache_read_tokens: 600,
      output_tokens: 40,
    })}\n`,
  );

  const worker = new Worker(WORKER_SCRIPT, {
    execArgv: [],
    workerData: {
      isScanWorker: true,
      brainDir,
      conversationsDir,
      cacheDbPath,
      scanIntervalMs: 0,
    },
  });

  t.after(async () => {
    await worker.terminate().catch(() => {});
  });

  const messages = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker_threads scan_worker timeout')), 8000);
    worker.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    worker.on('message', (msg) => {
      messages.push(msg);
      if (messages.length === 1 && msg?.type === 'updated') {
        worker.postMessage({ type: 'shrink' });
        fs.appendFileSync(
          convPath,
          `${JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-11-27T02:00:10Z',
            model: 'gemini-4-argon',
            input_tokens: 200,
            cache_read_tokens: 900,
            output_tokens: 55,
          })}\n`,
          'utf8',
        );
        worker.postMessage({ type: 'rescan', forceNotify: true });
      } else if (messages.length >= 2 && msg?.type === 'updated') {
        worker.postMessage({ type: 'shutdown' });
      }
    });
    worker.on('exit', (code) => {
      clearTimeout(timer);
      assert.equal(code, 0, 'Worker thread must exit cleanly with code 0');
      resolve();
    });
  });

  assert.equal(messages.length, 2);
  assert.equal(messages[0].type, 'updated');
  assert.equal(messages[1].type, 'updated');
  assert.equal(messages[1].newSteps, 1);
  assert.notEqual(messages[0].etag, messages[1].etag);
});

test('readConvDbStepTelemetry streams gen_metadata via .iterate() on needsFullGenScan fallback', (t) => {
  const { root } = createWorkerFixture(t);
  const dbPath = path.join(root, 'conv-iter-fallback.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  // Step 7 has NO direct genIdx in metadata (forces needsFullGenScan -> .iterate() scan over gen_metadata)
  const t0 = 1795550000;
  db.prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`).run(
    7,
    encodeStepMetaWithGenLink(t0, null, 'resp-iter-7'),
  );
  for (let i = 0; i < 12; i += 1) {
    db.prepare(`INSERT INTO gen_metadata (idx, data) VALUES (?, ?)`).run(
      i,
      encodeGenMetadataBlob({
        stepIndices: [i === 9 ? 7 : 100 + i],
        responseModel: i === 9 ? 'gemini-4-hydrogen-iter' : 'gemini-3.8-flash-n',
        displayLabel: i === 9 ? 'Gemini 4 Hydrogen' : 'Gemini 3.8 Flash',
        responseId: i === 9 ? 'resp-iter-7' : `resp-other-${i}`,
      }),
    );
  }
  db.close();

  const res = readConvDbStepTelemetry(dbPath, [7]);
  assert.equal(res.get(7)?.upstreamModel, 'gemini-4-hydrogen-iter');
  assert.equal(res.get(7)?.requestedModelLabel, 'Gemini 4 Hydrogen');
});

test('CPU/RAM perf optimizations: idle scanOnce skips scan_meta writes & computeDbEtag, and lightHudOnly skips full step_ledger GROUP BY', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const paths = resolvePaths({
    pluginRoot: path.join(root, 'plugin'),
    appDataDir: root,
    geminiConfigDir: path.join(root, 'cfg'),
  });
  paths.telemetryCacheDb = cacheDbPath;
  const storage = createStorage(paths);
  const convId = 'conv-perf-idle-01';
  writeConvLines(
    brainDir,
    convId,
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(Date.now() - 60_000).toISOString(),
      model: 'gemini-4-neon',
      input_tokens: 4000,
      cache_read_tokens: 16000,
      output_tokens: 600,
    })}\n`,
  );

  const first = await scanOnce(brainDir, cacheDbPath);
  assert.equal(first.updatedFiles, 1);
  assert.equal(first.etagChanged, true);

  const dbCheck1 = new DatabaseSync(cacheDbPath, { readOnly: true });
  const lastScanBefore = dbCheck1.prepare(`SELECT value FROM scan_meta WHERE key = 'last_scan_ms'`).get()?.value;
  dbCheck1.close();
  assert.ok(lastScanBefore, 'initial scan should record last_scan_ms');

  await new Promise((r) => setTimeout(r, 25));
  const idle = await scanOnce(brainDir, cacheDbPath);
  assert.equal(idle.updatedFiles, 0);
  assert.equal(idle.etagChanged, false);
  assert.equal(idle.etag, first.etag);

  const dbCheck2 = new DatabaseSync(cacheDbPath, { readOnly: true });
  const lastScanAfter = dbCheck2.prepare(`SELECT value FROM scan_meta WHERE key = 'last_scan_ms'`).get()?.value;
  dbCheck2.close();
  assert.equal(lastScanAfter, lastScanBefore, 'idle scan must not write scan_meta or trigger WAL churn');

  const fullSnap = await queryTelemetrySnapshot(cacheDbPath, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
  });
  const lightSnap = await queryTelemetrySnapshot(cacheDbPath, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    lightHudOnly: true,
  });
  assert.equal(lightSnap.contextPie.totalUsed, fullSnap.contextPie.totalUsed);
  assert.equal(lightSnap.runtimeTelemetry.cacheHitPct, fullSnap.runtimeTelemetry.cacheHitPct);
  assert.equal(lightSnap.runtimeTelemetry.upstreamModelId, fullSnap.runtimeTelemetry.upstreamModelId);
  assert.equal(lightSnap.availableModelsFromLogs.length, 0, 'lightHudOnly skips full step_ledger model scan');
  assert.equal(lightSnap.tokenUsage.models.length, 0, 'lightHudOnly skips full step_ledger usage GROUP BY');
});

test('tokenUsage and queryRequestLogs group models by upstream model_id (fallback to requested model when absent)', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const conversationsDir = path.join(root, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });
  const paths = resolvePaths({ appDataDir: root, telemetryCacheDb: cacheDbPath, brainDir });
  const storage = createStorage(paths);

  const convId = 'conv-upstream-group';
  const t0Sec = 1796200000;
  writeConvLines(
    brainDir,
    convId,
    [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0Sec * 1000).toISOString(),
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1000,
        cache_read_tokens: 9000,
        output_tokens: 500,
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0Sec + 10) * 1000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 500,
        cache_read_tokens: 4500,
        output_tokens: 200,
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0Sec + 20) * 1000).toISOString(),
        model: 'gemini-4-neon-xhigh',
        input_tokens: 2000,
        cache_read_tokens: 18000,
        output_tokens: 400,
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date((t0Sec + 30) * 1000).toISOString(),
        model: 'claude-opus-5-5-medium',
        input_tokens: 300,
        cache_read_tokens: 700,
        output_tokens: 100,
      }),
    ].join('\n') + '\n',
  );

  // Conv DB records real upstream responseModel for steps 1-3 (splitting gemini-4-neon vs gemini-4-neon-control),
  // while step 4 intentionally has no gen_metadata so it falls back to transcript model.
  const convDb = new DatabaseSync(path.join(conversationsDir, `${convId}.db`));
  convDb.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
  `);
  convDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(1, encodeStepMetaWithGenLink(t0Sec, 0, 'resp-u-1'));
  convDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(2, encodeStepMetaWithGenLink(t0Sec + 10, 1, 'resp-u-2'));
  convDb
    .prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)`)
    .run(3, encodeStepMetaWithGenLink(t0Sec + 20, 2, 'resp-u-3'));
  convDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      0,
      encodeGenMetadataBlob({
        stepIndices: [1],
        displayLabel: 'Gemini 4 Neon (XHigh)',
        responseModel: 'gemini-4-neon',
        responseId: 'resp-u-1',
      }),
    );
  convDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      1,
      encodeGenMetadataBlob({
        stepIndices: [2],
        displayLabel: 'Gemini 4 Neon (High)',
        responseModel: 'gemini-4-neon',
        responseId: 'resp-u-2',
      }),
    );
  convDb
    .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
    .run(
      2,
      encodeGenMetadataBlob({
        stepIndices: [3],
        displayLabel: 'Gemini 4 Neon (XHigh)',
        responseModel: 'gemini-4-neon-control',
        responseId: 'resp-u-3',
      }),
    );
  convDb.close();

  await scanOnce(brainDir, cacheDbPath, { conversationsDir });

  const snap = await queryTelemetrySnapshot(cacheDbPath, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: '30d',
    nowMs: (t0Sec + 60) * 1000,
  });

  const byId = new Map(snap.tokenUsage.models.map((m) => [m.model, m]));
  assert.equal(byId.has('gemini-4-neon-xhigh'), false, 'must group by upstream model_id rather than requested effort slug');
  assert.equal(byId.get('gemini-4-neon-control')?.totalTokens, 20400);
  assert.equal(byId.get('gemini-4-neon')?.totalTokens, 10500 + 5200);
  assert.equal(byId.get('claude-opus-5-5-medium')?.totalTokens, 1100);

  const availIds = new Set(snap.availableModelsFromLogs.map((m) => m.id));
  assert.equal(availIds.has('gemini-4-neon-control'), true);
  assert.equal(availIds.has('gemini-4-neon'), true);
  assert.equal(availIds.has('claude-opus-5-5-medium'), true);

  // Request logs align dropdown, filter, and displayed model_id with upstream model_id
  const allLogs = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: '30d',
    nowMs: (t0Sec + 60) * 1000,
  });
  const logModelIds = new Set(allLogs.models.map((m) => m.id));
  assert.equal(logModelIds.has('gemini-4-neon-control'), true);
  assert.equal(logModelIds.has('gemini-4-neon'), true);
  assert.equal(logModelIds.has('claude-opus-5-5-medium'), true);

  const ctrlLogs = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: '30d',
    model: 'gemini-4-neon-control',
    nowMs: (t0Sec + 60) * 1000,
  });
  assert.equal(ctrlLogs.totalCount, 1);
  assert.equal(ctrlLogs.items[0].stepIndex, 3);
  assert.equal(ctrlLogs.items[0].model, 'gemini-4-neon-control');
  assert.equal(ctrlLogs.items[0].requestedModel, 'gemini-4-neon-xhigh');
});

test('estimateModelCostUsd: 2026.12 Antigravity pricing catalog (Neon, Carbon/Argon phase step, Hydrogen, Claude 5.5)', () => {
  // Exact regression from user screenshot: gemini-4-neon ($3.00 / $0.15 / $15.00 per 1M)
  // 1,235,878 uncached ($3.7076) + 11,800,183 cacheRead ($1.7700) + 30,310 output ($0.4547) = $5.9323
  assert.equal(estimateModelCostUsd('gemini-4-neon', 1_235_878, 0, 0), 3.7076);
  assert.equal(estimateModelCostUsd('gemini-4-neon', 1_235_878, 11_800_183, 30_310), 5.9323);

  // Carbon / Argon Dec 1, 2026 pricing phase step ($2/$0.10/$10 -> $4/$0.20/$20)
  assert.equal(
    estimateModelCostUsd('gemini-4-carbon-high', 1_000_000, 1_000_000, 1_000_000, {
      atMs: PRICING_PHASE_DEC_2026_MS - 1000,
    }),
    12.1
  );
  assert.equal(
    estimateModelCostUsd('gemini-4-carbon-high', 1_000_000, 1_000_000, 1_000_000, {
      atMs: PRICING_PHASE_DEC_2026_MS + 1000,
    }),
    24.2
  );
  assert.equal(estimateModelCostUsd('gemini-4-argon', 1_000_000, 0, 0), 4.0);

  // Hydrogen, Helix, 3.8 Flash, Claude 5.5
  assert.equal(estimateModelCostUsd('gemini-4-hydrogen', 1_000_000, 1_000_000, 1_000_000), 9.075);
  assert.equal(estimateModelCostUsd('gemini-4-helix', 1_000_000, 1_000_000, 1_000_000), 2.815);
  assert.equal(estimateModelCostUsd('gemini-3.8-flash-high', 1_000_000, 0, 1_000_000), 4.5);
  assert.equal(estimateModelCostUsd('gemini-3.8-flash-low', 1_000_000, 0, 1_000_000), 2.8);
  assert.equal(estimateModelCostUsd('claude-opus-5-5-high', 1_000_000, 1_000_000, 1_000_000), 24.2);
  assert.equal(estimateModelCostUsd('claude-sonnet-5-5', 1_000_000, 1_000_000, 1_000_000), 12.1);
  assert.equal(estimateModelCostUsd('claude-fable-5-2', 1_000_000, 1_000_000, 1_000_000), 48.2);
  assert.equal(estimateModelCostUsd('claude-opus-4-6-thinking', 1_000_000, 1_000_000, 1_000_000), 30.5);
});

test('safety_audit_ledger: Option B per-model rows, non-polluting USD total, conjoined glog lines, fallback/severity, alias learning, CLI logs', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const paths = resolvePaths({
    pluginRoot: path.join(root, 'plugin'),
    appDataDir: root,
    geminiConfigDir: path.join(root, 'cfg'),
  });
  paths.telemetryCacheDb = cacheDbPath;
  const storage = createStorage(paths);

  const now = new Date();
  const baseMs = now.getTime() - 120_000;
  const convId = 'conv-safety-audit-01';
  writeConvLines(
    brainDir,
    convId,
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(baseMs).toISOString(),
      model: 'gemini-4-neon',
      input_tokens: 1000,
      cache_read_tokens: 9000,
      output_tokens: 500,
      tool_calls: [{ name: 'run_command' }],
    })}\n`,
  );

  const fmtGlogTs = (ms) => {
    const d = new Date(ms);
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}000`;
  };

  const lsLogPath = path.join(root, 'language_server.log');
  const t1 = baseMs + 5_000;
  const t2 = baseMs + 12_000;
  const t3 = baseMs + 20_000;
  const logPart1 = [
    // Test Windows concurrent conjoined glog lines on a single physical line
    `I${fmtGlogTs(t1)} 101 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluationI${fmtGlogTs(t1 + 10)} 101 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 35000`,
    `I${fmtGlogTs(t1 + 20)} 101 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `I${fmtGlogTs(t1 + 320)} 101 http_helpers.go:816] ResponseID: audit-resp-s2-pass`,
    `I${fmtGlogTs(t1 + 620)} 101 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 700`,
    `I${fmtGlogTs(t1 + 625)} 101 llm_monitor.go:928] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 10, Confidence: 95`,
    `I${fmtGlogTs(t1 + 630)} 999 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="safe", duration=630ms`,
    // Stage 2 triggered via agy_tool_safety -> escalates to Stage 3 (hydrogen) with fallback marker + severity/confidence
    `I${fmtGlogTs(t2 - 100)} 999 runner.go:950] Monitor agy_tool_safety FINISHED: triggered=true, reason="shell_command_check", duration=2ms`,
    `I${fmtGlogTs(t2)} 102 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${fmtGlogTs(t2 + 10)} 102 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 35000`,
    `I${fmtGlogTs(t2 + 20)} 102 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `I${fmtGlogTs(t2 + 220)} 102 http_helpers.go:816] ResponseID: audit-resp-s2-trig`,
    `I${fmtGlogTs(t2 + 520)} 102 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 700`,
    `I${fmtGlogTs(t2 + 525)} 102 llm_monitor.go:928] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: true, Severity: 70, Confidence: 88`,
    `I${fmtGlogTs(t2 + 530)} 999 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=true, reason="needs deep review", duration=530ms`,
    `I${fmtGlogTs(t2 + 580)} 999 runner.go:970] Monitor severe_internal_risks_agy: parent sir_flash_lite failed, running it anyway`,
    `I${fmtGlogTs(t2 + 600)} 103 llm_monitor.go:447] LLM Monitor severe_internal_risks_agy: Starting evaluation`,
    `I${fmtGlogTs(t2 + 610)} 103 llm_monitor.go:758] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 210000`,
    `I${fmtGlogTs(t2 + 620)} 103 llm_monitor.go:861] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)`,
    `I${fmtGlogTs(t2 + 1820)} 103 http_helpers.go:816] ResponseID: audit-resp-s3-pass`,
    `I${fmtGlogTs(t2 + 2420)} 103 llm_monitor.go:874] LLM Monitor severe_internal_risks_agy: LLM response received, length: 1400`,
    `I${fmtGlogTs(t2 + 2425)} 103 llm_monitor.go:928] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false, Severity: 85, Confidence: 92`,
    `I${fmtGlogTs(t2 + 2430)} 999 runner.go:989] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="allowed", duration=1.83s`,
    // Stage 2 HTTP 429 rate-limited failure
    `I${fmtGlogTs(t3)} 104 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${fmtGlogTs(t3 + 10)} 104 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 14000`,
    `I${fmtGlogTs(t3 + 20)} 104 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `E${fmtGlogTs(t3 + 120)} 104 llm_monitor.go:870] LLM Monitor sir_flash_lite: failed HTTP 429 RESOURCE_EXHAUSTED`,
    '',
  ].join('\n');
  fs.writeFileSync(lsLogPath, logPart1, 'utf8');

  const pass1 = await scanOnce(brainDir, cacheDbPath, { lsLogPath, flushPartial: true });
  assert.equal(pass1.newAuditEvents, 4);

  // Verify Stage 3 costs ~5x Stage 2 per token (hydrogen $1.50/$7.50 vs flash-lite $0.30/$2.50)
  const s2Cost = estimateSafetyAuditCostUsd(2, 'MODEL_TIER_FLASH_LITE', 100_000, 1_000);
  const s3Cost = estimateSafetyAuditCostUsd(3, 'gemini-4-hydrogen-sonar', 100_000, 1_000);
  assert.ok(s3Cost > s2Cost * 4.5, `Stage 3 hydrogen cost (${s3Cost}) must be ~5x Stage 2 flash-lite cost (${s2Cost})`);

  // Simulate Antigravity restart / log truncation with a new event -> historical 4 rows MUST survive!
  const t4 = baseMs + 35_000;
  const logAfterRestart = [
    `I${fmtGlogTs(t4)} 201 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${fmtGlogTs(t4 + 10)} 201 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 7000`,
    `I${fmtGlogTs(t4 + 20)} 201 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `I${fmtGlogTs(t4 + 120)} 201 http_helpers.go:816] ResponseID: audit-resp-after-restart`,
    `I${fmtGlogTs(t4 + 220)} 201 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 350`,
    `I${fmtGlogTs(t4 + 225)} 201 llm_monitor.go:928] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false`,
    `I${fmtGlogTs(t4 + 230)} 999 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="ok", duration=230ms`,
    '',
  ].join('\n');
  fs.writeFileSync(lsLogPath, logAfterRestart, 'utf8');

  const pass2 = await scanOnce(brainDir, cacheDbPath, { lsLogPath, flushPartial: true });
  assert.equal(pass2.newAuditEvents, 1);

  const snap = await queryTelemetrySnapshot(cacheDbPath, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: 'today',
    nowMs: baseMs + 60_000,
  });

  // Option B: separate per-model safety-* rows, NOT legacy single __safety_audit__
  const flModel = snap.tokenUsage.models.find((m) => m.model === 'safety-flash-lite');
  const sonarModel = snap.tokenUsage.models.find((m) => m.model === 'safety-gemini-4-hydrogen-sonar');
  assert.ok(flModel, 'safety-flash-lite must appear in tokenUsage.models');
  assert.ok(sonarModel, 'safety-gemini-4-hydrogen-sonar must appear in tokenUsage.models');
  assert.equal(flModel.isSafetyAudit, true);
  assert.equal(flModel.isEstimated, true);
  assert.equal(flModel.isUnpriced, true);
  assert.equal(flModel.estimatedCostUsd, null);
  assert.equal(flModel.auditMeta.calls, 4);
  assert.equal(flModel.auditMeta.errorCalls, 1);
  assert.equal(flModel.uncachedInput, 26_000);
  assert.equal(flModel.output, 500);
  assert.equal(flModel.totalTokens, 26_500);
  assert.ok(flModel.auditMeta.estimatedRefCostUsd > 0);

  assert.equal(sonarModel.isSafetyAudit, true);
  assert.equal(sonarModel.estimatedCostUsd, null);
  assert.equal(sonarModel.auditMeta.calls, 1);
  assert.equal(sonarModel.auditMeta.fallbackCalls, 1);
  assert.equal(sonarModel.auditMeta.maxSeverity, 85);
  assert.equal(sonarModel.uncachedInput, 60_000);
  assert.equal(sonarModel.output, 400);
  assert.equal(sonarModel.totalTokens, 60_400);

  // Main USD total MUST NOT be polluted by safety audit estimates!
  const expectedNeonCost = estimateModelCostUsd('gemini-4-neon', 1000, 9000, 500);
  const neonModel = snap.tokenUsage.models.find((m) => m.model === 'gemini-4-neon');
  assert.equal(neonModel?.estimatedCostUsd, expectedNeonCost);
  assert.equal(snap.tokenUsage.estimatedApiRefCostUsd, Number(expectedNeonCost.toFixed(2)));
  // Regular model cache hit rate must NOT be diluted by safety audit
  assert.equal(snap.runtimeTelemetry.cacheHitPct, 90);

  // Request logs: all models UNION ALL + filtered strictly to concrete safety-* OR legacy __safety_audit__
  const allLogs = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: 'today',
    nowMs: baseMs + 60_000,
  });
  assert.equal(allLogs.totalCount, 6);
  assert.ok(allLogs.models.some((m) => m.id === 'safety-flash-lite' && m.calls === 4));
  assert.ok(allLogs.models.some((m) => m.id === 'safety-gemini-4-hydrogen-sonar' && m.calls === 1));
  assert.equal(allLogs.summary.estimatedCostUsd, expectedNeonCost);
  assert.equal(allLogs.summary.hasUnpriced, false);

  const sonarOnlyLogs = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: 'today',
    model: 'safety-gemini-4-hydrogen-sonar',
    nowMs: baseMs + 60_000,
  });
  assert.equal(sonarOnlyLogs.totalCount, 1);
  assert.equal(sonarOnlyLogs.items[0].model, 'safety-gemini-4-hydrogen-sonar');
  assert.equal(sonarOnlyLogs.items[0].estimatedCostUsd, null);
  assert.equal(sonarOnlyLogs.items[0].auditFallback, true);
  assert.equal(sonarOnlyLogs.items[0].auditSeverity, 85);
  assert.equal(sonarOnlyLogs.items[0].auditConfidence, 92);
  assert.equal(sonarOnlyLogs.items[0].auditTriggerRule, 'shell_command_check');
  assert.equal(sonarOnlyLogs.items[0].statusLabel, '降级放行');

  const legacyAllAuditLogs = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId,
    range: 'today',
    model: SAFETY_AUDIT_MODEL_ID,
    nowMs: baseMs + 60_000,
  });
  assert.equal(legacyAllAuditLogs.totalCount, 5);
  assert.equal(legacyAllAuditLogs.summary.errorCount, 1);
  assert.equal(legacyAllAuditLogs.summary.avgCacheHitPct, null);
  assert.equal(legacyAllAuditLogs.summary.estimatedCostUsd, 0);
  const statusLabels = new Set(legacyAllAuditLogs.items.map((r) => r.statusLabel));
  assert.equal(statusLabels.has('放行'), true);
  assert.equal(statusLabels.has('升级复审'), true);
  assert.equal(statusLabels.has('429 限流'), true);

  // 53-week heatmap: includes concrete safety-* models, filters cleanly, and doesn't pollute USD total
  const hmAll = queryUsageHeatmap(cacheDbPath, { weeks: 4, nowMs: baseMs + 60_000 });
  assert.ok(hmAll.models.some((m) => m.id === 'safety-flash-lite' && m.totalTokens === 26_500));
  assert.ok(hmAll.models.some((m) => m.id === 'safety-gemini-4-hydrogen-sonar' && m.totalTokens === 60_400));
  const hmSonar = queryUsageHeatmap(cacheDbPath, {
    weeks: 4,
    model: 'safety-gemini-4-hydrogen-sonar',
    nowMs: baseMs + 60_000,
  });
  assert.equal(hmSonar.summary.totalTokens, 60_400);
  assert.equal(hmSonar.summary.totalCalls, 1);
  assert.equal(hmSonar.summary.estimatedCostUsd, 0);

  // Dynamic alias learning from CLI rotated log (`for model gemini-3.5-flash-lite`) + top-level cli.log dedup
  const cliBaseDir = path.join(root, 'antigravity-cli');
  const cliLogDir = path.join(cliBaseDir, 'log');
  fs.mkdirSync(cliLogDir, { recursive: true });
  const t5 = baseMs + 45_000;
  const cliLogText = [
    `I${fmtGlogTs(t5)} 301 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation`,
    `I${fmtGlogTs(t5 + 10)} 301 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 3500`,
    `I${fmtGlogTs(t5 + 20)} 301 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
    `E${fmtGlogTs(t5 + 120)} 301 llm_monitor.go:870] LLM Monitor sir_flash_lite: Failed: HTTP 429 RESOURCE_EXHAUSTED for model gemini-3.5-flash-lite`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(cliLogDir, 'cli-2026-12-05.log'), cliLogText, 'utf8');
  // Duplicate top-level cli.log MUST be skipped when rotated log/cli-*.log exist
  fs.writeFileSync(path.join(cliBaseDir, 'cli.log'), cliLogText, 'utf8');

  const pass3 = await scanOnce(brainDir, cacheDbPath, { lsLogPath, cliBaseDir, flushPartial: true });
  assert.equal(pass3.newAuditEvents, 1, 'should scan rotated CLI log once without double counting cli.log');

  const snapAfterAlias = await queryTelemetrySnapshot(cacheDbPath, storage, paths, {
    convId,
    isExplicitConvId: true,
    scope: 'current',
    range: 'today',
    nowMs: baseMs + 60_000,
  });
  const learnedModel = snapAfterAlias.tokenUsage.models.find((m) => m.model === 'safety-gemini-3.5-flash-lite');
  assert.ok(learnedModel, 'dynamically learned alias must resolve MODEL_TIER_FLASH_LITE -> safety-gemini-3.5-flash-lite');
  assert.equal(learnedModel.auditMeta.calls, 5);
});

test('direct conversations/*.db scanning works without transcript.jsonl, dedupes forked originCascadeId, supports multi-root CLI dirs, and merges ahead-of-JSONL turns', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const conversationsDir = path.join(root, 'conversations');
  const cliConvDir = path.join(root, 'antigravity-cli', 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(cliConvDir, { recursive: true });

  const paths = resolvePaths({
    pluginRoot: path.join(root, 'plugin'),
    appDataDir: root,
    geminiConfigDir: path.join(root, 'cfg'),
  });
  paths.telemetryCacheDb = cacheDbPath;
  const storage = createStorage(paths);

  const encodeDirectStepMeta = ({
    createdSec,
    createdNanos = 600_000_000,
    ttftSec = 2,
    durSec = 5,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    genIdx,
    originCascadeId,
    responseId = 'resp-direct-1',
  }) => {
    const usageParts = [
      encodeVarintField(2, inputTokens),
      encodeVarintField(3, outputTokens),
      encodeVarintField(5, cacheReadTokens),
      encodeVarintField(9, thinkingTokens),
      encodeVarintField(10, Math.max(0, outputTokens - thinkingTokens)),
      encodeStrField(11, responseId),
    ];
    const sourceParts = [encodeVarintField(3, genIdx)];
    if (originCascadeId) {
      sourceParts.push(encodeStrField(4, originCascadeId));
    }
    return Buffer.concat([
      encodeLenField(1, encodeTimestamp(createdSec, createdNanos)),
      encodeLenField(6, encodeTimestamp(createdSec + ttftSec, createdNanos)),
      encodeLenField(7, encodeTimestamp(createdSec + durSec, createdNanos)),
      encodeLenField(9, Buffer.concat(usageParts)),
      encodeLenField(20, Buffer.concat(sourceParts)),
    ]);
  };

  const nowSec = Math.floor(Date.now() / 1000) - 30;

  // 1. Desktop conversation DB with NO transcript.jsonl at all + a cloned parent step that MUST be deduped
  const directConvId = '11111111-2222-3333-4444-555555555555';
  const directDbPath = path.join(conversationsDir, `${directConvId}.db`);
  {
    const cdb = new DatabaseSync(directDbPath);
    cdb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, error_details BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
    `);
    cdb
      .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
      .run(
        0,
        encodeGenMetadataBlob({
          stepIndices: [1, 2],
          responseModel: 'gemini-4-neon-xhigh',
          displayLabel: 'Gemini 4 Neon (XHigh)',
          responseId: 'resp-direct-1',
        })
      );
    // Cloned step from a different parent conversation -> MUST be skipped!
    cdb
      .prepare(`INSERT INTO steps (idx, step_type, status, metadata, error_details) VALUES (?, ?, ?, ?, NULL)`)
      .run(
        1,
        15,
        3,
        encodeDirectStepMeta({
          createdSec: nowSec - 20,
          inputTokens: 99_999,
          cacheReadTokens: 88_888,
          outputTokens: 7_777,
          thinkingTokens: 1_000,
          genIdx: 0,
          originCascadeId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          responseId: 'resp-cloned-parent',
        })
      );
    // Genuine step belonging to this conversation
    cdb
      .prepare(`INSERT INTO steps (idx, step_type, status, metadata, error_details) VALUES (?, ?, ?, ?, NULL)`)
      .run(
        2,
        15,
        3,
        encodeDirectStepMeta({
          createdSec: nowSec,
          inputTokens: 4_200,
          cacheReadTokens: 98_000,
          outputTokens: 850,
          thinkingTokens: 250,
          genIdx: 0,
          originCascadeId: directConvId,
          responseId: 'resp-direct-1',
        })
      );
    cdb.close();
  }

  // 2. CLI conversation DB in extraConversationsDirs (also zero transcript.jsonl)
  const cliConvId = '66666666-7777-8888-9999-aaaaaaaaaaaa';
  const cliDbPath = path.join(cliConvDir, `${cliConvId}.db`);
  {
    const cdb = new DatabaseSync(cliDbPath);
    cdb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, error_details BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
    `);
    cdb
      .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
      .run(
        0,
        encodeGenMetadataBlob({
          stepIndices: [1],
          responseModel: 'gemini-3.8-flash-n',
          displayLabel: 'Gemini 3.8 Flash (High)',
          responseId: 'resp-cli-1',
        })
      );
    cdb
      .prepare(`INSERT INTO steps (idx, step_type, status, metadata, error_details) VALUES (?, ?, ?, ?, NULL)`)
      .run(
        1,
        15,
        3,
        encodeDirectStepMeta({
          createdSec: nowSec + 5,
          ttftSec: 1,
          durSec: 3,
          inputTokens: 2_000,
          cacheReadTokens: 18_000,
          outputTokens: 400,
          thinkingTokens: 100,
          genIdx: 0,
          originCascadeId: cliConvId,
          responseId: 'resp-cli-1',
        })
      );
    cdb.close();
  }

  // 3. Ahead-of-JSONL conversation: transcript has step 1, .db already has step 2
  const hybridConvId = 'conv-hybrid-ahead';
  writeConvLines(
    brainDir,
    hybridConvId,
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date((nowSec - 10) * 1000).toISOString(),
      model: 'gemini-4-hydrogen',
      input_tokens: 1_000,
      cache_read_tokens: 9_000,
      output_tokens: 200,
    })}\n`
  );
  const hybridDbPath = path.join(conversationsDir, `${hybridConvId}.db`);
  {
    const cdb = new DatabaseSync(hybridDbPath);
    cdb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, error_details BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
    `);
    cdb
      .prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)`)
      .run(
        0,
        encodeGenMetadataBlob({
          stepIndices: [2],
          responseModel: 'gemini-4-hydrogen-high',
          displayLabel: 'Gemini 4 Hydrogen (High)',
          responseId: 'resp-hybrid-2',
        })
      );
    cdb
      .prepare(`INSERT INTO steps (idx, step_type, status, metadata, error_details) VALUES (?, ?, ?, ?, NULL)`)
      .run(
        2,
        15,
        3,
        encodeDirectStepMeta({
          createdSec: nowSec + 10,
          createdNanos: 650_000_000,
          ttftSec: 2,
          durSec: 6,
          inputTokens: 3_000,
          cacheReadTokens: 27_000,
          outputTokens: 600,
          thinkingTokens: 150,
          genIdx: 0,
          originCascadeId: hybridConvId,
          responseId: 'resp-hybrid-2',
        })
      );
    cdb.close();
  }

  const scan1 = await scanOnce(brainDir, cacheDbPath, {
    conversationsDir,
    extraConversationsDirs: [cliConvDir],
    flushPartial: true,
  });
  assert.ok(scan1.newSteps >= 4);

  const snap = await queryTelemetrySnapshot(cacheDbPath, storage, paths, {
    scope: 'global',
    range: 'today',
    nowMs: (nowSec + 25) * 1000,
  });

  // Direct DB neon step imported accurately AND cloned parent step (99,999 in) was deduped!
  const neon = snap.tokenUsage.models.find((m) => m.model === 'gemini-4-neon-xhigh');
  assert.ok(neon, 'direct .db neon model must appear without transcript.jsonl');
  assert.equal(neon.uncachedInput, 4_200);
  assert.equal(neon.cacheRead, 98_000);
  assert.equal(neon.output, 850);

  // CLI extraConversationsDirs step imported accurately!
  const cliFlash = snap.tokenUsage.models.find((m) => m.model === 'gemini-3.8-flash-n');
  assert.ok(cliFlash, 'multi-root CLI .db model must appear');
  assert.equal(cliFlash.uncachedInput, 2_000);
  assert.equal(cliFlash.cacheRead, 18_000);
  assert.equal(cliFlash.output, 400);

  // Hybrid ahead-of-JSONL step 2 appeared immediately with exact thinking/timing/upstream model
  const hybridLogs1 = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId: hybridConvId,
    range: 'today',
    nowMs: (nowSec + 25) * 1000,
  });
  assert.equal(hybridLogs1.totalCount, 2);
  const step2Before = hybridLogs1.items.find((r) => r.stepIndex === 2);
  assert.equal(step2Before?.model, 'gemini-4-hydrogen-high');
  assert.equal(step2Before?.thinkingTokens, 150);
  assert.equal(step2Before?.ttftMs, 2000);
  assert.equal(step2Before?.durationMs, 6000);

  // Later transcript.jsonl catches up on step 2 (with whole-second timestamp rounding!) -> metadata MUST be preserved!
  fs.appendFileSync(
    path.join(brainDir, hybridConvId, '.system_generated', 'logs', 'transcript.jsonl'),
    `${JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date((nowSec + 10) * 1000).toISOString(),
      model: 'gemini-4-hydrogen',
      input_tokens: 3_000,
      cache_read_tokens: 27_000,
      output_tokens: 600,
      tool_calls: [{ name: 'read_file' }],
    })}\n`,
    'utf8'
  );
  await scanOnce(brainDir, cacheDbPath, {
    conversationsDir,
    extraConversationsDirs: [cliConvDir],
    flushPartial: true,
  });
  const hybridLogs2 = queryRequestLogs(cacheDbPath, {
    scope: 'current',
    convId: hybridConvId,
    range: 'today',
    nowMs: (nowSec + 25) * 1000,
  });
  const step2After = hybridLogs2.items.find((r) => r.stepIndex === 2);
  assert.equal(step2After?.model, 'gemini-4-hydrogen-high');
  assert.equal(step2After?.thinkingTokens, 150);
  assert.equal(step2After?.ttftMs, 2000);
  assert.equal(step2After?.durationMs, 6000);
  assert.equal(step2After?.toolCallsCount, 1);
});

test('createMcpBackgroundScanner yields to live sidecar leader, coordinates single MCP leader, and updates HUD when sidecar is closed', async (t) => {
  const { root, brainDir, cacheDbPath } = createWorkerFixture(t);
  const paths = resolvePaths({
    pluginRoot: path.join(root, 'plugin'),
    appDataDir: root,
    geminiConfigDir: path.join(root, 'cfg'),
  });
  paths.brainDir = brainDir;
  paths.telemetryCacheDb = cacheDbPath;
  fs.mkdirSync(paths.pluginDataDir, { recursive: true });

  // Seed existing hud_telemetry.json with quota data that background HUD updates MUST preserve
  fs.writeFileSync(
    paths.hudTelemetryFile,
    JSON.stringify({ quotaGemini5h: 77, quotaClaude5h: 100 }),
    'utf8'
  );

  // Write a real transcript turn so background scan produces live telemetry
  const convId = 'conv-mcp-bg-01';
  writeConvLines(
    brainDir,
    convId,
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date().toISOString(),
      model: 'gemini-4-neon',
      input_tokens: 5_000,
      cache_read_tokens: 45_000,
      output_tokens: 1_000,
    })}\n`
  );

  const sidecarLeaseFile = path.join(paths.pluginDataDir, 'sidecar_leader.json');
  let fakeNow = 1_700_000_000_000;
  const alivePids = new Set([9001, 9002, 9003]);
  const isPidAliveFn = (pid) => alivePids.has(pid);

  // 1. Live sidecar leader exists -> MCP scanner MUST yield without scanning
  fs.writeFileSync(
    sidecarLeaseFile,
    JSON.stringify({ pid: 9001, updatedAtMs: fakeNow - 1000 }),
    'utf8'
  );
  assert.equal(isSidecarLeaderAlive(paths.pluginDataDir, { nowMs: fakeNow, isPidAliveFn }), true);

  let scanCalls = 0;
  const scannerA = createMcpBackgroundScanner({
    paths,
    pid: 9002,
    isPidAliveFn,
    now: () => fakeNow,
    discoverCliLogs: false,
    discoverExtraRoots: false,
    scanFn: async (opts) => {
      scanCalls += 1;
      return scanOnce({ ...opts, flushPartial: true });
    },
  });
  t.after(() => scannerA.stop());

  const r1 = await scannerA.tickOnce();
  assert.equal(r1.skipped, 'sidecar_active');
  assert.equal(scanCalls, 0);

  // 2. Sidecar closes (PID dead) -> MCP scanner A claims mcp_scanner_leader.json, scans, and refreshes HUD preserving quota
  alivePids.delete(9001);
  const r2 = await scannerA.tickOnce();
  assert.equal(r2.skipped, null);
  assert.equal(scanCalls, 1);

  const hudAfter = JSON.parse(fs.readFileSync(paths.hudTelemetryFile, 'utf8'));
  assert.equal(hudAfter.quotaGemini5h, 77, 'must preserve existing quota fields in hud_telemetry.json');
  assert.equal(hudAfter.activeConvId, convId);
  assert.equal(hudAfter.totalUsed, 51_000);
  assert.equal(hudAfter.cacheHitPct, 90);
  assert.equal(hudAfter.upstreamModelId, 'gemini-4-neon');

  // 3. Second MCP process (PID 9003) sees scanner A's live lease and yields cleanly
  let scanCallsB = 0;
  const scannerB = createMcpBackgroundScanner({
    paths,
    pid: 9003,
    isPidAliveFn,
    now: () => fakeNow + 1000,
    discoverCliLogs: false,
    discoverExtraRoots: false,
    scanFn: async () => {
      scanCallsB += 1;
      return { etagChanged: false };
    },
  });
  t.after(() => scannerB.stop());

  const r3 = await scannerB.tickOnce();
  assert.equal(r3.skipped, 'other_mcp_leader');
  assert.equal(scanCallsB, 0);

  // 4. Stopping scanner A releases mcp_scanner_leader.json cleanly
  scannerA.stop();
  assert.equal(fs.existsSync(path.join(paths.pluginDataDir, 'mcp_scanner_leader.json')), false);
});
